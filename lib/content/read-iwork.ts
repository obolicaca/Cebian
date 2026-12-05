import { uncompress } from 'snappyjs';
import { elements, parseDocumentXml, unpackDocument } from './document-container';

const MAX_IWA_BYTES = 64 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

class WireReader {
  position = 0;
  constructor(readonly data: Uint8Array) {}

  integer(): number {
    let number = 0;
    for (let factor = 1; factor <= Number.MAX_SAFE_INTEGER; factor *= 128) {
      if (this.position >= this.data.length) break;
      const byte = this.data[this.position++];
      number += (byte & 127) * factor;
      if (byte < 128 && Number.isSafeInteger(number)) return number;
    }
    throw new Error('Invalid iWork integer');
  }

  take(length: number): Uint8Array {
    const end = this.position + length;
    if (end > this.data.length) throw new Error('Truncated iWork message');
    const value = this.data.subarray(this.position, end);
    this.position = end;
    return value;
  }

  *fields(): Generator<[number, number | Uint8Array]> {
    while (this.position < this.data.length) {
      const tag = this.integer();
      const field = Math.floor(tag / 8);
      switch (tag % 8) {
        case 0: yield [field, this.integer()]; break;
        case 1: this.take(8); break;
        case 2: yield [field, this.take(this.integer())]; break;
        case 5: this.take(4); break;
        default: throw new Error('Unsupported iWork field');
      }
    }
  }
}

function inflateIwa(input: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let offset = 0; offset < input.length;) {
    if (offset + 4 > input.length || input[offset] !== 0) throw new Error('Invalid iWork compression frame');
    const length = input[offset + 1] + input[offset + 2] * 256 + input[offset + 3] * 65_536;
    offset += 4;
    if (!length || offset + length > input.length) throw new Error('Truncated iWork compression frame');
    const compressed = input.subarray(offset, offset + length);
    const declaredSize = new WireReader(compressed).integer();
    if (declaredSize > MAX_IWA_BYTES - size) throw new Error('iWork text exceeds the extraction limit');
    const part = uncompress(compressed, MAX_IWA_BYTES - size);
    parts.push(part);
    size += part.length;
    offset += length;
  }
  const result = new Uint8Array(size);
  let position = 0;
  for (const part of parts) { result.set(part, position); position += part.length; }
  return result;
}

function readTextRecords(data: Uint8Array) {
  const reader = new WireReader(inflateIwa(data));
  const records: { text: string; note: boolean }[] = [];
  while (reader.position < reader.data.length) {
    const header = new WireReader(reader.take(reader.integer()));
    for (const [field, entry] of header.fields()) {
      if (field !== 2 || typeof entry === 'number') continue;
      let type = 0;
      let length = 0;
      for (const [key, value] of new WireReader(entry).fields()) {
        if (typeof value === 'number' && key === 1) type = value;
        if (typeof value === 'number' && key === 3) length = value;
      }
      const block = reader.take(length);
      if (type !== 2001) continue;
      let note = false;
      const texts: string[] = [];
      for (const [key, value] of new WireReader(block).fields()) {
        if (key === 1 && value === 4) note = true;
        if (key === 3 && typeof value !== 'number') texts.push(utf8.decode(value));
      }
      const text = texts.join('').replace(/[\u2028\u2029]/gu, '\n').trim();
      if (text) records.push({ text, note });
    }
  }
  return records;
}

export async function readIWork(bytes: Uint8Array, extension: string): Promise<string> {
  const files = unpackDocument(bytes, name => /^Index\/[^/]+\.iwa$/u.test(name)
    || /^(?:index|presentation)\.xml$/iu.test(name) || /^(?:QuickLook\/Preview|preview)\.pdf$/iu.test(name));
  const slides = [...files].filter(([name]) => /^Index\/Slide(?:-?\d+)?\.iwa$/iu.test(name));
  if (extension === '.key' && slides.length) {
    slides.sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
    const pages = slides.map(([, data], index) => {
      const records = readTextRecords(data);
      const body = records.filter(item => !item.note).map(item => item.text).join('\n\n');
      const notes = records.filter(item => item.note).map(item => item.text).join('\n\n');
      return body || notes ? [`## Slide ${index + 1}`, body, notes && `### Speaker notes\n\n${notes}`].filter(Boolean).join('\n\n') : '';
    }).filter(Boolean);
    if (pages.length) return pages.join('\n\n');
  }
  const document = files.get('Index/Document.iwa');
  if (extension === '.pages' && document) {
    const text = readTextRecords(document).map(item => item.text).join('\n\n');
    if (text) return text;
  }
  const legacy = files.get('index.xml') ?? files.get('presentation.xml');
  if (legacy) {
    const xml = parseDocumentXml(legacy);
    const paragraphs = elements(xml, 'p').map(node => node.textContent?.trim()).filter(Boolean);
    if (paragraphs.length) return paragraphs.join('\n\n');
  }
  const preview = files.get('QuickLook/Preview.pdf') ?? files.get('preview.pdf');
  if (preview) {
    const { default: init, toMarkdownBytes } = await import('@firecrawl/anydoc-wasm');
    const { default: wasm } = await import('@firecrawl/anydoc-wasm/anydoc_wasm_bg.wasm?url');
    await init({ module_or_path: wasm });
    return '[From the embedded PDF preview]\n\n' + toMarkdownBytes(preview, 'pdf');
  }
  throw new Error('No extractable iWork text');
}
