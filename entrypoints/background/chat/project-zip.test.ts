import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { MAX_PROJECT_ZIP_BYTES } from '@/lib/agent/folder-attachment';
import { unpackProjectZip } from './project-zip';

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
    const zip = zipSync({ 'large.bin': new Uint8Array(MAX_PROJECT_ZIP_BYTES + 1) });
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
