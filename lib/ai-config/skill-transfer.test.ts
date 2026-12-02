import 'fake-indexeddb/auto';
import { strToU8, Zip, ZipDeflate, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR } from '@/lib/persistence/vfs-paths';
import { importSkillPackage, inspectSkillPackage } from './skill-transfer';
import { getSkillGrant, setSkillGrant } from './skill-grants';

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
