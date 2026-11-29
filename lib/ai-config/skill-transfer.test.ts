import 'fake-indexeddb/auto';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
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
