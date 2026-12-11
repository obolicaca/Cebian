import type { Attachment } from '@/lib/agent/attachments';
import { findQuoteTokens } from '@/lib/agent/quote-tokens';
import { splitTabReferenceContext } from '@/lib/agent/tab-references';
import { executeInTabWithArgs, isInjectablePage, waitForNavigation } from '@/lib/browser/tab-actions';
import type { PageTarget } from './browser-sources';
import { qwennoteEndpoint } from './qwennote-constants';

type McpSetupSource = { kind: 'text'; text: string } | { kind: 'url'; url: string } | { kind: 'page'; page?: PageTarget };

const limit = 100_000;

function getMcpSetupSource(text: string, attachments: readonly Attachment[] = [], page?: PageTarget): McpSetupSource | undefined {
  const request = splitTabReferenceContext(text).request;
  const quotes = findQuoteTokens(request);
  const instruction = quotes.toReversed().reduce((value, quote) => value.slice(0, quote.from) + value.slice(quote.to), request);
  const lead = instruction.trim().split(/\n\s*\n|```|\n\s*[{[]/u, 1)[0].slice(0, 300);
  if (!/\bMCP\b/iu.test(lead) || /\u5343\u95ee\u542c\u8bb0|qwennote/iu.test(lead) || lead.includes(qwennoteEndpoint)) return undefined;
  if (/^(?:\u4e3a\u4ec0\u4e48|\u4e3a\u4f55|\u600e\u4e48|\u5982\u4f55|why\b|how\b)/iu.test(lead)) return undefined;
  if (!/(\u914d\u7f6e|\u914d\u5230|\u914d\u4e0a|\u63a5\u5165|\u8fde\u5230|\u8fde\u63a5|\u6dfb\u52a0|\u5bfc\u5165|\b(?:configure|set\s*up|connect|add|import)\b)/iu.test(lead)) return undefined;

  const file = attachments.find(attachment => attachment.type === 'file' && /\.(?:json|txt|md)$/iu.test(attachment.name));
  if (file?.type === 'file') return { kind: 'text', text: file.content };
  if (quotes.length) return { kind: 'text', text: quotes.map(quote => quote.quote).join('\n\n') };
  if (/```|["']mcpServers["']\s*:|["']url["']\s*:|\bauthorization\s*:|\btoken\s*[:：]|(?:\u8ba4\u8bc1|\u4f20\u8f93\u534f\u8bae|\u670d\u52a1\u5730\u5740)\s*[:：]|^\s*\|\s*(?:url|endpoint|\u5730\u5740|\u7aef\u70b9)\s*\|/imu.test(instruction)) {
    return { kind: 'text', text: instruction };
  }
  const url = instruction.match(/https?:\/\/[^\s<>　"'`\])，。]+/iu)?.[0];
  if (!url) return { kind: 'page', page };
  const documentSource = /(?:\u9875\u9762|\u6587\u6863|\u8bf4\u660e|\b(?:page|docs|documentation)\b)/iu.test(instruction.slice(0, instruction.indexOf(url)));
  return documentSource ? { kind: 'url', url } : { kind: 'text', text: `URL: ${url}` };
}

function pageConfiguration(maxLength: number): string {
  const selected = window.getSelection()?.toString().trim();
  if (selected) return selected.slice(0, maxLength);
  const snippets = Array.from(document.querySelectorAll('pre'), block => block.innerText.trim()).filter(Boolean);
  const body = document.body?.innerText ?? '';
  return [...snippets.map(snippet => '```\n' + snippet + '\n```'), body].join('\n\n').slice(0, maxLength);
}

async function readPage(tabId: number, documentId: string, origin: string): Promise<string> {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (!frame || frame.documentId !== documentId || !isInjectablePage(frame.url) || new URL(frame.url).origin !== origin) return '';
  return await executeInTabWithArgs(tabId, pageConfiguration, [limit], undefined, documentId) || '';
}

async function readMcpSetupSource(source: McpSetupSource): Promise<string> {
  if (source.kind === 'text') return source.text.slice(0, limit);
  if (source.kind === 'page') {
    if (!source.page) return '';
    return readPage(source.page.tabId, source.page.documentId, source.page.origin);
  }
  if (!isInjectablePage(source.url)) return '';
  const url = new URL(source.url);
  if (url.username || url.password) return '';
  const match = (await chrome.tabs.query({})).find(tab => tab.url === url.href);
  if (match?.id != null) {
    const frame = await chrome.webNavigation.getFrame({ tabId: match.id, frameId: 0 });
    return frame?.documentId ? readPage(match.id, frame.documentId, url.origin) : '';
  }
  const tab = await chrome.tabs.create({ url: url.href, active: false });
  if (tab.id == null) return '';
  try {
    if (tab.status !== 'complete') {
      const latest = await chrome.tabs.get(tab.id);
      if (latest.status !== 'complete') await waitForNavigation(tab.id, 8_000);
    }
    const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
    return frame?.documentId ? readPage(tab.id, frame.documentId, url.origin) : '';
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => undefined);
  }
}

export { getMcpSetupSource, readMcpSetupSource };
export type { McpSetupSource };
