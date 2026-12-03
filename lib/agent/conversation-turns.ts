import { TOOL_FS_CREATE_FILE, TOOL_FS_EDIT_FILE, TOOL_FS_SAVE_URL } from '@/lib/tools/names';
import { describeAttachmentTokens } from './attachment-tokens';
import { displayQuotedText } from './quote-tokens';
import { describeTabReferences } from './tab-references';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { oneLine } from '@/lib/utils';
import { extractComposerDisplay, extractFolderAttachments, extractUserAttachments, extractUserText, getAssistantText } from './message-helpers';

export interface ConversationTurn {
  startIndex: number;
  entryId?: string;
  question: string;
  answer: string;
  outputs: { kind: string; label: string }[];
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

type ToolResult = Extract<BroadcastMessage, { role: 'toolResult' }>;

// These tools historically persisted their receipt in the first text block.
// Ignore the optional downloaded-content preview after fs_save_url's first line.
function writtenFile(result: ToolResult) {
  const first = result.content?.[0];
  if (first?.type !== 'text' || !first.text) return;
  let path: string | undefined;
  let mime: string | undefined;
  switch (result.toolName) {
    case TOOL_FS_CREATE_FILE:
      path = /^Created (\/.+) \(\d+ bytes\)$/.exec(first.text)?.[1];
      break;
    case TOOL_FS_EDIT_FILE:
      path = /^Edited (\/.+)$/.exec(first.text)?.[1];
      break;
    case TOOL_FS_SAVE_URL: {
      const receipt = /^Saved (\/.+?) \([\d.]+ (?:B|KB|MB), ([^()\n]*)\) from https?:\/\/\S+/.exec(first.text);
      path = receipt?.[1];
      mime = receipt?.[2];
      break;
    }
    case 'package_browser_tabs':
      path = /^Packaged \d+ pages\. \[Download [\w-]+\.zip\]\(#(\/.+\.zip)\)$/.exec(first.text)?.[1];
      break;
  }
  const label = path?.split('/').pop();
  if (!path || !label) return;
  const image = mime?.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp|svg|avif|ico)$/i.test(label);
  return { path, output: { kind: image ? 'image' : 'file', label } };
}

export function projectConversationTurns(messages: readonly BroadcastMessage[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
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
      paths.clear();
      images.clear();
    } else if (turn && message.role === 'assistant' && Array.isArray(message.content)) {
      const answer = getAssistantText(message).trim();
      if (answer) turn.answer = answer;
    } else if (turn && message.role === 'toolResult' && !message.isError) {
      const file = writtenFile(message);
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
  for (const turn of turns) {
    if (turn.answer) turn.answer = oneLine(visibleText(markdown.parse(turn.answer)));
  }
  return turns;
}
