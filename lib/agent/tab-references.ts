import { isInjectablePage } from '@/lib/browser/tab-actions';
import { isVfsPageUrl, vfsPathFromUrl } from '@/lib/persistence/vfs-paths';

export function isReferenceableTab(url: string | undefined): boolean {
  if (!url) return false;
  // 本扩展 VFS 预览页可引用：目录无法从 URL 预判，发送时读取后才判定；
  // 附件快照页（#attachment=）没有文件正文，直接保持仅引用。
  if (isVfsPageUrl(url)) return vfsPathFromUrl(url) !== undefined;
  if (!isInjectablePage(url)) return false;
  try { return !new URL(url).pathname.toLowerCase().endsWith('.pdf'); } catch { return false; }
}

export interface TabReference {
  id: string;
  tabId: number;
  title: string;
  url: string;
  /** VFS 文件页引用：创建引用那一刻的文件路径。页内 hash 路由不更新 tab.url，
   *  发送时以它为准（可选字段，老 token 无此字段仍按 url 解析）。 */
  vfsPath?: string;
  source?: number;
  truncated?: boolean;
  summary?: string;
  bodyUnavailable?: boolean;
}

export function compactTabText(text: string, limit: number): string {
  const characters = Array.from(text.replace(/\s+/gu, ' ').trim());
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : characters.join('');
}

export function tabReferenceToken(reference: TabReference): string {
  const label = reference.source ? `page ${reference.source}:` : '';
  return `⟦${label}cebian-tab:${encodeURIComponent(JSON.stringify(reference))}⟧`;
}

export function findTabReferences(text: string) {
  return Array.from(text.matchAll(/⟦(?:page \d+:)?cebian-tab:([^⟧\s]+)⟧/gu)).flatMap((match) => {
    try {
      const ref = JSON.parse(decodeURIComponent(match[1])) as TabReference;
      if (typeof ref.id !== 'string' || !Number.isInteger(ref.tabId)
        || typeof ref.title !== 'string' || typeof ref.url !== 'string') return [];
      return [{ ref, from: match.index, to: match.index + match[0].length }];
    } catch {
      return [];
    }
  });
}

export function splitTabReferenceContext(text: string) {
  const snapshot = text.match(/\n<tab-reference-data>([^\n]*)<\/tab-reference-data>$/u);
  return snapshot ? { request: text.slice(0, snapshot.index), context: snapshot[1] } : { request: text };
}

export function describeTabReferences(text: string) {
  const { request } = splitTabReferenceContext(text);
  return findTabReferences(request).reverse().reduce((result, { ref, from, to }) =>
    result.slice(0, from) + '@' + ref.title + result.slice(to), request);
}

export function tabLink(url: string): string | undefined {
  // 本扩展 VFS 预览页可直接跳转（含目录 / 快照页）；其他扩展页与非网页协议保持拒绝。
  return /^https?:\/\//i.test(url) || isVfsPageUrl(url) ? url : undefined;
}
