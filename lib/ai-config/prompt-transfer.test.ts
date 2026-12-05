import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { MARKDOWN_IMPORT_ACCEPT, readMarkdownImports } from '@/lib/ai-config/prompt-transfer';
import { gzipTar, tarEntry } from '@/lib/content/tar-test-fixture';

describe('Markdown file imports', () => {
  it('reads plain Markdown, ZIP, .tar.gz and .tgz in one selection', async () => {
    expect(MARKDOWN_IMPORT_ACCEPT.split(',')).toContain('.gz');
    const zip = zipSync({ 'zipped.md': strToU8('ZIP prompt') });
    const tar = await gzipTar(tarEntry('./notes/packed.md', strToU8('TAR prompt')));
    const tgz = await gzipTar(tarEntry('memory.md', strToU8('TAR memory')));
    const result = await readMarkdownImports([
      new File(['Plain prompt'], 'plain.md'),
      new File([zip.slice().buffer], 'prompts.zip'),
      new File([tar.slice().buffer], 'prompts.tar.gz'),
      new File([tgz.slice().buffer], 'memories.tgz'),
    ]);
    expect(result.map(({ filename, content }) => [filename, content])).toEqual([
      ['plain.md', 'Plain prompt'], ['zipped.md', 'ZIP prompt'],
      ['packed.md', 'TAR prompt'], ['memory.md', 'TAR memory'],
    ]);
  });

  it.each(['../guide.md', 'nested/../guide.md', '/guide.md', 'nested/settings.json'])('rejects %s', async (path) => {
    const tar = await gzipTar(tarEntry(path, strToU8('content')));
    await expect(readMarkdownImports([new File([tar.slice().buffer], 'import.tar.gz')])).rejects.toThrow();
  });
});
