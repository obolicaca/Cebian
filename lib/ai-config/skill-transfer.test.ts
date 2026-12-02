import 'fake-indexeddb/auto';
import { gzipSync, strToU8, Zip, ZipDeflate, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR } from '@/lib/persistence/vfs-paths';
import { importSkillPackage, inspectSkillPackage } from './skill-transfer';
import { getSkillGrant, setSkillGrant } from './skill-grants';
import * as packedArchive from './skill-packed-archive';

describe('Skill 导入预览', () => {
  it.each([
    ['main.py', true],
    ['tools/nested/main.js', true],
    ['scripts/legacy.cjs', true],
    ['references/guide.md', false],
  ])('检查包内的 %s 是否触发脚本提示', async (path, hasScripts) => {
    const archive = zipSync({
      'SKILL.md': strToU8('---\nname: preview-test\ndescription: test\n---\nTest'),
      [path]: strToU8('fixture'),
    });

    const preview = await inspectSkillPackage(new Blob([archive as BlobPart]));

    expect(preview.items).toMatchObject([{ hasScripts }]);
  });

  it('撤销覆盖导入的 Skill 项目授权', async () => {
    const archive = zipSync({
      'SKILL.md': strToU8('---\nname: overwrite-project\ndescription: test\n---\nTest'),
      'main.py': strToU8('result = 42'),
    });
    const blob = new Blob([archive as BlobPart]);
    await importSkillPackage(blob, { conflictStrategy: 'overwrite' });
    await setSkillGrant('project:overwrite-project', ['python.offline', 'example-digest']);

    await importSkillPackage(blob, { conflictStrategy: 'overwrite' });

    expect(await getSkillGrant('project:overwrite-project')).toBeUndefined();
  });
});

describe('RAR and 7z import entry checks', () => {
  const rar = new Blob([Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00)]);
  const sevenZip = new Blob([Uint8Array.of(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)]);

  function mockArchiveWorker(path: string, size: number, bytes: Uint8Array) {
    const read = vi.fn();
    const worker = vi.spyOn(packedArchive, 'readPackedSkillEntries').mockImplementationOnce(async (_blob, select) => {
      const selected = select(path, size, false);
      if (selected === undefined) return [];
      read();
      return [[selected, bytes]];
    });
    return { read, worker };
  }

  it.each([['RAR', rar], ['7z', sevenZip]])('passes validated %s entries to the skill preview', async (_format, source) => {
    const skill = strToU8('---\nname: packed-skill\ndescription: Test\n---\n');
    const { read, worker } = mockArchiveWorker('./SKILL.md', skill.byteLength, skill);

    try {
      expect((await inspectSkillPackage(source)).items).toMatchObject([{ name: 'packed-skill' }]);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      worker.mockRestore();
    }
  });

  it.each([
    ['../SKILL.md', 1, 'unsafePath'],
    ['SKILL.md', 300 * 1024 * 1024 + 1, 'tooLarge'],
  ])('rejects %s with size %s before extraction', async (path, size, code) => {
    const { read, worker } = mockArchiveWorker(path, size, new Uint8Array());
    try {
      await expect(inspectSkillPackage(sevenZip)).rejects.toMatchObject({ code });
      expect(read).not.toHaveBeenCalled();
    } finally {
      worker.mockRestore();
    }
  });
});

describe('Skill import size limits', () => {
  const limit = 300 * 1024 * 1024;

  it('accepts an exact-limit folder and rejects one extra byte before reading its assets', async () => {
    const skill = new File(['---\nname: folder-limit\ndescription: Test\n---\n'], 'SKILL.md');
    const asset = new File([], 'asset.bin');
    const size = vi.spyOn(asset, 'size', 'get').mockReturnValue(limit - skill.size);
    const read = vi.spyOn(asset, 'arrayBuffer');
    const source = [{ path: skill.name, file: skill }, { path: asset.name, file: asset }];

    expect((await inspectSkillPackage(source)).items).toMatchObject([{ totalBytes: limit }]);
    size.mockReturnValue(limit - skill.size + 1);
    await expect(inspectSkillPackage(source)).rejects.toMatchObject({ code: 'tooLarge' });
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects an oversized ZIP before reading it', async () => {
    const blob = new Blob();
    vi.spyOn(blob, 'size', 'get').mockReturnValue(limit + 1);
    const read = vi.spyOn(blob, 'arrayBuffer');

    await expect(inspectSkillPackage(blob)).rejects.toMatchObject({ code: 'tooLarge' });
    expect(read).not.toHaveBeenCalled();
  });

  it('imports ZIP entries that use data descriptors and preserves arbitrary filenames', async () => {
    const chunks: BlobPart[] = [];
    const zip = new Zip((error, bytes) => {
      if (error) throw error;
      chunks.push(bytes as BlobPart);
    });
    const skill = new ZipDeflate('SKILL.md');
    zip.add(skill);
    skill.push(strToU8('---\nname: descriptor-zip\ndescription: Test\n---\n'), true);
    const asset = new ZipDeflate('__proto__');
    zip.add(asset);
    asset.push(strToU8('ordinary file contents'), true);
    zip.end();

    const source = new Blob(chunks);
    await importSkillPackage(source, { conflictStrategy: 'overwrite' });
    expect(await vfs.readFile(`${CEBIAN_SKILLS_DIR}/descriptor-zip/__proto__`, 'utf8'))
      .toBe('ordinary file contents');
  });

  it('preserves the installed skill if a replacement folder file becomes unreadable', async () => {
    const path = `${CEBIAN_SKILLS_DIR}/unreadable-folder/SKILL.md`;
    await vfs.writeFile(path, 'Original skill');
    const skill = new File(['---\nname: unreadable-folder\ndescription: Test\n---\n'], 'SKILL.md');
    const asset = new File([], 'asset.bin');
    vi.spyOn(asset, 'arrayBuffer').mockRejectedValue(new Error('File changed'));

    await expect(importSkillPackage(
      [{ path: skill.name, file: skill }, { path: asset.name, file: asset }],
      { conflictStrategy: 'overwrite' },
    )).rejects.toThrow('File changed');
    expect(await vfs.readFile(path, 'utf8')).toBe('Original skill');
  });
});

interface TarTestEntry {
  path: string;
  data?: string;
  type?: string;
  declaredSize?: number;
}

function tarFixture(entries: TarTestEntry[]): Uint8Array<ArrayBuffer> {
  const blocks: Uint8Array<ArrayBuffer>[] = [];
  for (const { path, data = '', type = '0', declaredSize } of entries) {
    const payload = strToU8(data);
    const header = new Uint8Array(512);
    header.set(strToU8(path), 0);
    header.set(strToU8((declaredSize ?? payload.length).toString(8).padStart(11, '0')), 124);
    header.fill(32, 148, 156);
    header[156] = type.charCodeAt(0);
    header.set(strToU8('ustar'), 257);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.set(strToU8(checksum.toString(8).padStart(6, '0') + '\0 '), 148);
    const padded = new Uint8Array(Math.ceil(payload.length / 512) * 512);
    padded.set(payload);
    blocks.push(header, padded);
  }
  const archive = new Uint8Array(blocks.reduce((size, block) => size + block.length, 1024));
  let offset = 0;
  for (const block of blocks) {
    archive.set(block, offset);
    offset += block.length;
  }
  return archive;
}

function paxRecord(key: string, value: string): string {
  const record = ` ${key}=${value}\n`;
  const recordBytes = strToU8(record).length;
  let digits = String(recordBytes).length;
  if (String(recordBytes + digits).length > digits) digits++;
  return (recordBytes + digits) + record;
}

describe('TAR skill import', () => {
  const entryText = '---\nname: packaged-skill\ndescription: Test\n---\n';

  it.each(['tar', 'tar.gz', 'tgz'])('previews and imports .%s with a nested asset', async (extension) => {
    const skill = `test-${extension.replace('.', '-')}`;
    const archive = tarFixture([
      { path: './', type: '5' },
      { path: './SKILL.md', data: entryText.replace('packaged-skill', skill) },
      { path: './references/教程.txt', data: 'reference' },
      { path: './._SKILL.md', data: '\x00\x05\x16\x07macOS metadata' },
      { path: './references/._asset', data: 'regular file' },
    ]);
    const bytes = extension === 'tar' ? archive : gzipSync(archive);
    const source = new File([bytes as BlobPart], `skill.${extension}`);

    expect((await inspectSkillPackage(source)).items).toMatchObject([{ name: skill, fileCount: 3 }]);
    await importSkillPackage(source, { conflictStrategy: 'rename' });
    expect(await vfs.readFile(`${CEBIAN_SKILLS_DIR}/${skill}/references/教程.txt`, 'utf8')).toBe('reference');
    expect(await vfs.readFile(`${CEBIAN_SKILLS_DIR}/${skill}/references/._asset`, 'utf8')).toBe('regular file');
  });

  it('reads PAX and GNU long filenames inside a skill directory', async () => {
    const paxName = 'packaged-skill/references/' + '汉'.repeat(36) + '.txt';
    const gnuName = 'packaged-skill/references/' + 'b'.repeat(100) + '.txt';
    const archive = tarFixture([
      { path: 'packaged-skill/SKILL.md', data: entryText },
      { path: 'PaxHeaders/reference', type: 'x', data: paxRecord('path', paxName) },
      { path: 'ignored', data: 'pax' },
      { path: '././@LongLink', type: 'L', data: gnuName + '\0' },
      { path: 'ignored', data: 'gnu' },
    ]);

    const source = new Blob([archive]);
    await importSkillPackage(source, { conflictStrategy: 'rename' });
    expect(await vfs.readFile(`${CEBIAN_SKILLS_DIR}/${paxName}`, 'utf8')).toBe('pax');
    expect(await vfs.readFile(`${CEBIAN_SKILLS_DIR}/${gnuName}`, 'utf8')).toBe('gnu');
  });

  it('skips extended attributes and restores GNU PAX sparse files', async () => {
    const map = '2\n1\n1\n7\n1\n';
    const archive = tarFixture([
      { path: 'PaxHeaders/skill', type: 'x', data: paxRecord('SCHILY.xattr.example', 'x'.repeat(70000)) },
      { path: 'SKILL.md', data: entryText.replace('packaged-skill', 'sparse-skill') },
      { path: 'PaxHeaders/sparse', type: 'x', data:
        paxRecord('GNU.sparse.major', '1') + paxRecord('GNU.sparse.minor', '0')
        + paxRecord('GNU.sparse.realsize', '8') + paxRecord('GNU.sparse.name', 'references/sparse.bin') },
      { path: 'GNUSparseFile/sparse.bin', data: map.padEnd(512, '\0') + 'AZ' },
    ]);
    const source = new Blob([archive]);

    await importSkillPackage(source, { conflictStrategy: 'rename' });
    const data = await vfs.readFile(`${CEBIAN_SKILLS_DIR}/sparse-skill/references/sparse.bin`);
    expect([...data]).toEqual([0, 65, 0, 0, 0, 0, 0, 90]);
  });

  it('rejects unsafe paths, links, and oversized TAR entries', async () => {
    const skill = { path: 'SKILL.md', data: entryText };
    const unsafe = new Blob([tarFixture([skill, { path: '../reference.txt', data: 'reference' }])]);
    const link = new Blob([tarFixture([skill, { path: 'reference.txt', type: '2' }])]);
    const large = gzipSync(tarFixture([skill, { path: 'asset.bin', declaredSize: 300 * 1024 * 1024 }]));

    await expect(inspectSkillPackage(unsafe)).rejects.toMatchObject({ code: 'unsafePath' });
    await expect(inspectSkillPackage(link)).rejects.toMatchObject({ code: 'invalid' });
    await expect(inspectSkillPackage(new Blob([large as BlobPart]))).rejects.toMatchObject({ code: 'tooLarge' });
  });

  it('rejects gzip with a damaged trailer even when the TAR entries are complete', async () => {
    const gzip = gzipSync(tarFixture([{ path: 'SKILL.md', data: entryText }]));
    gzip[gzip.byteLength - 8] ^= 1;
    await expect(inspectSkillPackage(new Blob([gzip as BlobPart]))).rejects.toMatchObject({ code: 'invalid' });
  });

  it('accepts TAR data split across GZIP members followed by zero padding', async () => {
    const data = tarFixture([{ path: 'SKILL.md', data: entryText }]);
    const head = gzipSync(data.subarray(0, 700));
    const tail = gzipSync(data.subarray(700));
    const source = new Blob([head as BlobPart, tail as BlobPart, new Uint8Array(16)]);
    expect((await inspectSkillPackage(source)).items).toMatchObject([{ name: 'packaged-skill' }]);
  });
});
