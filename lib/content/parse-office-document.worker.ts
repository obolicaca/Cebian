import { officeExtension } from './office-formats';
import { readOfficeSpreadsheet } from './read-office-spreadsheet';

self.onmessage = async ({ data }: MessageEvent<{ name: string; file: Blob }>) => {
  try {
    const bytes = new Uint8Array(await data.file.arrayBuffer());
    const extension = officeExtension(data.name);
    let text: string;
    if (extension === '.xlsx' || extension === '.xls' || extension === '.numbers') {
      text = await readOfficeSpreadsheet(bytes, extension);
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
