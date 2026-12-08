import { officeExtension, SPREADSHEET_EXTENSIONS } from './office-formats';
import { readOfficeMail } from './read-office-mail';
import { readOfficeNotebook } from './read-office-notebook';
import { readOfficeSpreadsheet, previewSpreadsheet } from './read-office-spreadsheet';
import { readIWork } from './read-iwork';
import { readOfd } from './read-ofd';
import { readDrawio, readVisio } from './read-diagram';
import { readWebArchive } from './read-web-archive';

self.onmessage = async ({ data }: MessageEvent<{ name: string; file: Blob; grid?: boolean }>) => {
  try {
    const buffer = await data.file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const extension = officeExtension(data.name);
    let text: string;
    if (data.grid) {
      self.postMessage({ sheets: await previewSpreadsheet(bytes, extension) });
      return;
    }
    if (SPREADSHEET_EXTENSIONS.includes(extension)) {
      text = await readOfficeSpreadsheet(bytes, extension);
    } else if (extension === '.eml' || extension === '.msg') {
      text = await readOfficeMail(buffer, extension);
    } else if (extension === '.ipynb') {
      text = readOfficeNotebook(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } else if (extension === '.pages' || extension === '.key') {
      text = await readIWork(bytes, extension);
    } else if (extension === '.ofd') {
      text = readOfd(bytes);
    } else if (extension === '.drawio') {
      text = await readDrawio(bytes);
    } else if (extension === '.vsdx') {
      text = readVisio(bytes);
    } else if (extension === '.mhtml' || extension === '.mht' || extension === '.webarchive') {
      text = await readWebArchive(buffer, extension);
    } else {
      const { default: init, formatFromPath, toMarkdownBytes } = await import('@firecrawl/anydoc-wasm');
      const { default: wasm } = await import('@firecrawl/anydoc-wasm/anydoc_wasm_bg.wasm?url');
      await init({ module_or_path: wasm });
      const format = formatFromPath(data.name);
      if (!format) throw new Error('officeParse');
      text = toMarkdownBytes(bytes, format);
    }
    if (!text.trim()) {
      self.postMessage({ error: extension === '.pdf' ? 'needsOcr' : 'officeEmpty' });
      return;
    }
    self.postMessage({ text });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    const message = error instanceof Error ? error.message : '';
    self.postMessage({ error: code ?? (/password|encrypt/i.test(message) ? 'encrypted' : 'officeParse') });
  }
};
