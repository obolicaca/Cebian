import { Buffer } from 'buffer';
import { parseBuffer } from 'bplist-parser';
import { parseDocument } from 'htmlparser2';
import PostalMime from 'postal-mime';
import { elements, parseDocumentXml } from './document-container';

const hiddenTags = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'object']);
const blockTags = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'li', 'br', 'td', 'tr', 'section', 'article', 'header', 'footer', 'pre']);

export function archivedHtmlText(input: string): string {
  const document = parseDocument(input);
  const output: string[] = [];
  const pending: (typeof document.children[number] | '\n')[] = [...document.children].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (node === '\n') output.push(node);
    else if (node.type === 'text') output.push(node.data);
    else if ('name' in node && 'children' in node && !hiddenTags.has(node.name)) {
      if (blockTags.has(node.name)) {
        output.push('\n');
        pending.push('\n');
      }
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
    }
  }
  return output.join('').replace(/[\t ]+/gu, ' ').replace(/\n\s*\n/gu, '\n\n').trim();
}

function plistValue(dictionary: ReturnType<typeof elements>[number], name: string) {
  for (const node of Array.from(dictionary.childNodes)) {
    if (node.nodeType !== 1 || node.nodeName !== 'key' || node.textContent !== name) continue;
    for (let next = node.nextSibling; next; next = next.nextSibling) {
      if (next.nodeType === 1) return next;
    }
  }
}

function decode(bytes: Uint8Array, encoding?: string) {
  try { return new TextDecoder(encoding || 'utf-8').decode(bytes); }
  catch { return new TextDecoder().decode(bytes); }
}

export async function readWebArchive(buffer: ArrayBuffer, extension: string): Promise<string> {
  const bytes = new Uint8Array(buffer);
  if (extension !== '.webarchive') {
    const mail = await PostalMime.parse(buffer);
    if (mail.html) return archivedHtmlText(mail.html);
    if (mail.text) return mail.text.trim();
    throw new Error('No readable web archive body');
  }
  if (decode(bytes.subarray(0, 8)) === 'bplist00') {
    // bplist-parser also uses the Node Buffer global to decode dictionary keys.
    globalThis.Buffer ??= Buffer;
    const archive = parseBuffer(Buffer.from(buffer))[0];
    const main = archive?.WebMainResource;
    if (!(main?.WebResourceData instanceof Uint8Array)) throw new Error('No main web archive resource');
    const text = decode(main.WebResourceData, main.WebResourceTextEncodingName);
    return main.WebResourceMIMEType === 'text/plain' ? text : archivedHtmlText(text);
  }
  // Safari 的 XML 属性列表可带一个固定的 Apple DTD 声明。解析前剥离声明。
  const xml = decode(bytes).replace(/<!DOCTYPE\s+plist\s+PUBLIC\s+"-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN"\s+"https?:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">/u, '');
  const root = elements(parseDocumentXml(xml), 'dict')[0];
  const main = root && plistValue(root, 'WebMainResource');
  if (!main || main.nodeName !== 'dict') throw new Error('No main web archive resource');
  const data = plistValue(main as typeof root, 'WebResourceData')?.textContent;
  if (!data) throw new Error('No web archive text');
  const encoding = plistValue(main as typeof root, 'WebResourceTextEncodingName')?.textContent;
  const mime = plistValue(main as typeof root, 'WebResourceMIMEType')?.textContent;
  const text = decode(Uint8Array.from(atob(data), byte => byte.charCodeAt(0)), encoding ?? undefined);
  return mime === 'text/plain' ? text : archivedHtmlText(text);
}
