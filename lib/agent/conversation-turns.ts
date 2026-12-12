import { TOOL_EXECUTE_JS, TOOL_PDF, TOOL_READ_PAGE, TOOL_FS_CREATE_FILE, TOOL_FS_EDIT_FILE, TOOL_FS_SAVE_URL } from '@/lib/tools/names';
import { describeAttachmentTokens } from '@/lib/agent/attachment-tokens';
import { displayQuotedText } from '@/lib/agent/quote-tokens';
import { describeTabReferences } from '@/lib/agent/tab-references';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { oneLine } from '@/lib/utils';
import { extractComposerDisplay, extractFolderAttachments, extractUserAttachments, extractUserText, getAssistantText } from '@/lib/agent/message-helpers';

interface ConversationTurn {
  startIndex: number;
  entryId?: string;
  question: string;
  answer: string;
  outputs: { kind: 'file' | 'image'; label: string }[];
}

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);

type MarkdownNode = { type: string; value?: string; alt?: string | null; children?: MarkdownNode[] };

function visibleText(node: MarkdownNode): string {
  if (node.type === 'html') return '';
  if (node.type === 'break') return ' ';
  if (!node.children) return node.value ?? node.alt ?? '';
  const block = ['root', 'list', 'listItem', 'blockquote', 'table', 'tableRow'].includes(node.type);
  return node.children.map(visibleText).join(block ? ' ' : '');
}

function questionPreview(message: Extract<BroadcastMessage, { role: 'user' }>): string {
  const display = extractComposerDisplay(message);
  const names = new Map(display?.attachments?.map(attachment => [attachment.id, attachment.name]));
  const text = describeTabReferences(display?.text ?? extractUserText(message));
  const question = oneLine(displayQuotedText(describeAttachmentTokens(text, names)));
  if (question) return question;
  const named = [...names.values()].filter(Boolean);
  if (named.length) return named.join(', ');
  const attachments = extractUserAttachments(message);
  return [...attachments.files, ...extractFolderAttachments(message), ...attachments.recordings]
    .map(attachment => attachment.name).filter(Boolean).join(', ');
}

type ToolResult = Pick<Extract<BroadcastMessage, { role: 'toolResult' }>, 'toolName' | 'content' | 'details'>;

type OutputCall = { name: string; path: string };

// 旧版工具只在文本首行返回写入回执。页面正文和脚本返回值可包含相同文本，
// 因此必须同时核对本轮同一调用的工具名、outputPath 和工具生成的回执格式。
const writeReceipts = {
  [TOOL_EXECUTE_JS]: /^ \(\d+ bytes\)\nPreview:\n---\n/,
  [TOOL_READ_PAGE]: /^ \(\d+ bytes, mode=(?:text|html|markdown|article|outline)\)\nPreview:\n---\n/,
  [TOOL_PDF]: /^ \(\d+ bytes, (?:0 pages|pages? \d+(?:-\d+)?, \d+ page\(s\) total)\)\.\nPreview:\n---\n/,
};

function writtenFile(result: ToolResult, call?: OutputCall): { path: string; output: ConversationTurn['outputs'][number] } | undefined {
  const first = result.content?.[0];
  const text = first?.type === 'text' ? first.text : '';
  let path: string | undefined;
  let mime: string | undefined;
  switch (result.toolName) {
    case TOOL_EXECUTE_JS:
    case TOOL_READ_PAGE:
    case TOOL_PDF: {
      const details = result.details;
      if (details && typeof details === 'object' && 'writtenPath' in details && typeof details.writtenPath === 'string') {
        path = details.writtenPath;
      } else if (call?.name === result.toolName) {
        const prefix = 'Wrote ' + call.path;
        if (text.startsWith(prefix) && writeReceipts[result.toolName].test(text.slice(prefix.length))) path = call.path;
      }
      break;
    }
    case TOOL_FS_CREATE_FILE:
      path = /^Created (\/.+) \(\d+ bytes\)$/.exec(text)?.[1];
      break;
    case TOOL_FS_EDIT_FILE:
      path = /^Edited (\/.+)$/.exec(text)?.[1];
      break;
    case TOOL_FS_SAVE_URL: {
      const receipt = /^Saved (\/.+?) \([\d.]+ (?:B|KB|MB), ([^()\n]*)\) from https?:\/\/\S+/.exec(text);
      path = receipt?.[1];
      mime = receipt?.[2];
      break;
    }
    case 'package_browser_tabs':
      path = /^Packaged \d+ pages\. \[Download [\w-]+\.zip\]\(#(\/.+\.zip)\)$/.exec(text)?.[1];
      break;
  }
  const label = path?.split('/').pop();
  if (!path?.startsWith('/') || !label) return;
  const image = mime?.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp|svg|avif|ico)$/i.test(label);
  return { path, output: { kind: image ? 'image' : 'file', label } };
}

function projectConversationTurns(messages: readonly BroadcastMessage[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  const calls = new Map<string, OutputCall>();
  const paths = new Set<string>();
  const images = new Set<string>();
  let turn: ConversationTurn | undefined;
  for (const [startIndex, message] of messages.entries()) {
    if (message.role === 'user') {
      turn = {
        startIndex,
        ...(message.entryId && { entryId: message.entryId }),
        question: questionPreview(message),
        answer: '',
        outputs: [],
      };
      turns.push(turn);
      calls.clear();
      paths.clear();
      images.clear();
    } else if (turn && message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block.type === 'toolCall' && Object.hasOwn(writeReceipts, block.name) && typeof block.arguments?.outputPath === 'string') {
          calls.set(block.id, { name: block.name, path: block.arguments.outputPath });
        }
      }
      const answer = getAssistantText(message).trim();
      if (answer) turn.answer = answer;
    } else if (turn && message.role === 'toolResult' && !message.isError) {
      const file = writtenFile(message, calls.get(message.toolCallId));
      calls.delete(message.toolCallId);
      if (file && !paths.has(file.path)) {
        turn.outputs.push(file.output);
        paths.add(file.path);
      }
      for (const block of message.content ?? []) {
        if (block.type !== 'image' || !block.data || images.has(block.data)) continue;
        images.add(block.data);
        turn.outputs.push({ kind: 'image', label: block.mimeType });
      }
    }
  }
  // 只有展开的卡片会读取 answer，流式更新时无需重新解析整段历史。
  return turns.map(({ answer, ...turn }) => {
    let preview: string | undefined;
    return {
      ...turn,
      get answer() {
        return preview ??= answer ? oneLine(visibleText(markdown.parse(answer))) : '';
      },
    };
  });
}

export { projectConversationTurns, writtenFile };
export type { ConversationTurn };
