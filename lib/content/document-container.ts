import { DOMParser, type Document, type Element } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';

export function unpackDocument(bytes: Uint8Array, select: (name: string) => boolean) {
  let total = 0;
  let count = 0;
  const files = unzipSync(bytes, { filter: ({ name, originalSize }) => {
    if (++count > 10_000) throw new Error('Too many document parts');
    if (!select(name)) return false;
    total += originalSize;
    if (total > 64 * 1024 * 1024) throw new Error('Document text parts exceed the extraction limit');
    return true;
  } });
  return new Map(Object.entries(files));
}

export function parseDocumentXml(input: string | Uint8Array): Document {
  const text = typeof input === 'string' ? input : new TextDecoder().decode(input);
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) throw new Error('External XML declarations are unsupported');
  return new DOMParser({ onError(level, message) {
    if (level !== 'warning') throw new Error(message);
  } }).parseFromString(text, 'application/xml');
}

export function elements(node: Document | Element, name: string): Element[] {
  return Array.from(node.getElementsByTagNameNS('*', name));
}

export function documentPart(parent: string, relative: string): string {
  if (!relative || relative.includes('\\') || /^[a-z]+:/iu.test(relative)) throw new Error('Invalid document part path');
  const path = relative.startsWith('/') ? [] : parent.split('/').slice(0, -1);
  for (const component of relative.split('/')) {
    if (!component || component === '.') continue;
    if (component === '..') {
      if (!path.length) throw new Error('Document part escapes its package');
      path.pop();
    } else path.push(component);
  }
  return path.join('/');
}

export function readXmlPart(files: Map<string, Uint8Array>, path: string): Document {
  const bytes = files.get(path);
  if (!bytes) throw new Error('Missing document part: ' + path);
  return parseDocumentXml(bytes);
}
