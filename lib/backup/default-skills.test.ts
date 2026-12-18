import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { defaultSkillPackages } from '@/lib/ai-config/bundled-skills';
import {
  computeSkillPackageDigest,
  installDefaultSkills,
  isUnmodifiedDefaultSkill,
} from '@/lib/ai-config/default-skills';
import { getSkillGrant, setSkillGrant } from '@/lib/ai-config/skill-grants';
import { normalizePath, vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR } from '@/lib/persistence/vfs-paths';
import { packArchive, unpackArchive } from './archive';
import { createBackup } from './collect';
import { vfsPathToKey } from './payload-format';
import { inspectBackup, restoreBackup } from './restore';

const SKILLS_ROOT = normalizePath(CEBIAN_SKILLS_DIR);

async function clearSkillsDir(): Promise<void> {
  if (!(await vfs.exists(SKILLS_ROOT))) return;
  for (const name of await vfs.readdir(SKILLS_ROOT)) {
    await vfs.rm(`${SKILLS_ROOT}/${name}`, { recursive: true, force: true });
  }
}

beforeEach(async () => {
  fakeBrowser.reset();
  await clearSkillsDir();
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValue({ version: '1.12.2' } as chrome.runtime.Manifest);
});

afterEach(async () => {
  await clearSkillsDir();
  vi.restoreAllMocks();
});

describe('default-skills 指纹识别与备份防降级', () => {
  it('未改动的内置技能命中指纹，任意微调或未知技能均返回 false', async () => {
    for (const pkg of defaultSkillPackages) {
      expect(await isUnmodifiedDefaultSkill(pkg.name, pkg.files, defaultSkillPackages)).toBe(true);
    }
    const creator = defaultSkillPackages.find((p) => p.name === 'skill-creator')!;
    const modified = { ...creator.files, 'SKILL.md': `${creator.files['SKILL.md']}\n<!-- user note -->` };
    expect(await isUnmodifiedDefaultSkill('skill-creator', modified, defaultSkillPackages)).toBe(false);
    expect(await isUnmodifiedDefaultSkill('custom-skill', creator.files, defaultSkillPackages)).toBe(false);
    // 确定性哈希
    const d1 = await computeSkillPackageDigest({ 'b.md': '2', 'a.md': '1' });
    const d2 = await computeSkillPackageDigest({ 'a.md': '1', 'b.md': '2' });
    expect(d1).toBe(d2);
  });

  it('导出时自动省略未改动的内置技能，完整保留用户改过的内置技能与自建技能', async () => {
    await installDefaultSkills(defaultSkillPackages);
    // 修改 find-skills，保留 skill-creator 原样，并新增自定义技能
    await vfs.writeFile(`${SKILLS_ROOT}/find-skills/SKILL.md`, '# My customized find-skills');
    await vfs.writeFile(`${SKILLS_ROOT}/my-helper/SKILL.md`, '# Custom helper');

    const zip = await createBackup({
      name: 'Skills',
      description: '',
      categories: ['skillsPrompts'],
      includeWorkspaces: false,
    });
    const manifest = inspectBackup(zip);
    expect(manifest.categories.skillsPrompts.omittedDefaultSkills).toEqual(['skill-creator']);
    expect(manifest.categories.skillsPrompts.fileCount).toBe(2);

    const bundle = await unpackArchive(zip);
    expect(bundle.files[vfsPathToKey(`${SKILLS_ROOT}/skill-creator/SKILL.md`)]).toBeUndefined();
    expect(bundle.files[vfsPathToKey(`${SKILLS_ROOT}/find-skills/SKILL.md`)]).toBeDefined();
    expect(bundle.files[vfsPathToKey(`${SKILLS_ROOT}/my-helper/SKILL.md`)]).toBeDefined();
  });

  it('replace 恢复自动补齐被省略的当前版本内置技能，保留用户修改，并撤销被覆写技能旧授权', async () => {
    await installDefaultSkills(defaultSkillPackages);
    await vfs.writeFile(`${SKILLS_ROOT}/find-skills/SKILL.md`, '# Customized find-skills');
    await vfs.writeFile(`${SKILLS_ROOT}/my-helper/SKILL.md`, '# Custom helper');
    const zip = await createBackup({
      name: 'Skills',
      description: '',
      categories: ['skillsPrompts'],
      includeWorkspaces: false,
    });

    // 目标环境：删除自定义技能，并给 my-helper 挂一条旧的「始终允许」授权
    await clearSkillsDir();
    await installDefaultSkills(defaultSkillPackages);
    await setSkillGrant('my-helper', ['tabs']);
    expect(await getSkillGrant('my-helper')).toBeDefined();

    await restoreBackup(zip, undefined, { strategy: 'replace', categories: ['skillsPrompts'] });

    // 未改动的 skill-creator 自动保留/补齐为当前最新版
    const currentCreator = defaultSkillPackages.find((p) => p.name === 'skill-creator')!;
    expect(await vfs.readFile(`${SKILLS_ROOT}/skill-creator/SKILL.md`, 'utf8')).toBe(currentCreator.files['SKILL.md']);
    // 用户改动过的 find-skills 与自建技能完整还原
    expect(await vfs.readFile(`${SKILLS_ROOT}/find-skills/SKILL.md`, 'utf8')).toBe('# Customized find-skills');
    expect(await vfs.readFile(`${SKILLS_ROOT}/my-helper/SKILL.md`, 'utf8')).toBe('# Custom helper');
    // 覆写技能后，旧权限授权被撤销
    expect(await getSkillGrant('my-helper')).toBeUndefined();
  });

  it('旧版备份包含未改动内置技能且时间戳更新时，merge 与 replace 均不触发反向降级且不计入跳过冲突', async () => {
    await installDefaultSkills(defaultSkillPackages);
    await vfs.writeFile(`${SKILLS_ROOT}/my-helper/SKILL.md`, '# From legacy backup');

    // 先导出不含内置技能的包，再手动注入一份“旧版备份原样打包的内置技能”（带更晚 mtime）
    const baseZip = await createBackup({
      name: 'Legacy',
      description: '',
      categories: ['skillsPrompts'],
      includeWorkspaces: false,
    });
    const bundle = await unpackArchive(baseZip);
    const enc = new TextEncoder();
    const index: Record<string, number> = JSON.parse(new TextDecoder().decode(bundle.files['vfs-index.json']));
    const futureMtime = Date.now() + 86_400_000;
    const creator = defaultSkillPackages.find((p) => p.name === 'skill-creator')!;
    for (const [rel, content] of Object.entries(creator.files)) {
      const key = vfsPathToKey(`${SKILLS_ROOT}/skill-creator/${rel}`);
      bundle.files[key] = enc.encode(content);
      index[key] = futureMtime;
    }
    delete bundle.manifest.categories.skillsPrompts.omittedDefaultSkills;
    bundle.files['vfs-index.json'] = enc.encode(JSON.stringify(index));
    const legacyZip = await packArchive(bundle);

    // 模拟目标端本地安装了当前版本（用不同的内容验证 merge 下未改动旧包不会被写入）
    await clearSkillsDir();
    await installDefaultSkills(defaultSkillPackages);
    await vfs.writeFile(`${SKILLS_ROOT}/skill-creator/SKILL.md`, '# Local newer version');

    const mergeResult = await restoreBackup(legacyZip, undefined, {
      strategy: 'merge',
      categories: ['skillsPrompts'],
    });
    // 本地新版未被旧包里未改动的默认技能覆盖，且不触发冲突 skipped 提示
    expect(await vfs.readFile(`${SKILLS_ROOT}/skill-creator/SKILL.md`, 'utf8')).toBe('# Local newer version');
    expect(await vfs.readFile(`${SKILLS_ROOT}/my-helper/SKILL.md`, 'utf8')).toBe('# From legacy backup');
    expect(mergeResult.vfs?.skipped).toBe(0);

    // replace 模式同样过滤未改动的旧版内置技能，并自动补齐当前版本的内置默认技能
    const replaceResult = await restoreBackup(legacyZip, undefined, {
      strategy: 'replace',
      categories: ['skillsPrompts'],
    });
    expect(await vfs.readFile(`${SKILLS_ROOT}/skill-creator/SKILL.md`, 'utf8')).toBe(creator.files['SKILL.md']);
    expect(await vfs.readFile(`${SKILLS_ROOT}/my-helper/SKILL.md`, 'utf8')).toBe('# From legacy backup');
    expect(replaceResult.vfs?.skipped).toBe(0);
  });

  it('原型链保留名目录（constructor / __proto__）不会在指纹比对中崩溃或污染原型', async () => {
    expect(await isUnmodifiedDefaultSkill('constructor', { 'SKILL.md': '# x' }, defaultSkillPackages)).toBe(false);
    expect(await isUnmodifiedDefaultSkill('hasOwnProperty', { 'SKILL.md': '# x' }, defaultSkillPackages)).toBe(false);
    await vfs.writeFile(`${SKILLS_ROOT}/constructor/SKILL.md`, '# custom');
    const zip = await createBackup({
      name: 'ProtoSafety',
      description: '',
      categories: ['skillsPrompts'],
      includeWorkspaces: false,
    });
    const bundle = await unpackArchive(zip);
    expect(bundle.files[vfsPathToKey(`${SKILLS_ROOT}/constructor/SKILL.md`)]).toBeDefined();
    await clearSkillsDir();
    await restoreBackup(zip, undefined, { strategy: 'replace', categories: ['skillsPrompts'] });
    expect(await vfs.readFile(`${SKILLS_ROOT}/constructor/SKILL.md`, 'utf8')).toBe('# custom');
  });
});
