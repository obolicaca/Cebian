import 'fake-indexeddb/auto';
import { gzipSync, strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { MAX_FOLDER_FILES, MAX_PROJECT_ARCHIVE_BYTES } from '@/lib/agent/folder-attachment';
import { vfs } from '@/lib/persistence/vfs';
import { bytesToBase64 } from '@/lib/utils';
import { saveFolderAttachment } from '@/entrypoints/background/chat/folder-attachments';
import { unpackProjectArchive } from '@/entrypoints/background/chat/project-archive';

const unpackProjectZip = (bytes: Uint8Array) => unpackProjectArchive(bytes, 'project.zip');

describe('Code project ZIP uploads', () => {
  it('keeps nested source names and binary resources', async () => {
    const source = strToU8('result = 42');
    const bytes = Uint8Array.of(0, 8, 255);
    const files = await unpackProjectZip(zipSync({ 'tasks/运行.py': source, 'data/sample.bin': bytes }));
    expect(files).toEqual([
      { path: 'tasks/运行.py', bytes: source },
      { path: 'data/sample.bin', bytes },
    ]);
  });

  it.each(['../main.py', '/main.js', 'alpha/../main.py', 'C:/main.js'])('rejects %s outside the ZIP project', async (path) => {
    await expect(unpackProjectZip(zipSync({ [path]: strToU8('pass') }))).rejects.toThrow(/invalid or duplicate path/);
  });

  it('rejects archives whose expanded size exceeds the upload allowance', async () => {
    const zip = zipSync({ 'large.bin': new Uint8Array(MAX_PROJECT_ARCHIVE_BYTES + 1) });
    await expect(unpackProjectZip(zip)).rejects.toThrow(/expanded byte limit/);
  });

  it('stops inflating when the actual output exceeds the declared size', async () => {
    const zip = zipSync({ 'understated.bin': new Uint8Array(128 * 1024) });
    const view = new DataView(zip.buffer);
    const central = view.getUint32(zip.length - 6, true);
    view.setUint32(central + 24, 12, true);
    await expect(unpackProjectZip(zip)).rejects.toThrow(/declared byte length/);
  });

  it('rejects file and directory conflicts', async () => {
    await expect(unpackProjectZip(zipSync({ data: strToU8('file'), 'data/sub.py': strToU8('pass') })))
      .rejects.toThrow(/paths conflict/);
  });
});

function tarEntry(path: string, bytes: Uint8Array, type = '0') {
  const entry = new Uint8Array(512 + Math.ceil(bytes.length / 512) * 512);
  entry.set(strToU8(path));
  entry.set(strToU8(bytes.length.toString(8).padStart(11, '0')), 124);
  entry.fill(32, 148, 156);
  entry[156] = type.charCodeAt(0);
  entry.set(strToU8('ustar'), 257);
  const checksum = entry.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  entry.set(strToU8(checksum.toString(8).padStart(6, '0') + '\0 '), 148);
  entry.set(bytes, 512);
  return entry;
}

async function gzipTar(...entries: Uint8Array[]) {
  const tar = new Uint8Array(await new Blob([...entries.map((entry) => entry.slice().buffer), new Uint8Array(1024)]).arrayBuffer());
  return gzipSync(tar);
}

async function unpackTarGzip(name: string, ...entries: Uint8Array[]) {
  return unpackProjectArchive(await gzipTar(...entries), name);
}

describe('Code project gzip-compressed TAR uploads', () => {
  it.each(['project.tar.gz', 'PROJECT.TGZ'])('extracts %s and preserves nested binary files', async (name) => {
    const bytes = Uint8Array.of(0, 8, 255);
    await expect(unpackTarGzip(name, tarEntry('./', new Uint8Array(), '5'), tarEntry('./data/样例.bin', bytes)))
      .resolves.toEqual([{ path: 'data/样例.bin', bytes }]);
  });

  it('stores a chat TAR.GZ attachment in the conversation workspace', async () => {
    const archive = await gzipTar(tarEntry('./src/main.py', strToU8('print(42)')));
    const written: string[] = [];
    try {
      const attachment = await saveFolderAttachment(crypto.randomUUID(), {
        type: 'folder', name: 'delivery.tar.gz', fileCount: 0, archive: bytesToBase64(archive),
      }, written);
      expect(attachment).toMatchObject({ name: 'delivery.tar.gz', fileCount: 1 });
      expect(await vfs.readFile(`${written[0]}/src/main.py`, 'utf8')).toBe('print(42)');
    } finally {
      for (const path of written) await vfs.rm(path, { recursive: true, force: true });
    }
  });

  it.each(['./../main.py', '/main.py', 'alpha/../main.py', 'C:/main.js'])('rejects unsafe paths: %s', async (path) => {
    await expect(unpackTarGzip('project.tar.gz', tarEntry(path, strToU8('pass')))).rejects.toThrow(/invalid or duplicate path/);
  });

  it('rejects symbolic links', async () => {
    await expect(unpackTarGzip('project.tar.gz', tarEntry('linked.py', new Uint8Array(), '2'))).rejects.toThrow(/Invalid TAR/);
  });

  it('rejects a duplicate after stripping the leading ./', async () => {
    const bytes = strToU8('pass');
    await expect(unpackTarGzip('project.tar.gz', tarEntry('./main.py', bytes), tarEntry('main.py', bytes)))
      .rejects.toThrow(/invalid or duplicate path/);
  });

  it('rejects TAR file and directory conflicts', async () => {
    const bytes = strToU8('pass');
    await expect(unpackTarGzip('project.tar.gz', tarEntry('data', bytes), tarEntry('data/sub.py', bytes)))
      .rejects.toThrow(/paths conflict/);
  });

  it('counts root and nested directory records toward the TAR entry limit', async () => {
    const empty = new Uint8Array();
    const directories = Array.from({ length: MAX_FOLDER_FILES - 2 }, (_, index) => tarEntry(`dir${index}/`, empty, '5'));
    const entries = [tarEntry('./', empty, '5'), ...directories, tarEntry('main.py', empty)];
    await expect(unpackTarGzip('project.tar.gz', ...entries)).resolves.toHaveLength(1);
    await expect(unpackTarGzip('project.tar.gz', ...entries, tarEntry('overflow/', empty, '5')))
      .rejects.toThrow(/entry limit/);
  });

  it('bounds the total expanded size across files', async () => {
    const bytes = new Uint8Array(MAX_PROJECT_ARCHIVE_BYTES / 2 + 1);
    await expect(unpackTarGzip('project.tar.gz', tarEntry('first.bin', bytes), tarEntry('second.bin', bytes)))
      .rejects.toThrow(/expanded byte limit/);
  });
});
