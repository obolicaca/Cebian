import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import { ShellVfsAdapter } from './vfs-adapter';

const SID = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const ROOT = `/workspaces/${SID}`;
const SKILLS = '/home/user/.cebian/skills';

function adapter(mode: 'readonly' | 'readwrite' = 'readwrite') {
  return new ShellVfsAdapter({ sessionId: SID, mode, scope: 'global' });
}

beforeEach(async () => {
  await vfs.rm(`${SKILLS}/demo`, { recursive: true, force: true });
  await vfs.rm(`/workspaces/${OTHER}`, { recursive: true, force: true });
  await vfs.mkdir(ROOT, { recursive: true });
  await vfs.writeFile(`${ROOT}/SKILL.md`, '# demo\n');
});

describe('ShellVfsAdapter global scope', () => {
  it('reads and writes outside the session workspace, including ~/.cebian/skills', async () => {
    const fs = adapter();
    await fs.mkdir(`${SKILLS}/demo`, { recursive: true });
    await fs.cp(`${ROOT}/SKILL.md`, `${SKILLS}/demo/SKILL.md`);
    expect(await vfs.readFile(`${SKILLS}/demo/SKILL.md`, 'utf8')).toBe('# demo\n');
    expect(await fs.readFile(`${SKILLS}/demo/SKILL.md`)).toBe('# demo\n');
    expect(await fs.readdir('/')).toEqual(expect.arrayContaining(['home', 'workspaces', 'uploads']));
    await fs.mkdir(`/workspaces/${OTHER}`, { recursive: true });
    await fs.writeFile(`/workspaces/${OTHER}/note.txt`, 'x');
    expect(await vfs.readFile(`/workspaces/${OTHER}/note.txt`, 'utf8')).toBe('x');
    await fs.rm(`${SKILLS}/demo`, { recursive: true });
    expect(await vfs.exists(`${SKILLS}/demo`)).toBe(false);
  });

  it.each([
    '/', '/home', '/home/user', '/home/user/.cebian', SKILLS,
    '/home/user/.cebian/prompts', '/home/user/.cebian/memories', '/workspaces', '/uploads', ROOT,
  ])('refuses to remove or rename system path %s', async (path) => {
    const fs = adapter();
    await expect(fs.rm(path, { recursive: true, force: true })).rejects.toThrow(/EACCES/);
    expect(fs.securityViolation?.code).toBe('system-path');
    await expect(adapter().mv(path, '/uploads/renamed')).rejects.toThrow(/EACCES/);
    expect(await vfs.exists(path)).toBe(true);
  });

  it('refuses to replace a system directory via mv destination', async () => {
    await vfs.writeFile('/uploads/tmp-file.txt', 'x');
    try {
      await expect(adapter().mv('/uploads/tmp-file.txt', SKILLS)).rejects.toThrow(/EACCES/);
      expect((await vfs.stat(SKILLS)).isDirectory()).toBe(true);
    } finally {
      await vfs.rm('/uploads/tmp-file.txt', { force: true });
    }
  });

  it('refuses to remove or rename system directories reached through an intermediate symlink', async () => {
    const fs = adapter();
    await fs.symlink('/home', `${ROOT}/h`);
    await fs.symlink('/', `${ROOT}/r`);
    try {
      await expect(fs.rm(`${ROOT}/h/user`, { recursive: true, force: true })).rejects.toThrow(/EACCES/);
      await expect(adapter().mv(`${ROOT}/r/uploads`, `${ROOT}/stolen`)).rejects.toThrow(/EACCES/);
      await expect(adapter().chmod('/home', 0)).rejects.toThrow(/EACCES/);
      expect(await vfs.exists('/home/user/.cebian/skills')).toBe(true);
      expect(await vfs.exists('/uploads')).toBe(true);
    } finally {
      await vfs.unlink(`${ROOT}/h`);
      await vfs.unlink(`${ROOT}/r`);
    }
  });

  it('allows moving a file into a system directory', async () => {
    await vfs.writeFile(`${ROOT}/move-me.txt`, 'm');
    await adapter().mv(`${ROOT}/move-me.txt`, '/uploads/move-me.txt');
    try {
      expect(await vfs.readFile('/uploads/move-me.txt', 'utf8')).toBe('m');
    } finally {
      await vfs.rm('/uploads/move-me.txt', { force: true });
    }
  });

  it('keeps the readonly lock in global scope', async () => {
    const fs = adapter('readonly');
    await expect(fs.writeFile(`${SKILLS}/x.md`, 'x')).rejects.toThrow(/EACCES/);
    expect(await fs.readdir(SKILLS)).toBeInstanceOf(Array);
  });

  it('still routes /tmp to memory and keeps workspace scope locked by default', async () => {
    const fs = adapter();
    await fs.writeFile('/tmp/a.txt', 'mem');
    expect(await fs.readFile('/tmp/a.txt')).toBe('mem');
    expect(await vfs.exists('/tmp/a.txt')).toBe(false);
    const locked = new ShellVfsAdapter({ sessionId: SID, mode: 'readwrite' });
    await expect(locked.readdir(SKILLS)).rejects.toThrow(/EACCES/);
  });
});
