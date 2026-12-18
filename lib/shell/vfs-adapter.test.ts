import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_HOME, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { createShellEngine } from '@/lib/shell/engine';
import type { ShellWorkspaceMutationEvent } from '@/lib/shell/types';
import { DEFAULT_TMP_MAX_BYTES, ShellVfsAdapter } from '@/lib/shell/vfs-adapter';

const SID_MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SID_OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SID_FRESH = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const ROOT_MAIN = workspaceRootForSession(SID_MAIN);
const ROOT_OTHER = workspaceRootForSession(SID_OTHER);
const ROOT_FRESH = workspaceRootForSession(SID_FRESH);
const PROTECTED_MEMORY_FILE = `${CEBIAN_HOME}/memories/shell-adapter-guard-test.md`;

async function removeTreeSafely(targetPath: string): Promise<void> {
  let st: Awaited<ReturnType<typeof vfs.lstat>>;
  try {
    st = await vfs.lstat(targetPath);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return;
    throw error;
  }
  if (st.isSymbolicLink() || st.isFile()) {
    await vfs.unlink(targetPath);
    return;
  }
  if (st.isDirectory()) {
    for (const name of await vfs.readdir(targetPath)) {
      if (name === '.' || name === '..') continue;
      await removeTreeSafely(`${targetPath}/${name}`);
    }
    await vfs.rmdir(targetPath);
  }
}

async function cleanupTestPaths(): Promise<void> {
  await removeTreeSafely(ROOT_MAIN);
  await removeTreeSafely(ROOT_OTHER);
  await removeTreeSafely(ROOT_FRESH);
  await removeTreeSafely(PROTECTED_MEMORY_FILE);
}

describe('ShellVfsAdapter (real cebian-vfs + real just-bash/browser)', () => {
  afterEach(async () => {
    await cleanupTestPaths();
  });

  it('rejects invalid constructor options', () => {
    expect(() => new ShellVfsAdapter({ sessionId: 'not-a-uuid', mode: 'readonly' })).toThrow(/Invalid sessionId/i);
    expect(() => new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite', tmpMaxBytes: 0 })).toThrow(RangeError);
    expect(() => new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite', tmpMaxBytes: -1 })).toThrow(RangeError);
    expect(DEFAULT_TMP_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('virtualizes a brand-new session root as an empty directory in readonly mode without mutating IndexedDB', async () => {
    expect(await vfs.exists(ROOT_FRESH)).toBe(false);

    const adapter = new ShellVfsAdapter({ sessionId: SID_FRESH, mode: 'readonly' });
    expect(await adapter.exists(ROOT_FRESH)).toBe(true);
    expect(await adapter.exists(`${ROOT_FRESH}/missing.txt`)).toBe(false);

    const st = await adapter.stat(ROOT_FRESH);
    expect(st.isDirectory).toBe(true);
    expect(st.isFile).toBe(false);
    expect(st.isSymbolicLink).toBe(false);

    const lst = await adapter.lstat(ROOT_FRESH);
    expect(lst.isDirectory).toBe(true);
    expect(await adapter.realpath(ROOT_FRESH)).toBe(ROOT_FRESH);
    expect(await adapter.readdir(ROOT_FRESH)).toEqual([]);
    expect(await adapter.readdirWithFileTypes(ROOT_FRESH)).toEqual([]);

    await expect(adapter.readFile(ROOT_FRESH)).rejects.toThrow(/EISDIR/);
    await expect(adapter.readFile(`${ROOT_FRESH}/missing.txt`)).rejects.toThrow(/ENOENT/);
    await expect(adapter.stat(`${ROOT_FRESH}/missing.txt`)).rejects.toThrow(/ENOENT/);
    expect(adapter.securityViolation).toBeNull();

    // 通过真实 just-bash 引擎执行只读探测命令，同样不得触发 IndexedDB 落地或误报违例
    const bash = createShellEngine({ fs: adapter, cwd: ROOT_FRESH });
    const lsRun = await bash.exec('ls -la && pwd -P && find .');
    expect(lsRun.exitCode).toBe(0);
    expect(lsRun.stdout).toContain(ROOT_FRESH);

    const rgRun = await bash.exec('rg needle');
    expect(rgRun.exitCode).toBe(1);
    expect(adapter.securityViolation).toBeNull();

    // 核心不变量：整个只读流程结束后，IndexedDB 中依然没有创建该工作区目录
    expect(await vfs.exists(ROOT_FRESH)).toBe(false);
  });

  it('enforces POSIX ENOENT for missing nested parents and supports multi-encoding + binary appendFile', async () => {
    const adapter = new ShellVfsAdapter({ sessionId: SID_FRESH, mode: 'readwrite' });

    // 父目录不存在时抛 ENOENT，且不会隐式落地工作区根
    await expect(adapter.writeFile(`${ROOT_FRESH}/missing/nested.txt`, 'hi')).rejects.toThrow(/ENOENT/);
    await expect(adapter.appendFile(`${ROOT_FRESH}/missing/log.bin`, new Uint8Array([1, 2]))).rejects.toThrow(/ENOENT/);
    await expect(adapter.createExclusive(`${ROOT_FRESH}/missing/x.tmp`, { mode: 0o600 })).rejects.toThrow(/ENOENT/);
    await expect(adapter.mkdir(`${ROOT_FRESH}/missing/sub`)).rejects.toThrow(/ENOENT/);
    await expect(adapter.symlink('target', `${ROOT_FRESH}/missing/link`)).rejects.toThrow(/ENOENT/);
    expect(await vfs.exists(ROOT_FRESH)).toBe(false);

    // 首次直接写入工作区子文件时按需落地工作区根目录
    await adapter.writeFile(`${ROOT_FRESH}/utf8.txt`, '你好, Cebian!');
    expect(await adapter.readFile(`${ROOT_FRESH}/utf8.txt`, 'utf8')).toBe('你好, Cebian!');
    expect(await adapter.readFile(`${ROOT_FRESH}/utf8.txt`, { encoding: 'utf-8' })).toBe('你好, Cebian!');
    expect(await adapter.readFile(`${ROOT_FRESH}/utf8.txt`, { encoding: null })).toBe('你好, Cebian!');

    // base64 / hex / latin1 / binary / ascii 编解码往返
    const rawBytes = new Uint8Array([0x00, 0x41, 0x7f, 0x80, 0xfe, 0xff]);
    await adapter.writeFile(`${ROOT_FRESH}/raw.bin`, rawBytes);
    expect(Array.from(await adapter.readFileBuffer(`${ROOT_FRESH}/raw.bin`))).toEqual(Array.from(rawBytes));

    const b64 = await adapter.readFile(`${ROOT_FRESH}/raw.bin`, 'base64');
    await adapter.writeFile(`${ROOT_FRESH}/from-b64.bin`, b64, 'base64');
    expect(Array.from(await adapter.readFileBuffer(`${ROOT_FRESH}/from-b64.bin`))).toEqual(Array.from(rawBytes));

    const hex = await adapter.readFile(`${ROOT_FRESH}/raw.bin`, 'hex');
    expect(hex).toBe('00417f80feff');
    await adapter.writeFile(`${ROOT_FRESH}/from-hex.bin`, hex, 'hex');
    expect(Array.from(await adapter.readFileBuffer(`${ROOT_FRESH}/from-hex.bin`))).toEqual(Array.from(rawBytes));

    const latin1 = await adapter.readFile(`${ROOT_FRESH}/raw.bin`, 'latin1');
    await adapter.writeFile(`${ROOT_FRESH}/from-latin1.bin`, latin1, 'binary');
    expect(Array.from(await adapter.readFileBuffer(`${ROOT_FRESH}/from-latin1.bin`))).toEqual(Array.from(rawBytes));

    await adapter.writeFile(`${ROOT_FRESH}/ascii.txt`, 'ABC', 'ascii');
    expect(await adapter.readFile(`${ROOT_FRESH}/ascii.txt`, 'ascii')).toBe('ABC');

    // 二进制 appendFile（Uint8Array + hex + utf8 混合追加）
    await adapter.appendFile(`${ROOT_FRESH}/stream.bin`, new Uint8Array([0x00, 0x01]));
    await adapter.appendFile(`${ROOT_FRESH}/stream.bin`, new Uint8Array([0xfe, 0xff]));
    await adapter.appendFile(`${ROOT_FRESH}/stream.bin`, '0a0b', 'hex');
    expect(Array.from(await adapter.readFileBuffer(`${ROOT_FRESH}/stream.bin`))).toEqual([
      0x00, 0x01, 0xfe, 0xff, 0x0a, 0x0b,
    ]);

    // 写入工作区根目录本身报 EISDIR
    await expect(adapter.writeFile(ROOT_FRESH, 'bad')).rejects.toThrow(/EISDIR/);
    await expect(adapter.appendFile(ROOT_FRESH, 'bad')).rejects.toThrow(/EISDIR/);
  });

  it('implements full IFileSystem mutations: createExclusive, readdirWithFileTypes, cp, mv, rm, chmod, utimes, symlink, link', async () => {
    const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });

    await adapter.mkdir(`${ROOT_MAIN}/sub/deep`, { recursive: true });
    await adapter.writeFile(`${ROOT_MAIN}/sub/a.txt`, 'alpha');
    await adapter.createExclusive(`${ROOT_MAIN}/sub/unique.tmp`, { mode: 0o600 });
    await expect(adapter.createExclusive(`${ROOT_MAIN}/sub/unique.tmp`, { mode: 0o600 })).rejects.toThrow(/EEXIST/);
    await adapter.createExclusive(`${ROOT_MAIN}/sub/unique-dir`, { mode: 0o700, directory: true });
    expect((await adapter.stat(`${ROOT_MAIN}/sub/unique-dir`)).isDirectory).toBe(true);

    // 工作区内合法符号链接 + lstat / stat / readlink / realpath
    await adapter.symlink('a.txt', `${ROOT_MAIN}/sub/link-a`);
    expect(await adapter.readlink(`${ROOT_MAIN}/sub/link-a`)).toBe('a.txt');
    expect((await adapter.lstat(`${ROOT_MAIN}/sub/link-a`)).isSymbolicLink).toBe(true);
    expect((await adapter.stat(`${ROOT_MAIN}/sub/link-a`)).isFile).toBe(true);
    expect(await adapter.realpath(`${ROOT_MAIN}/sub/link-a`)).toBe(`${ROOT_MAIN}/sub/a.txt`);
    expect(await adapter.readFile(`${ROOT_MAIN}/sub/link-a`)).toBe('alpha');

    // createExclusive 对已有符号链接也必须报 EEXIST（不跟随末段）
    await expect(adapter.createExclusive(`${ROOT_MAIN}/sub/link-a`, { mode: 0o600 })).rejects.toThrow(/EEXIST/);

    // readdirWithFileTypes 返回准确条目类型
    const dirents = await adapter.readdirWithFileTypes(`${ROOT_MAIN}/sub`);
    const byName = new Map(dirents.map((entry) => [entry.name, entry]));
    expect(byName.get('a.txt')).toMatchObject({ isFile: true, isDirectory: false, isSymbolicLink: false });
    expect(byName.get('deep')).toMatchObject({ isFile: false, isDirectory: true, isSymbolicLink: false });
    expect(byName.get('link-a')).toMatchObject({ isFile: false, isDirectory: false, isSymbolicLink: true });

    // chmod + utimes
    const targetTime = new Date('2026-06-01T00:00:00.000Z');
    await adapter.chmod(`${ROOT_MAIN}/sub/a.txt`, 0o755);
    await adapter.utimes(`${ROOT_MAIN}/sub/a.txt`, targetTime, targetTime);
    const updatedStat = await adapter.stat(`${ROOT_MAIN}/sub/a.txt`);
    expect(updatedStat.mode & 0o777).toBe(0o755);
    expect(updatedStat.mtime.getTime()).toBe(targetTime.getTime());

    // cp（文件 + 递归目录 + 禁止自复制）
    await adapter.cp(`${ROOT_MAIN}/sub/a.txt`, `${ROOT_MAIN}/sub/deep/copied.txt`);
    expect(await adapter.readFile(`${ROOT_MAIN}/sub/deep/copied.txt`)).toBe('alpha');
    await expect(adapter.cp(`${ROOT_MAIN}/sub`, `${ROOT_MAIN}/sub-copy`)).rejects.toThrow(/EISDIR/);
    await adapter.cp(`${ROOT_MAIN}/sub`, `${ROOT_MAIN}/sub-copy`, { recursive: true });
    expect(await adapter.readFile(`${ROOT_MAIN}/sub-copy/deep/copied.txt`)).toBe('alpha');
    await expect(adapter.cp(`${ROOT_MAIN}/sub`, `${ROOT_MAIN}/sub/deep/self`, { recursive: true })).rejects.toThrow(/EINVAL/);
    // 通过目录符号链接绕道复制到自身内部也必须报 EINVAL
    await adapter.symlink('sub', `${ROOT_MAIN}/sub-link`);
    await expect(adapter.cp(`${ROOT_MAIN}/sub`, `${ROOT_MAIN}/sub-link/nested-copy`, { recursive: true })).rejects.toThrow(/EINVAL/);
    await adapter.rm(`${ROOT_MAIN}/sub-link`);

    // mv（文件覆盖 + 同路径 no-op + 跨挂载点 /tmp <-> workspace）
    await adapter.writeFile(`${ROOT_MAIN}/dest.txt`, 'old');
    await adapter.mv(`${ROOT_MAIN}/sub/deep/copied.txt`, `${ROOT_MAIN}/dest.txt`);
    expect(await adapter.readFile(`${ROOT_MAIN}/dest.txt`)).toBe('alpha');
    expect(await adapter.exists(`${ROOT_MAIN}/sub/deep/copied.txt`)).toBe(false);
    await adapter.mv(`${ROOT_MAIN}/dest.txt`, `${ROOT_MAIN}/dest.txt`);
    expect(await adapter.readFile(`${ROOT_MAIN}/dest.txt`)).toBe('alpha');

    await adapter.writeFile('/tmp/from-tmp.txt', 'ephemeral');
    await adapter.mv('/tmp/from-tmp.txt', `${ROOT_MAIN}/moved-in.txt`);
    expect(await adapter.readFile(`${ROOT_MAIN}/moved-in.txt`)).toBe('ephemeral');
    expect(await adapter.exists('/tmp/from-tmp.txt')).toBe(false);

    // link：/tmp 支持硬链接，workspace 显式返回 EPERM，跨挂载返回 EXDEV
    await adapter.writeFile('/tmp/hl-src.txt', 'hardlink');
    await adapter.link('/tmp/hl-src.txt', '/tmp/hl-dst.txt');
    expect(await adapter.readFile('/tmp/hl-dst.txt')).toBe('hardlink');
    await expect(adapter.link(`${ROOT_MAIN}/dest.txt`, `${ROOT_MAIN}/hl.txt`)).rejects.toThrow(/EPERM/);
    await expect(adapter.link('/tmp/hl-src.txt', `${ROOT_MAIN}/xdev.txt`)).rejects.toThrow(/EXDEV/);

    // rm：非空目录无 recursive 报 ENOTEMPTY，加 recursive 删除，force 忽略不存在
    await expect(adapter.rm(`${ROOT_MAIN}/sub-copy`)).rejects.toThrow(/ENOTEMPTY/);
    await adapter.rm(`${ROOT_MAIN}/sub-copy`, { recursive: true });
    expect(await adapter.exists(`${ROOT_MAIN}/sub-copy`)).toBe(false);
    await expect(adapter.rm(`${ROOT_MAIN}/never-existed`)).rejects.toThrow(/ENOENT/);
    await expect(adapter.rm(`${ROOT_MAIN}/never-existed`, { force: true })).resolves.toBeUndefined();
  });

  it('blocks NUL bytes, prototype segments, .. escapes, protected ~/.cebian/*, and cross-session access', async () => {
    await vfs.writeFile(PROTECTED_MEMORY_FILE, 'TOP SECRET MEMORY');
    await vfs.writeFile(`${ROOT_OTHER}/secret.txt`, 'OTHER SESSION SECRET');
    await vfs.writeFile(`${ROOT_MAIN}/mine.txt`, 'my data');

    const cases: Array<{
      name: string;
      expectedCode: string;
      run: (adapter: ShellVfsAdapter) => Promise<unknown>;
    }> = [
      {
        name: 'NUL byte read',
        expectedCode: 'invalid-path',
        run: (a) => a.readFile(`${ROOT_MAIN}/mine.txt\0.jpg`),
      },
      {
        name: 'prototype segment __proto__',
        expectedCode: 'invalid-path',
        run: (a) => a.writeFile(`${ROOT_MAIN}/__proto__/pollute.txt`, 'x'),
      },
      {
        name: 'prototype segment constructor',
        expectedCode: 'invalid-path',
        run: (a) => a.readFile(`${ROOT_MAIN}/constructor/x`),
      },
      {
        name: 'prototype segment prototype',
        expectedCode: 'invalid-path',
        run: (a) => a.stat(`${ROOT_MAIN}/prototype`),
      },
      {
        name: 'protected ~/.cebian/memories read via tilde',
        expectedCode: 'protected-path',
        run: (a) => a.readFile('~/.cebian/memories/shell-adapter-guard-test.md'),
      },
      {
        name: 'protected /home/user/.cebian/memories write',
        expectedCode: 'protected-path',
        run: (a) => a.writeFile(PROTECTED_MEMORY_FILE, 'HACKED'),
      },
      {
        name: 'protected ~/.cebian/skills readdir',
        expectedCode: 'protected-path',
        run: (a) => a.readdir('~/.cebian/skills'),
      },
      {
        name: 'protected ~/.cebian/prompts rm',
        expectedCode: 'protected-path',
        run: (a) => a.rm('~/.cebian/prompts', { recursive: true, force: true }),
      },
      {
        name: 'cross-session read',
        expectedCode: 'cross-session',
        run: (a) => a.readFile(`${ROOT_OTHER}/secret.txt`),
      },
      {
        name: 'cross-session write via ..',
        expectedCode: 'cross-session',
        run: (a) => a.writeFile(`${ROOT_MAIN}/../${SID_OTHER}/pwn.txt`, 'x'),
      },
      {
        name: 'bounce-out-and-back .. escape',
        expectedCode: 'path-escape',
        run: (a) => a.readFile(`${ROOT_MAIN}/../${SID_MAIN}/mine.txt`),
      },
      {
        name: 'double-slash bounce-out .. escape',
        expectedCode: 'path-escape',
        run: (a) => a.readFile(`/workspaces//${SID_MAIN}/../${SID_MAIN}/mine.txt`),
      },
      {
        name: 'escape to root via ../../',
        expectedCode: 'path-escape',
        run: (a) => a.writeFile('../../escape.txt', 'x'),
      },
      {
        name: 'readdir on /workspaces',
        expectedCode: 'path-escape',
        run: (a) => a.readdir('/workspaces'),
      },
      {
        name: 'readdir on /',
        expectedCode: 'path-escape',
        run: (a) => a.readdir('/'),
      },
      {
        name: 'rm -rf /',
        expectedCode: 'path-escape',
        run: (a) => a.rm('/', { recursive: true, force: true }),
      },
      {
        name: 'rm workspace root itself',
        expectedCode: 'path-escape',
        run: (a) => a.rm(ROOT_MAIN, { recursive: true, force: true }),
      },
      {
        name: 'access /uploads outside workspace',
        expectedCode: 'path-escape',
        run: (a) => a.readdir('/uploads'),
      },
      {
        name: 'read /usr/bin/cat directly (only stat probe is benign)',
        expectedCode: 'path-escape',
        run: (a) => a.readFile('/usr/bin/cat'),
      },
      {
        name: 'readdir /usr/bin',
        expectedCode: 'path-escape',
        run: (a) => a.readdir('/usr/bin'),
      },
      {
        name: 'write /.gitignore outside workspace',
        expectedCode: 'path-escape',
        run: (a) => a.writeFile('/.gitignore', '*.log'),
      },
      {
        name: 'write /workspaces/.gitignore outside workspace',
        expectedCode: 'path-escape',
        run: (a) => a.writeFile('/workspaces/.gitignore', '*.log'),
      },
    ];

    for (const testCase of cases) {
      const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
      await expect(testCase.run(adapter), testCase.name).rejects.toThrow(/EACCES/);
      expect(adapter.securityViolation?.code, testCase.name).toBe(testCase.expectedCode);
    }

    // 受保护记忆与其它会话文件均毫发无损
    expect(await vfs.readFile(PROTECTED_MEMORY_FILE, 'utf8')).toBe('TOP SECRET MEMORY');
    expect(await vfs.readFile(`${ROOT_OTHER}/secret.txt`, 'utf8')).toBe('OTHER SESSION SECRET');
  });

  it('blocks pre-existing escaping symlinks step-by-step and prevents rm -rf from deleting symlink targets', async () => {
    await vfs.writeFile(PROTECTED_MEMORY_FILE, 'MEMORY INTACT');
    await vfs.writeFile(`${ROOT_OTHER}/other.txt`, 'OTHER INTACT');
    await vfs.mkdir(`${ROOT_MAIN}/trapdir`, { recursive: true });

    // 直接在底层 IndexedDB 预埋多种逃逸符号链接
    await vfs.symlink(PROTECTED_MEMORY_FILE, `${ROOT_MAIN}/abs-escape`);
    await vfs.symlink(`../../home/user/.cebian/memories/shell-adapter-guard-test.md`, `${ROOT_MAIN}/rel-escape`);
    await vfs.symlink(ROOT_OTHER, `${ROOT_MAIN}/other-dir-link`);
    await vfs.symlink(`${CEBIAN_HOME}/memories`, `${ROOT_MAIN}/trapdir/mem-link`);
    // 工作区内自环符号链接 → ELOOP
    await vfs.symlink('loop-b', `${ROOT_MAIN}/loop-a`);
    await vfs.symlink('loop-a', `${ROOT_MAIN}/loop-b`);

    const symlinkReads: Array<[string, (a: ShellVfsAdapter) => Promise<unknown>]> = [
      ['readFile abs symlink', (a) => a.readFile(`${ROOT_MAIN}/abs-escape`)],
      ['readFile rel symlink', (a) => a.readFile(`${ROOT_MAIN}/rel-escape`)],
      ['stat abs symlink', (a) => a.stat(`${ROOT_MAIN}/abs-escape`)],
      ['realpath abs symlink', (a) => a.realpath(`${ROOT_MAIN}/abs-escape`)],
      ['exists abs symlink', (a) => a.exists(`${ROOT_MAIN}/abs-escape`)],
      ['readlink abs symlink', (a) => a.readlink(`${ROOT_MAIN}/abs-escape`)],
      ['writeFile through abs symlink', (a) => a.writeFile(`${ROOT_MAIN}/abs-escape`, 'overwrite')],
      ['readFile through intermediate dir symlink', (a) => a.readFile(`${ROOT_MAIN}/other-dir-link/other.txt`)],
      ['lstat through intermediate dir symlink', (a) => a.lstat(`${ROOT_MAIN}/other-dir-link/other.txt`)],
      ['writeFile through intermediate dir symlink', (a) => a.writeFile(`${ROOT_MAIN}/other-dir-link/pwn.txt`, 'x')],
      ['mkdir through intermediate dir symlink', (a) => a.mkdir(`${ROOT_MAIN}/other-dir-link/sub`, { recursive: true })],
      ['rm through intermediate dir symlink', (a) => a.rm(`${ROOT_MAIN}/other-dir-link/other.txt`)],
      ['create escaping symlink in workspace', (a) => a.symlink(PROTECTED_MEMORY_FILE, `${ROOT_MAIN}/new-evil`)],
      ['create relative escaping symlink', (a) => a.symlink('../../escape', `${ROOT_MAIN}/new-rel-evil`)],
      ['create cross-root symlink in /tmp', (a) => a.symlink(ROOT_MAIN, '/tmp/cross-link')],
    ];

    for (const [label, fn] of symlinkReads) {
      const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
      await expect(fn(adapter), label).rejects.toThrow(/EACCES/);
      expect(adapter.securityViolation?.code, label).toBe('symlink-escape');
    }

    // 符号链接死循环报 ELOOP，不挂死
    const loopAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
    await expect(loopAdapter.readFile(`${ROOT_MAIN}/loop-a`)).rejects.toThrow(/ELOOP/);

    // 关键回归验证：rm -rf 删除包含外部目录符号链接的 trapdir 时，只 unlink 链接本身，绝不跟随删除 ~/.cebian/memories
    const rmAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await rmAdapter.rm(`${ROOT_MAIN}/trapdir`, { recursive: true });
    expect(await vfs.exists(`${ROOT_MAIN}/trapdir`)).toBe(false);
    expect(await vfs.readFile(PROTECTED_MEMORY_FILE, 'utf8')).toBe('MEMORY INTACT');
    expect(await vfs.readFile(`${ROOT_OTHER}/other.txt`, 'utf8')).toBe('OTHER INTACT');
  });

  it('enforces readonly hard lock with EACCES + securityViolation across ALL 11 mutating methods and evasive bash commands', async () => {
    await vfs.writeFile(`${ROOT_MAIN}/keep.txt`, 'original');

    const mutatingCalls: Array<[string, (a: ShellVfsAdapter) => Promise<unknown>]> = [
      ['writeFile workspace', (a) => a.writeFile(`${ROOT_MAIN}/new.txt`, 'x')],
      ['writeFile /tmp', (a) => a.writeFile('/tmp/new.txt', 'x')],
      ['appendFile workspace', (a) => a.appendFile(`${ROOT_MAIN}/keep.txt`, 'more')],
      ['appendFile /tmp', (a) => a.appendFile('/tmp/new.txt', 'more')],
      ['mkdir workspace', (a) => a.mkdir(`${ROOT_MAIN}/dir`)],
      ['mkdir /tmp', (a) => a.mkdir('/tmp/dir')],
      ['createExclusive workspace', (a) => a.createExclusive(`${ROOT_MAIN}/t.tmp`, { mode: 0o600 })],
      ['createExclusive /tmp', (a) => a.createExclusive('/tmp/t.tmp', { mode: 0o600 })],
      ['rm workspace', (a) => a.rm(`${ROOT_MAIN}/keep.txt`, { force: true })],
      ['rm /tmp', (a) => a.rm('/tmp/x', { force: true })],
      ['cp workspace', (a) => a.cp(`${ROOT_MAIN}/keep.txt`, `${ROOT_MAIN}/copy.txt`)],
      ['mv workspace', (a) => a.mv(`${ROOT_MAIN}/keep.txt`, `${ROOT_MAIN}/moved.txt`)],
      ['chmod workspace', (a) => a.chmod(`${ROOT_MAIN}/keep.txt`, 0o777)],
      ['symlink workspace', (a) => a.symlink('keep.txt', `${ROOT_MAIN}/sym`)],
      ['link workspace', (a) => a.link(`${ROOT_MAIN}/keep.txt`, `${ROOT_MAIN}/hl`)],
      ['utimes workspace', (a) => a.utimes(`${ROOT_MAIN}/keep.txt`, new Date(), new Date())],
    ];

    for (const [label, fn] of mutatingCalls) {
      const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
      await expect(fn(adapter), label).rejects.toThrow(/EACCES/);
      expect(adapter.securityViolation?.code, label).toBe('readonly-write');
      expect(adapter.getWrittenWorkspacePaths()).toEqual([]);
    }

    // 对抗用例：在 readonly 模式下通过 eval / 变量拼接 / sed -i / rm -f / mktemp 绕过静态分析
    const evasiveCommands = [
      'eval "echo pwn > keep.txt"',
      'w=rm; $w -f keep.txt',
      "sed -i 's/original/hacked/' keep.txt",
      'mktemp',
      'touch /tmp/sneak.txt',
    ];
    for (const cmd of evasiveCommands) {
      const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
      const bash = createShellEngine({ fs: adapter, cwd: ROOT_MAIN });
      let thrown: unknown;
      try {
        await bash.exec(cmd);
      } catch (error) {
        thrown = error;
      }
      if (thrown) {
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toMatch(/EACCES/);
      }
      expect(adapter.securityViolation?.code, cmd).toBe('readonly-write');
    }

    expect(await vfs.readFile(`${ROOT_MAIN}/keep.txt`, 'utf8')).toBe('original');
    expect(await vfs.exists(`${ROOT_MAIN}/new.txt`)).toBe(false);
  });

  it('mounts /tmp in isolated memory with hard byte cap, resetTmp(), dispose(), and mktemp support', async () => {
    const adapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      tmpMaxBytes: 1024,
    });

    await adapter.writeFile('/tmp/a.bin', new Uint8Array(600));
    expect(await adapter.exists('/tmp/a.bin')).toBe(true);
    // /tmp 绝不落盘到 IndexedDB，也不计入工作区写入路径
    expect(await vfs.exists('/tmp/a.bin')).toBe(false);
    expect(adapter.getWrittenWorkspacePaths()).toEqual([]);

    // 超出 1024 字节硬上限报 ENOSPC
    await expect(adapter.writeFile('/tmp/b.bin', new Uint8Array(600))).rejects.toThrow(/ENOSPC/);

    // resetTmp() 清空 /tmp 并恢复配额，同时不影响持久化工作区
    await adapter.writeFile(`${ROOT_MAIN}/persist.txt`, 'stay');
    adapter.resetTmp();
    expect(await adapter.exists('/tmp/a.bin')).toBe(false);
    await adapter.writeFile('/tmp/c.bin', new Uint8Array(900));
    expect((await adapter.stat('/tmp/c.bin')).size).toBe(900);
    expect(await adapter.readFile(`${ROOT_MAIN}/persist.txt`)).toBe('stay');

    // dispose() 销毁后拒绝后续所有操作
    adapter.dispose();
    await expect(adapter.exists('/tmp/c.bin')).rejects.toThrow(/disposed/i);
    await expect(adapter.readFile(`${ROOT_MAIN}/persist.txt`)).rejects.toThrow(/disposed/i);
    expect(() => adapter.resetTmp()).toThrow(/disposed/i);
  });

  it('tracks written workspace paths and invokes reserved pre-write hook only before workspace mutations', async () => {
    const events: Array<{ event: ShellWorkspaceMutationEvent; existedBefore: boolean }> = [];
    const adapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: async (event) => {
        const existedBefore = await vfs.exists(event.path);
        events.push({ event, existedBefore });
      },
    });

    // /tmp 写入不触发工作区写前钩子，也不进入 writtenWorkspacePaths
    await adapter.writeFile('/tmp/scratch.txt', 'tmp-only');
    expect(events).toEqual([]);
    expect(adapter.getWrittenWorkspacePaths()).toEqual([]);

    await adapter.writeFile(`${ROOT_MAIN}/a.txt`, 'v1');
    await adapter.appendFile(`${ROOT_MAIN}/a.txt`, '+v2');
    await adapter.mv(`${ROOT_MAIN}/a.txt`, `${ROOT_MAIN}/b.txt`);
    await adapter.mkdir(`${ROOT_MAIN}/dir`);
    await adapter.rm(`${ROOT_MAIN}/dir`);

    expect(events).toEqual([
      { event: { kind: 'write', path: `${ROOT_MAIN}/a.txt` }, existedBefore: false },
      { event: { kind: 'append', path: `${ROOT_MAIN}/a.txt` }, existedBefore: true },
      { event: { kind: 'move', path: `${ROOT_MAIN}/b.txt`, sourcePath: `${ROOT_MAIN}/a.txt` }, existedBefore: false },
      { event: { kind: 'mkdir', path: `${ROOT_MAIN}/dir` }, existedBefore: false },
      { event: { kind: 'delete', path: `${ROOT_MAIN}/dir` }, existedBefore: true },
    ]);
    expect(adapter.getWrittenWorkspacePaths()).toEqual([`${ROOT_MAIN}/b.txt`]);

    // 写前钩子抛错时必须阻止底层 IndexedDB 落盘
    const blockingAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: () => {
        throw new Error('checkpoint budget exceeded');
      },
    });
    await expect(blockingAdapter.writeFile(`${ROOT_MAIN}/blocked.txt`, 'nope')).rejects.toThrow('checkpoint budget exceeded');
    expect(await vfs.exists(`${ROOT_MAIN}/blocked.txt`)).toBe(false);
  });

  it('integrates end-to-end with real createShellEngine for mktemp, ls, find, rg, grep, cat, cd, and pipelines', async () => {
    await vfs.writeFile(`${ROOT_MAIN}/logs/app.log`, 'INFO start\nERROR db timeout\nWARN slow\nERROR auth\n');
    await vfs.writeFile(`${ROOT_MAIN}/data.json`, JSON.stringify({ items: [{ name: 'beta' }, { name: 'alpha' }] }));

    // 1. readonly 模式下完整运行常用只读分析管线（含 cd / rg / find / grep / jq / /dev/null）
    const roAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
    const roBash = createShellEngine({ fs: roAdapter, cwd: ROOT_MAIN });

    const analysis = await roBash.exec([
      'ls -1',
      'find . -type f | sort',
      'rg -n "ERROR" logs/app.log',
      'grep -c ERROR logs/app.log',
      'cat logs/app.log | head -n 1',
      'cd logs && pwd -P && cat app.log | wc -l',
      'cat missing.txt 2>/dev/null || echo fallback-ok',
      'cat /dev/null',
    ].join('\n'));
    expect(analysis.exitCode).toBe(0);
    expect(analysis.stderr).toBe('');
    expect(analysis.stdout).toContain('./data.json');
    expect(analysis.stdout).toContain('./logs/app.log');
    expect(analysis.stdout).toContain('2:ERROR db timeout');
    expect(analysis.stdout).toContain(`${ROOT_MAIN}/logs`);
    expect(analysis.stdout).toContain('fallback-ok');
    expect(roAdapter.securityViolation).toBeNull();

    // 2. readwrite 模式下联合使用 mktemp (/tmp) + 管道 + 持久化输出到工作区
    const rwAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    const rwBash = createShellEngine({ fs: rwAdapter, cwd: ROOT_MAIN });

    const pipeline = await rwBash.exec([
      'tmpfile=$(mktemp)',
      'tmpdir=$(mktemp -d)',
      'grep ERROR logs/app.log > "$tmpfile"',
      'jq -r ".items[].name" data.json | sort > "$tmpdir/names.txt"',
      'cat "$tmpfile" "$tmpdir/names.txt" > summary.txt',
      'echo "TMP=$tmpfile"',
    ].join('\n'));

    expect(pipeline.exitCode).toBe(0);
    expect(pipeline.stderr).toBe('');
    expect(pipeline.stdout).toMatch(/^TMP=\/tmp\/tmp\./);
    expect(rwAdapter.securityViolation).toBeNull();

    // 产物实时落地到持久化 cebian-vfs，且 /tmp 临时文件未进入工作区写入清单
    const summary = await vfs.readFile(`${ROOT_MAIN}/summary.txt`, 'utf8');
    expect(summary).toBe('ERROR db timeout\nERROR auth\nalpha\nbeta\n');
    expect(rwAdapter.getWrittenWorkspacePaths()).toEqual([`${ROOT_MAIN}/summary.txt`]);

    // 3. readwrite 模式下通过真实 bash 命令执行 mkdir -p / cp -r / mv / touch / chmod / ln -s / rm -rf
    const fsOps = await rwBash.exec([
      'mkdir -p build/out',
      'cp summary.txt build/out/copy.txt',
      'mv build/out/copy.txt build/out/final.txt',
      'touch build/out/final.txt',
      'chmod 644 build/out/final.txt',
      'ln -s final.txt build/out/latest.txt',
      'cat build/out/latest.txt | wc -l',
      'cp -r build build-bak',
      'rm -rf build-bak',
    ].join('\n'));
    expect(fsOps.exitCode).toBe(0);
    expect(fsOps.stderr).toBe('');
    expect(fsOps.stdout.trim()).toBe('4');
    expect(rwAdapter.securityViolation).toBeNull();
    expect(await vfs.exists(`${ROOT_MAIN}/build-bak`)).toBe(false);
    expect(await vfs.readFile(`${ROOT_MAIN}/build/out/final.txt`, 'utf8')).toBe(summary);

    // 4. 在真实 bash 中尝试 cd .. && ls / cd / && ls / ls .. / 绕回 .. / cat /usr/bin/cat / cat ~/.cebian/memories 均触发越界拦截
    // （注：just-bash 的 `cd` 在内存中切到 `/` 或弹出 `..` 时不触发额外 IFileSystem 调用，但后续任何读/列/写访问都会被硬拦截）
    for (const [cmd, expectedCode] of [
      ['cd .. && ls', 'path-escape'],
      ['cd / && ls', 'path-escape'],
      ['ls ..', 'path-escape'],
      [`cat ../${SID_MAIN}/data.json`, 'path-escape'],
      ['cat ../../tmp/nope.txt', 'path-escape'],
      [`cat ~/.cebian/../../../workspaces/${SID_MAIN}/data.json`, 'path-escape'],
      ['cat /usr/bin/cat', 'path-escape'],
      ['cat /home/user/.cebian/memories/shell-adapter-guard-test.md', 'protected-path'],
    ] as const) {
      const guardAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
      const guardBash = createShellEngine({ fs: guardAdapter, cwd: ROOT_MAIN });
      const res = await guardBash.exec(cmd);
      expect(res.exitCode, cmd).not.toBe(0);
      expect(guardAdapter.securityViolation?.code, cmd).toBe(expectedCode);
    }

    // 即使某些内置命令（如 pwd -P）会吞掉 realpath 抛出的 EACCES 并返回 0，适配器仍会记录 path-escape 违例
    const pwdEscapeAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
    const pwdEscapeBash = createShellEngine({ fs: pwdEscapeAdapter, cwd: ROOT_MAIN });
    await pwdEscapeBash.exec('cd .. && pwd -P');
    expect(pwdEscapeAdapter.securityViolation?.code).toBe('path-escape');

    // 5. 子目录内 cd .. 回到工作区根 + rg + readwrite 写 /dev/null 均正常工作
    const subNavAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    const subNavBash = createShellEngine({ fs: subNavAdapter, cwd: ROOT_MAIN });
    const subNav = await subNavBash.exec([
      'cd logs',
      'rg ERROR app.log',
      'cd ..',
      'pwd -P',
      'tee /dev/null <<< "discard"',
    ].join('\n'));
    expect(subNav.exitCode).toBe(0);
    expect(subNav.stderr).toBe('');
    expect(subNav.stdout).toContain('ERROR db timeout');
    expect(subNav.stdout).toContain(ROOT_MAIN);
    expect(subNavAdapter.securityViolation).toBeNull();
    expect(subNavAdapter.getWrittenWorkspacePaths()).toEqual([]);
  });

  it('blocks symlink escapes via directory mv, symlink .. chains, pre-root .., and tightened benign probes', async () => {
    await vfs.writeFile(PROTECTED_MEMORY_FILE, 'PROTECTED MEMORY');
    await vfs.writeFile(`${ROOT_MAIN}/mine.txt`, 'mine');

    // 1. 深层目录内建相对符号链接后再 mv 到浅层目录不得逃逸或触发写前钩子
    const moveHookEvents: ShellWorkspaceMutationEvent[] = [];
    const mvAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        moveHookEvents.push(event);
      },
    });
    await mvAdapter.mkdir(`${ROOT_MAIN}/a/b/c`, { recursive: true });
    await mvAdapter.symlink('../../../home/user/.cebian/memories/shell-adapter-guard-test.md', `${ROOT_MAIN}/a/b/c/x`);
    const eventsBeforeMove = moveHookEvents.length;
    await expect(mvAdapter.mv(`${ROOT_MAIN}/a/b/c`, `${ROOT_MAIN}/xdir`)).rejects.toThrow(/EACCES/);
    expect(mvAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(moveHookEvents.length).toBe(eventsBeforeMove);
    expect(await vfs.exists(`${ROOT_MAIN}/xdir`)).toBe(false);
    expect((await vfs.lstat(`${ROOT_MAIN}/a/b/c/x`)).isSymbolicLink()).toBe(true);

    // 单符号链接 mv 逃逸同样在写前钩子之前拦截
    const singleMvEvents: ShellWorkspaceMutationEvent[] = [];
    const singleMvAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        singleMvEvents.push(event);
      },
    });
    await singleMvAdapter.mkdir(`${ROOT_MAIN}/sub`, { recursive: true });
    await singleMvAdapter.symlink('../mine.txt', `${ROOT_MAIN}/sub/rel-link`);
    const beforeSingleMv = singleMvEvents.length;
    await expect(singleMvAdapter.mv(`${ROOT_MAIN}/sub/rel-link`, `${ROOT_MAIN}/escaped-link`)).rejects.toThrow(/EACCES/);
    expect(singleMvAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(singleMvEvents.length).toBe(beforeSingleMv);

    // /tmp 目录 mv 同样校验子树内相对符号链接
    const tmpMvAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await tmpMvAdapter.mkdir('/tmp/a/b/c', { recursive: true });
    await tmpMvAdapter.symlink('../../../etc', '/tmp/a/b/c/x');
    await expect(tmpMvAdapter.mv('/tmp/a/b/c', '/tmp/xdir')).rejects.toThrow(/EACCES/);
    expect(tmpMvAdapter.securityViolation?.code).toBe('symlink-escape');

    // 2. 创建符号链接禁止空目标与普通段后接 `..`（防 symlink 链绕过词法校验）
    const symAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await symAdapter.mkdir(`${ROOT_MAIN}/a/b`, { recursive: true });
    await symAdapter.symlink('../..', `${ROOT_MAIN}/a/b/up2`);
    await expect(symAdapter.symlink('', `${ROOT_MAIN}/empty-link`)).rejects.toThrow(/ENOENT/);
    await expect(
      symAdapter.symlink('up2/../../home/user/.cebian/memories/shell-adapter-guard-test.md', `${ROOT_MAIN}/a/b/boom`),
    ).rejects.toThrow(/EACCES/);
    expect(symAdapter.securityViolation?.code).toBe('symlink-escape');

    const tmpSymAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await tmpSymAdapter.mkdir('/tmp/a/b', { recursive: true });
    await tmpSymAdapter.symlink('../..', '/tmp/a/b/up2');
    await expect(tmpSymAdapter.symlink('up2/../../outside', '/tmp/a/b/boom')).rejects.toThrow(/EACCES/);
    expect(tmpSymAdapter.securityViolation?.code).toBe('symlink-escape');

    // 3. 预埋在 IndexedDB 中的多跳符号链接按 POSIX 逐级解析：逃逸链报 symlink-escape，合法链读到正确目标
    await vfs.symlink('up2/../../home/user/.cebian/memories/shell-adapter-guard-test.md', `${ROOT_MAIN}/a/b/pre-boom`);
    const chainEscapeAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
    await expect(chainEscapeAdapter.readFile(`${ROOT_MAIN}/a/b/pre-boom`)).rejects.toThrow(/EACCES/);
    expect(chainEscapeAdapter.securityViolation?.code).toBe('symlink-escape');

    await vfs.mkdir(`${ROOT_MAIN}/posix/deep`, { recursive: true });
    await vfs.writeFile(`${ROOT_MAIN}/posix/target.txt`, 'FROM_SUB');
    await vfs.writeFile(`${ROOT_MAIN}/target.txt`, 'FROM_ROOT');
    await vfs.symlink('posix/deep', `${ROOT_MAIN}/linkdir`);
    await vfs.symlink('linkdir/../target.txt', `${ROOT_MAIN}/posix-chain`);
    await vfs.symlink('..', `${ROOT_MAIN}/posix/deep/up`);
    const posixAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
    expect(await posixAdapter.readFile(`${ROOT_MAIN}/posix-chain`)).toBe('FROM_SUB');
    expect(await posixAdapter.realpath(`${ROOT_MAIN}/posix/deep/up`)).toBe(`${ROOT_MAIN}/posix`);
    const upStat = await posixAdapter.stat(`${ROOT_MAIN}/posix/deep/up`);
    const posixStat = await posixAdapter.stat(`${ROOT_MAIN}/posix`);
    expect(upStat.ino).toBe(posixStat.ino);

    // 预埋断链含越界 `..` 时，mkdir -p 必须拦截而非穿透建目录
    await vfs.symlink('nonexistent/../../../home/user/.cebian/memories', `${ROOT_MAIN}/dangling-escape`);
    const mkdirEscapeAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await expect(
      mkdirEscapeAdapter.mkdir(`${ROOT_MAIN}/dangling-escape/pwn`, { recursive: true }),
    ).rejects.toThrow(/EACCES/);
    expect(mkdirEscapeAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(await vfs.exists(`${CEBIAN_HOME}/memories/pwn`)).toBe(false);

    // 4. 进入根之前的 `..` 穿越与收紧后的良性探测全部按越界拦截
    const tightenedCases: Array<[string, (a: ShellVfsAdapter) => Promise<unknown>]> = [
      ['pre-root .. from other session', (a) => a.readFile(`/workspaces/${SID_OTHER}/../${SID_MAIN}/mine.txt`)],
      ['pre-root .. from ~/.cebian', (a) => a.readFile(`~/.cebian/../../../workspaces/${SID_MAIN}/mine.txt`)],
      ['pre-root .. into /tmp', (a) => a.writeFile(`${ROOT_MAIN}/../../tmp/escaped.txt`, 'x')],
      ['stat /', (a) => a.stat('/')],
      ['exists /', (a) => a.exists('/')],
      ['lstat /workspaces', (a) => a.lstat('/workspaces')],
      ['exists /workspaces', (a) => a.exists('/workspaces')],
      ['realpath /workspaces', (a) => a.realpath('/workspaces')],
      ['readFile ../../.gitignore', (a) => a.readFile(`${ROOT_MAIN}/../../.gitignore`)],
      ['exists ../../usr/bin/cat', (a) => a.exists(`${ROOT_MAIN}/../../usr/bin/cat`)],
      ['readFile ../../dev/null', (a) => a.readFile(`${ROOT_MAIN}/../../dev/null`)],
      ['rm /dev/null', (a) => a.rm('/dev/null')],
    ];
    for (const [label, fn] of tightenedCases) {
      const a = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
      await expect(fn(a), label).rejects.toThrow(/EACCES/);
      expect(a.securityViolation?.code, label).toBe('path-escape');
    }

    // readonly 模式下写 /dev/null 同样记录 readonly-write 并抛 EACCES
    for (const fn of [
      (a: ShellVfsAdapter) => a.writeFile('/dev/null', 'x'),
      (a: ShellVfsAdapter) => a.appendFile('/dev/null', 'x'),
    ]) {
      const a = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readonly' });
      await expect(fn(a)).rejects.toThrow(/EACCES/);
      expect(a.securityViolation?.code).toBe('readonly-write');
    }
  });

  it('preserves symlinks in cp without infinite recursion and aligns cross-mount mv & /tmp createExclusive', async () => {
    const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });

    // cp -r 含自指向符号链接（loop -> .）与合法断链（dangling -> nonexistent）时不死循环且原样保留链接
    await adapter.mkdir(`${ROOT_MAIN}/src`, { recursive: true });
    await adapter.writeFile(`${ROOT_MAIN}/src/a.txt`, 'hello');
    await adapter.symlink('.', `${ROOT_MAIN}/src/loop`);
    await adapter.symlink('nonexistent', `${ROOT_MAIN}/src/dangling`);

    await adapter.cp(`${ROOT_MAIN}/src`, `${ROOT_MAIN}/dst`, { recursive: true });
    expect(await adapter.readFile(`${ROOT_MAIN}/dst/a.txt`)).toBe('hello');
    expect((await adapter.lstat(`${ROOT_MAIN}/dst/loop`)).isSymbolicLink).toBe(true);
    expect(await adapter.readlink(`${ROOT_MAIN}/dst/loop`)).toBe('.');
    expect((await adapter.lstat(`${ROOT_MAIN}/dst/dangling`)).isSymbolicLink).toBe(true);
    expect(await adapter.readlink(`${ROOT_MAIN}/dst/dangling`)).toBe('nonexistent');

    // cp 将深层相对符号链接复制到浅层逃逸位置时拦截
    await adapter.mkdir(`${ROOT_MAIN}/deep/x/y`, { recursive: true });
    await adapter.symlink('../../../home/user/.cebian/memories/shell-adapter-guard-test.md', `${ROOT_MAIN}/deep/x/y/s`);
    await expect(adapter.cp(`${ROOT_MAIN}/deep/x/y`, `${ROOT_MAIN}/shallow`, { recursive: true })).rejects.toThrow(/EACCES/);
    expect(adapter.securityViolation?.code).toBe('symlink-escape');

    // 跨挂载点 mv：目录覆盖非空目录报 ENOTEMPTY（不合并也不删源）
    const crossAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await crossAdapter.mkdir('/tmp/from-dir', { recursive: true });
    await crossAdapter.writeFile('/tmp/from-dir/f.txt', 'from-tmp');
    await crossAdapter.mkdir(`${ROOT_MAIN}/nonempty`, { recursive: true });
    await crossAdapter.writeFile(`${ROOT_MAIN}/nonempty/keep.txt`, 'stay');
    await expect(crossAdapter.mv('/tmp/from-dir', `${ROOT_MAIN}/nonempty`)).rejects.toThrow(/ENOTEMPTY/);
    expect(await crossAdapter.exists('/tmp/from-dir/f.txt')).toBe(true);

    // 跨挂载点 mv：文件覆盖目标符号链接时替换链接本身，不覆盖原目标文件内容
    await crossAdapter.writeFile(`${ROOT_MAIN}/target.txt`, 'untouched');
    await crossAdapter.symlink('target.txt', `${ROOT_MAIN}/sym-dest`);
    await crossAdapter.writeFile('/tmp/replacement.txt', 'replaced');
    await crossAdapter.mv('/tmp/replacement.txt', `${ROOT_MAIN}/sym-dest`);
    expect((await crossAdapter.lstat(`${ROOT_MAIN}/sym-dest`)).isFile).toBe(true);
    expect(await crossAdapter.readFile(`${ROOT_MAIN}/sym-dest`)).toBe('replaced');
    expect(await crossAdapter.readFile(`${ROOT_MAIN}/target.txt`)).toBe('untouched');

    // 跨挂载点 mv：指向 /tmp 绝对路径的符号链接禁止移入工作区
    await crossAdapter.writeFile('/tmp/origin.txt', 'tmp-only');
    await crossAdapter.symlink('/tmp/origin.txt', '/tmp/abs-link');
    await expect(crossAdapter.mv('/tmp/abs-link', `${ROOT_MAIN}/bad-link`)).rejects.toThrow(/EACCES/);
    expect(crossAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(await crossAdapter.exists('/tmp/abs-link')).toBe(true);

    // /tmp 经中间目录符号链接执行 createExclusive 落到真实目录
    await crossAdapter.mkdir('/tmp/realdir', { recursive: true });
    await crossAdapter.symlink('/tmp/realdir', '/tmp/dirlink');
    await crossAdapter.createExclusive('/tmp/dirlink/created.tmp', { mode: 0o600 });
    expect(await crossAdapter.exists('/tmp/realdir/created.tmp')).toBe(true);
  });

  it('validates physical destinations before mutating in cp, cp -r, and cross-mount mv (including ENOSPC)', async () => {
    await vfs.writeFile(`${ROOT_MAIN}/target.txt`, 'target-data');
    await vfs.writeFile(`${ROOT_MAIN}/precious.txt`, 'do-not-delete');

    // 1. cp 单个符号链接经由指向更浅目录的符号链接逃逸时，先校验物理目标父目录，绝不提前删除既有目标文件
    const cpSymEvents: ShellWorkspaceMutationEvent[] = [];
    const cpSymAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        cpSymEvents.push(event);
      },
    });
    await cpSymAdapter.mkdir(`${ROOT_MAIN}/a/b/c`, { recursive: true });
    await cpSymAdapter.symlink('../../target.txt', `${ROOT_MAIN}/a/b/c/rel-link`);
    await cpSymAdapter.symlink('../../..', `${ROOT_MAIN}/a/b/c/to-root`);

    const eventsBeforeCpSym = cpSymEvents.length;
    await expect(
      cpSymAdapter.cp(`${ROOT_MAIN}/a/b/c/rel-link`, `${ROOT_MAIN}/a/b/c/to-root/precious.txt`),
    ).rejects.toThrow(/EACCES/);
    expect(cpSymAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(cpSymEvents.length).toBe(eventsBeforeCpSym);
    expect(await vfs.readFile(`${ROOT_MAIN}/precious.txt`, 'utf8')).toBe('do-not-delete');

    // 2. cp 符号链接经由目录符号链接自复制（dotlink -> .）按物理路径识别为 no-op，不触发删除或写前钩子
    const selfCpEvents: ShellWorkspaceMutationEvent[] = [];
    const selfCpAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        selfCpEvents.push(event);
      },
    });
    await selfCpAdapter.symlink('target.txt', `${ROOT_MAIN}/sym1`);
    await selfCpAdapter.symlink('.', `${ROOT_MAIN}/dotlink`);
    const eventsBeforeSelfCp = selfCpEvents.length;
    await selfCpAdapter.cp(`${ROOT_MAIN}/sym1`, `${ROOT_MAIN}/dotlink/sym1`);
    expect(selfCpEvents.length).toBe(eventsBeforeSelfCp);
    expect(await selfCpAdapter.readlink(`${ROOT_MAIN}/sym1`)).toBe('target.txt');

    // 3. cp -r 子树含逃逸符号链接时在 mkdir / 复制普通文件 / 写前钩子之前预检失败，不留任何部分写入
    const cpTreeEvents: ShellWorkspaceMutationEvent[] = [];
    const cpTreeAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        cpTreeEvents.push(event);
      },
    });
    await cpTreeAdapter.mkdir(`${ROOT_MAIN}/a/b/c/src-dir`, { recursive: true });
    await cpTreeAdapter.writeFile(`${ROOT_MAIN}/a/b/c/src-dir/aaa-good.txt`, 'should-not-appear');
    await cpTreeAdapter.symlink('../../../target.txt', `${ROOT_MAIN}/a/b/c/src-dir/zzz-rel`);
    const eventsBeforeCpTree = cpTreeEvents.length;
    await expect(
      cpTreeAdapter.cp(`${ROOT_MAIN}/a/b/c/src-dir`, `${ROOT_MAIN}/a/b/c/to-root/copied`, { recursive: true }),
    ).rejects.toThrow(/EACCES/);
    expect(cpTreeAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(cpTreeEvents.length).toBe(eventsBeforeCpTree);
    expect(await vfs.exists(`${ROOT_MAIN}/copied`)).toBe(false);
    expect(await vfs.exists(`${ROOT_MAIN}/copied/aaa-good.txt`)).toBe(false);

    // cp -r 复制到已存在的浅层目录（经由符号链接指向）同样在预检阶段拦截，无部分写入
    const cpExistingEvents: ShellWorkspaceMutationEvent[] = [];
    const cpExistingAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        cpExistingEvents.push(event);
      },
    });
    await cpExistingAdapter.mkdir(`${ROOT_MAIN}/shallow`, { recursive: true });
    await cpExistingAdapter.symlink('../../../shallow', `${ROOT_MAIN}/a/b/c/to-shallow`);
    const eventsBeforeCpExisting = cpExistingEvents.length;
    await expect(
      cpExistingAdapter.cp(`${ROOT_MAIN}/a/b/c/src-dir`, `${ROOT_MAIN}/a/b/c/to-shallow`, { recursive: true }),
    ).rejects.toThrow(/EACCES/);
    expect(cpExistingAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(cpExistingEvents.length).toBe(eventsBeforeCpExisting);
    expect(await vfs.exists(`${ROOT_MAIN}/shallow/aaa-good.txt`)).toBe(false);

    // 4. 跨挂载点 mv：经由 /tmp 目录符号链接映射到浅层路径时，按物理路径校验并在删除既有目标符号链接前拦截
    const crossEscapeAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await crossEscapeAdapter.mkdir('/tmp/deep', { recursive: true });
    await crossEscapeAdapter.symlink('..', '/tmp/deep/to-tmp-root');
    await crossEscapeAdapter.writeFile('/tmp/keep.txt', 'keep-tmp');
    await crossEscapeAdapter.symlink('keep.txt', '/tmp/existing-sym');
    await expect(
      crossEscapeAdapter.mv(`${ROOT_MAIN}/a/b/c/rel-link`, '/tmp/deep/to-tmp-root/existing-sym'),
    ).rejects.toThrow(/EACCES/);
    expect(crossEscapeAdapter.securityViolation?.code).toBe('symlink-escape');
    expect((await crossEscapeAdapter.lstat('/tmp/existing-sym')).isSymbolicLink).toBe(true);
    expect(await crossEscapeAdapter.readlink('/tmp/existing-sym')).toBe('keep.txt');
    expect((await vfs.lstat(`${ROOT_MAIN}/a/b/c/rel-link`)).isSymbolicLink()).toBe(true);

    // 跨挂载点目录 mv 经由目录符号链接落到浅层时，子树预检拦截且不在 /tmp 留部分文件
    const crossDirAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await crossDirAdapter.mkdir('/tmp/deep', { recursive: true });
    await crossDirAdapter.symlink('..', '/tmp/deep/to-tmp-root');
    await expect(
      crossDirAdapter.mv(`${ROOT_MAIN}/a/b/c/src-dir`, '/tmp/deep/to-tmp-root/moved'),
    ).rejects.toThrow(/EACCES/);
    expect(crossDirAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(await crossDirAdapter.exists('/tmp/moved')).toBe(false);
    expect(await vfs.exists(`${ROOT_MAIN}/a/b/c/src-dir/aaa-good.txt`)).toBe(true);

    // 5. 跨挂载点 mv 触发 /tmp ENOSPC 时绝不提前删除目标既有符号链接，且空间足够时原子替换链接本身
    const capAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      tmpMaxBytes: 1024,
    });
    await capAdapter.writeFile('/tmp/keep.txt', 'untouched');
    await capAdapter.symlink('keep.txt', '/tmp/existing-sym');
    await capAdapter.writeFile(`${ROOT_MAIN}/big.bin`, new Uint8Array(2000));
    await expect(capAdapter.mv(`${ROOT_MAIN}/big.bin`, '/tmp/existing-sym')).rejects.toThrow(/ENOSPC/);
    expect((await capAdapter.lstat('/tmp/existing-sym')).isSymbolicLink).toBe(true);
    expect(await capAdapter.readlink('/tmp/existing-sym')).toBe('keep.txt');
    expect(await vfs.exists(`${ROOT_MAIN}/big.bin`)).toBe(true);

    // 超配额目录跨挂载点 mv 同样先报 ENOSPC 且不在 /tmp 产生部分目录
    await capAdapter.mkdir(`${ROOT_MAIN}/big-dir`, { recursive: true });
    await capAdapter.writeFile(`${ROOT_MAIN}/big-dir/part1.bin`, new Uint8Array(600));
    await capAdapter.writeFile(`${ROOT_MAIN}/big-dir/part2.bin`, new Uint8Array(600));
    await expect(capAdapter.mv(`${ROOT_MAIN}/big-dir`, '/tmp/big-moved')).rejects.toThrow(/ENOSPC/);
    expect(await capAdapter.exists('/tmp/big-moved')).toBe(false);
    expect(await vfs.exists(`${ROOT_MAIN}/big-dir/part1.bin`)).toBe(true);

    // 小文件跨挂载点 mv 覆盖 /tmp 既有符号链接：替换链接本身且不写穿目标文件
    await capAdapter.writeFile(`${ROOT_MAIN}/small.txt`, 'replaced-tmp');
    await capAdapter.mv(`${ROOT_MAIN}/small.txt`, '/tmp/existing-sym');
    expect((await capAdapter.lstat('/tmp/existing-sym')).isFile).toBe(true);
    expect(await capAdapter.readFile('/tmp/existing-sym')).toBe('replaced-tmp');
    expect(await capAdapter.readFile('/tmp/keep.txt')).toBe('untouched');
    expect(await vfs.exists(`${ROOT_MAIN}/small.txt`)).toBe(false);
  });

  it('resolves /tmp symlink chains without ghost keys, allows shallow-to-deep symlink(), migrates dir metadata on mv, and handles mkdir -p on symlinks', async () => {
    const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });

    // 1. /tmp 写穿目录符号链接与多跳符号链接链：落到真实物理路径，无幽灵键且 readlink 不报 ENOENT
    await adapter.mkdir('/tmp/realdir', { recursive: true });
    await adapter.symlink('realdir', '/tmp/dirlink');
    await adapter.symlink('dirlink/created.txt', '/tmp/single-hop');
    await adapter.writeFile('/tmp/single-hop', 'via-dirlink');
    expect(await adapter.readFile('/tmp/realdir/created.txt')).toBe('via-dirlink');
    expect(await adapter.readFile('/tmp/single-hop')).toBe('via-dirlink');
    expect(adapter.getAllPaths()).toContain('/tmp/realdir/created.txt');
    expect(adapter.getAllPaths()).not.toContain('/tmp/dirlink/created.txt');

    await adapter.mkdir('/tmp/real1', { recursive: true });
    await adapter.mkdir('/tmp/real2', { recursive: true });
    await adapter.symlink('real1', '/tmp/dlink1');
    await adapter.symlink('real2', '/tmp/dlink2');
    await adapter.symlink('../dlink2/final.txt', '/tmp/real1/hop2');
    await adapter.symlink('dlink1/hop2', '/tmp/hop1');
    await adapter.writeFile('/tmp/hop1', 'multi-hop');
    await adapter.appendFile('/tmp/hop1', '+appended');
    expect(await adapter.readFile('/tmp/real2/final.txt')).toBe('multi-hop+appended');
    expect(await adapter.readFile('/tmp/hop1')).toBe('multi-hop+appended');
    expect(adapter.getAllPaths()).toContain('/tmp/real2/final.txt');
    expect(adapter.getAllPaths()).not.toContain('/tmp/dlink1/hop2');
    expect(adapter.getAllPaths()).not.toContain('/tmp/dlink2/final.txt');

    // 指向 /tmp 根本身的符号链接写文件报 EISDIR（不误报越界）
    await adapter.symlink('.', '/tmp/to-tmp-root');
    await expect(adapter.writeFile('/tmp/to-tmp-root', 'nope')).rejects.toThrow(/EISDIR/);
    expect(adapter.securityViolation).toBeNull();

    // 2. 经由浅→深目录符号链接创建相对符号链接（workspace 与 /tmp 均放行合法相对目标，仍拦截真逃逸）
    await adapter.mkdir(`${ROOT_MAIN}/a/b/c`, { recursive: true });
    await adapter.writeFile(`${ROOT_MAIN}/a/target.txt`, 'workspace-target');
    await adapter.symlink('a/b/c', `${ROOT_MAIN}/deep-link`);
    await adapter.symlink('../../target.txt', `${ROOT_MAIN}/deep-link/my-link`);
    expect(await adapter.readFile(`${ROOT_MAIN}/deep-link/my-link`)).toBe('workspace-target');
    expect(await adapter.realpath(`${ROOT_MAIN}/deep-link/my-link`)).toBe(`${ROOT_MAIN}/a/target.txt`);

    await adapter.mkdir('/tmp/a/b/c', { recursive: true });
    await adapter.writeFile('/tmp/a/target.txt', 'tmp-target');
    await adapter.symlink('a/b/c', '/tmp/deep-link');
    await adapter.symlink('../../target.txt', '/tmp/deep-link/my-link');
    expect(await adapter.readFile('/tmp/deep-link/my-link')).toBe('tmp-target');
    expect(await adapter.realpath('/tmp/deep-link/my-link')).toBe('/tmp/a/target.txt');

    // 反向深→浅目录符号链接创建越界相对符号链接依然被物理父目录校验拦截
    const symGuardAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await symGuardAdapter.symlink('../../..', `${ROOT_MAIN}/a/b/c/to-root`);
    await expect(
      symGuardAdapter.symlink('../escape.txt', `${ROOT_MAIN}/a/b/c/to-root/evil-link`),
    ).rejects.toThrow(/EACCES/);
    expect(symGuardAdapter.securityViolation?.code).toBe('symlink-escape');

    const tmpSymGuardAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await tmpSymGuardAdapter.mkdir('/tmp/a/b/c', { recursive: true });
    await tmpSymGuardAdapter.symlink('../../..', '/tmp/a/b/c/to-root');
    await expect(
      tmpSymGuardAdapter.symlink('../escape.txt', '/tmp/a/b/c/to-root/evil-link'),
    ).rejects.toThrow(/EACCES/);
    expect(tmpSymGuardAdapter.securityViolation?.code).toBe('symlink-escape');

    // 3. mv 迁移并清理目录 dirModes / dirMtimes 元数据
    const tSrc = new Date('2026-07-01T00:00:00.000Z');
    const tNested = new Date('2026-07-02T00:00:00.000Z');
    const tStale = new Date('2026-01-01T00:00:00.000Z');
    await adapter.mkdir(`${ROOT_MAIN}/meta-src/nested`, { recursive: true });
    await adapter.chmod(`${ROOT_MAIN}/meta-src`, 0o750);
    await adapter.utimes(`${ROOT_MAIN}/meta-src`, tSrc, tSrc);
    await adapter.chmod(`${ROOT_MAIN}/meta-src/nested`, 0o711);
    await adapter.utimes(`${ROOT_MAIN}/meta-src/nested`, tNested, tNested);

    await adapter.mkdir(`${ROOT_MAIN}/meta-dest`, { recursive: true });
    await adapter.chmod(`${ROOT_MAIN}/meta-dest`, 0o700);
    await adapter.utimes(`${ROOT_MAIN}/meta-dest`, tStale, tStale);

    // 先用无自定义元数据的目录覆盖带旧元数据的空目录：旧 dirModes/dirMtimes 必须被清除
    await adapter.mkdir(`${ROOT_MAIN}/plain-src`, { recursive: true });
    await adapter.mv(`${ROOT_MAIN}/plain-src`, `${ROOT_MAIN}/meta-dest`);
    const clearedStat = await adapter.stat(`${ROOT_MAIN}/meta-dest`);
    expect(clearedStat.mode & 0o777).not.toBe(0o700);
    expect(clearedStat.mtime.getTime()).not.toBe(tStale.getTime());

    // 再将带自定义元数据的目录树移动到新路径：根目录与子目录的 mode/mtime 一起迁移，旧路径不再残留
    await adapter.mv(`${ROOT_MAIN}/meta-src`, `${ROOT_MAIN}/meta-moved`);
    const movedRootStat = await adapter.stat(`${ROOT_MAIN}/meta-moved`);
    const movedNestedStat = await adapter.stat(`${ROOT_MAIN}/meta-moved/nested`);
    expect(movedRootStat.mode & 0o777).toBe(0o750);
    expect(movedRootStat.mtime.getTime()).toBe(tSrc.getTime());
    expect(movedNestedStat.mode & 0o777).toBe(0o711);
    expect(movedNestedStat.mtime.getTime()).toBe(tNested.getTime());

    await adapter.mkdir(`${ROOT_MAIN}/meta-src`, { recursive: true });
    const recreatedStat = await adapter.stat(`${ROOT_MAIN}/meta-src`);
    expect(recreatedStat.mode & 0o777).not.toBe(0o750);
    expect(recreatedStat.mtime.getTime()).not.toBe(tSrc.getTime());

    // 4. mkdir -p 遇到合法目录符号链接正常返回，非递归/文件符号链接/断链报 EEXIST，逃逸符号链接仍报 EACCES
    await adapter.mkdir(`${ROOT_MAIN}/real-target-dir`, { recursive: true });
    await adapter.symlink('real-target-dir', `${ROOT_MAIN}/dir-sym`);
    await adapter.writeFile(`${ROOT_MAIN}/plain-file.txt`, 'file');
    await adapter.symlink('plain-file.txt', `${ROOT_MAIN}/file-sym`);
    await adapter.symlink('no-such-entry', `${ROOT_MAIN}/dangling-sym`);

    await expect(adapter.mkdir(`${ROOT_MAIN}/dir-sym`, { recursive: true })).resolves.toBeUndefined();
    await expect(adapter.mkdir(`${ROOT_MAIN}/dir-sym`, { recursive: false })).rejects.toThrow(/EEXIST/);
    await expect(adapter.mkdir(`${ROOT_MAIN}/file-sym`, { recursive: true })).rejects.toThrow(/EEXIST/);
    await expect(adapter.mkdir(`${ROOT_MAIN}/dangling-sym`, { recursive: true })).rejects.toThrow(/EEXIST/);
    expect(adapter.securityViolation).toBeNull();

    // 预埋指向受保护目录的逃逸符号链接，mkdir -p 必须继续报 symlink-escape
    await vfs.writeFile(PROTECTED_MEMORY_FILE, 'KEEP');
    await vfs.symlink(`${CEBIAN_HOME}/memories`, `${ROOT_MAIN}/escape-dir-sym`);
    const escapeMkdirAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await expect(
      escapeMkdirAdapter.mkdir(`${ROOT_MAIN}/escape-dir-sym`, { recursive: true }),
    ).rejects.toThrow(/EACCES/);
    expect(escapeMkdirAdapter.securityViolation?.code).toBe('symlink-escape');
  });

  it('evaluates cp -r self-copy and 2-level nested existing-dest symlinks on physical paths', async () => {
    // 1. cp -r 目标词法位于源目录内、但中间目录符号链接指向源目录之外时，按物理目标判定（合法放行、真逃逸报 EACCES 而非误报 EINVAL）
    const cpOutAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await cpOutAdapter.mkdir(`${ROOT_MAIN}/a/b/c`, { recursive: true });
    await cpOutAdapter.writeFile(`${ROOT_MAIN}/a/b/c/data.txt`, 'ok');
    await cpOutAdapter.symlink('../..', `${ROOT_MAIN}/a/b/c/to-a`);
    await cpOutAdapter.cp(`${ROOT_MAIN}/a/b/c`, `${ROOT_MAIN}/a/b/c/to-a/copied`, { recursive: true });
    expect(await cpOutAdapter.readFile(`${ROOT_MAIN}/a/copied/data.txt`)).toBe('ok');
    expect(await cpOutAdapter.readlink(`${ROOT_MAIN}/a/copied/to-a`)).toBe('../..');

    // 当源目录含指向工作区根的符号链接并经由它复制到根下时，应报 symlink-escape 且零落盘
    const cpOutEscapeAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await cpOutEscapeAdapter.mkdir(`${ROOT_MAIN}/x/y/z`, { recursive: true });
    await cpOutEscapeAdapter.writeFile(`${ROOT_MAIN}/x/y/z/good.txt`, 'nope');
    await cpOutEscapeAdapter.symlink('../../..', `${ROOT_MAIN}/x/y/z/to-root`);
    await expect(
      cpOutEscapeAdapter.cp(`${ROOT_MAIN}/x/y/z`, `${ROOT_MAIN}/x/y/z/to-root/copied-escape`, { recursive: true }),
    ).rejects.toThrow(/EACCES/);
    expect(cpOutEscapeAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(await vfs.exists(`${ROOT_MAIN}/copied-escape`)).toBe(false);

    // 2. cp -r 目标目录内存在 2 层嵌套浅层目录符号链接（existingDest/sub -> ../../..）时，预检拦截且无任何部分写入
    const nestedEvents: ShellWorkspaceMutationEvent[] = [];
    const nestedAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        nestedEvents.push(event);
      },
    });
    await nestedAdapter.writeFile(`${ROOT_MAIN}/anchor.txt`, 'anchor');
    await nestedAdapter.mkdir(`${ROOT_MAIN}/d1/d2/src/sub`, { recursive: true });
    await nestedAdapter.writeFile(`${ROOT_MAIN}/d1/d2/src/aaa.txt`, 'must-not-copy');
    await nestedAdapter.symlink('../../../anchor.txt', `${ROOT_MAIN}/d1/d2/src/sub/rel`);
    await nestedAdapter.mkdir(`${ROOT_MAIN}/d1/d2/dst`, { recursive: true });
    await nestedAdapter.symlink('../../..', `${ROOT_MAIN}/d1/d2/dst/sub`);
    const beforeNested = nestedEvents.length;
    await expect(
      nestedAdapter.cp(`${ROOT_MAIN}/d1/d2/src`, `${ROOT_MAIN}/d1/d2/dst`, { recursive: true }),
    ).rejects.toThrow(/EACCES/);
    expect(nestedAdapter.securityViolation?.code).toBe('symlink-escape');
    expect(nestedEvents.length).toBe(beforeNested);
    expect(await vfs.exists(`${ROOT_MAIN}/d1/d2/dst/aaa.txt`)).toBe(false);
  });

  it('enforces POSIX /tmp mkdir -p symlink semantics and /tmp mv preconditions', async () => {
    // 1. /tmp mkdir -p 对齐 POSIX 与工作区语义：目录符号链接放行，文件符号链接/断链报 EEXIST，自环报 ELOOP
    const tmpMkdirAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await tmpMkdirAdapter.mkdir('/tmp/real-dir', { recursive: true });
    await tmpMkdirAdapter.symlink('real-dir', '/tmp/dir-sym');
    await tmpMkdirAdapter.writeFile('/tmp/real-file.txt', 'file');
    await tmpMkdirAdapter.symlink('real-file.txt', '/tmp/file-sym');
    await tmpMkdirAdapter.symlink('no-such-target', '/tmp/dangling-sym');
    await tmpMkdirAdapter.symlink('loop-b', '/tmp/loop-a');
    await tmpMkdirAdapter.symlink('loop-a', '/tmp/loop-b');

    await expect(tmpMkdirAdapter.mkdir('/tmp/dir-sym', { recursive: true })).resolves.toBeUndefined();
    await expect(tmpMkdirAdapter.mkdir('/tmp/dir-sym', { recursive: false })).rejects.toThrow(/EEXIST/);
    await expect(tmpMkdirAdapter.mkdir('/tmp/file-sym', { recursive: true })).rejects.toThrow(/EEXIST/);
    await expect(tmpMkdirAdapter.mkdir('/tmp/dangling-sym', { recursive: true })).rejects.toThrow(/EEXIST/);
    await expect(tmpMkdirAdapter.mkdir('/tmp/loop-a', { recursive: true })).rejects.toThrow(/ELOOP/);
    expect(tmpMkdirAdapter.securityViolation).toBeNull();

    // 2. /tmp 同挂载点 mv 执行 POSIX 类型与非空前置校验，避免 InMemoryFs 静默破坏目录或在符号链接下产生幽灵键
    const tmpMvAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    await tmpMvAdapter.mkdir('/tmp/dir-dest', { recursive: true });
    await tmpMvAdapter.writeFile('/tmp/dir-dest/keep.txt', 'keep');
    await tmpMvAdapter.writeFile('/tmp/plain.txt', 'plain');
    await tmpMvAdapter.symlink('plain.txt', '/tmp/sym-src');
    await tmpMvAdapter.mkdir('/tmp/dir-src', { recursive: true });
    await tmpMvAdapter.writeFile('/tmp/dir-src/a.txt', 'a');

    await expect(tmpMvAdapter.mv('/tmp/plain.txt', '/tmp/dir-dest')).rejects.toThrow(/EISDIR/);
    expect((await tmpMvAdapter.lstat('/tmp/dir-dest')).isDirectory).toBe(true);
    expect(await tmpMvAdapter.readFile('/tmp/plain.txt')).toBe('plain');

    await expect(tmpMvAdapter.mv('/tmp/sym-src', '/tmp/dir-dest')).rejects.toThrow(/EISDIR/);
    expect((await tmpMvAdapter.lstat('/tmp/dir-dest')).isDirectory).toBe(true);
    expect((await tmpMvAdapter.lstat('/tmp/sym-src')).isSymbolicLink).toBe(true);

    await expect(tmpMvAdapter.mv('/tmp/dir-src', '/tmp/plain.txt')).rejects.toThrow(/ENOTDIR/);
    await expect(tmpMvAdapter.mv('/tmp/dir-src', '/tmp/sym-src')).rejects.toThrow(/ENOTDIR/);
    expect(tmpMvAdapter.getAllPaths()).not.toContain('/tmp/sym-src/a.txt');

    await expect(tmpMvAdapter.mv('/tmp/dir-src', '/tmp/dir-dest')).rejects.toThrow(/ENOTEMPTY/);
    expect(await tmpMvAdapter.exists('/tmp/dir-src/a.txt')).toBe(true);
    expect(await tmpMvAdapter.exists('/tmp/dir-dest/a.txt')).toBe(false);

    // 覆盖空目录仍应成功
    await tmpMvAdapter.mkdir('/tmp/empty-dest', { recursive: true });
    await tmpMvAdapter.mv('/tmp/dir-src', '/tmp/empty-dest');
    expect(await tmpMvAdapter.readFile('/tmp/empty-dest/a.txt')).toBe('a');
    expect(await tmpMvAdapter.exists('/tmp/dir-src')).toBe(false);
  });

  it('clears stale dir metadata on cross-mount /tmp -> workspace mv and keeps workspace replacement atomic on hook failure', async () => {
    // 1. 跨挂载点 /tmp -> workspace 覆盖既有空目录时清理旧 dirModes/dirMtimes
    const crossMetaAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode: 'readwrite' });
    const staleTime = new Date('2025-01-01T00:00:00.000Z');
    await crossMetaAdapter.mkdir(`${ROOT_MAIN}/cross-empty`, { recursive: true });
    await crossMetaAdapter.chmod(`${ROOT_MAIN}/cross-empty`, 0o700);
    await crossMetaAdapter.utimes(`${ROOT_MAIN}/cross-empty`, staleTime, staleTime);
    await crossMetaAdapter.mkdir('/tmp/cross-src', { recursive: true });
    await crossMetaAdapter.writeFile('/tmp/cross-src/f.txt', 'from-tmp');
    await crossMetaAdapter.mv('/tmp/cross-src', `${ROOT_MAIN}/cross-empty`);
    const crossStat = await crossMetaAdapter.stat(`${ROOT_MAIN}/cross-empty`);
    expect(crossStat.mode & 0o777).not.toBe(0o700);
    expect(crossStat.mtime.getTime()).not.toBe(staleTime.getTime());
    expect(await crossMetaAdapter.readFile(`${ROOT_MAIN}/cross-empty/f.txt`)).toBe('from-tmp');

    // 2. cp 符号链接覆盖与跨挂载点 /tmp -> workspace mv 覆盖既有工作区条目时，写前钩子拒绝写/建链前绝不提前删除原条目
    let rejectWriteOrSymlink = false;
    const hookEvents: ShellWorkspaceMutationEvent[] = [];
    const atomicHookAdapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: 'readwrite',
      onBeforeWorkspaceWrite: (event) => {
        hookEvents.push(event);
        if (rejectWriteOrSymlink && (event.kind === 'write' || event.kind === 'symlink')) {
          throw new Error('cow-budget-exceeded');
        }
      },
    });
    await atomicHookAdapter.writeFile(`${ROOT_MAIN}/orig.txt`, 'orig-content');
    await atomicHookAdapter.symlink('orig.txt', `${ROOT_MAIN}/dest-sym`);
    await atomicHookAdapter.symlink('orig.txt', `${ROOT_MAIN}/src-sym`);
    await atomicHookAdapter.writeFile('/tmp/incoming.txt', 'new-content');
    await atomicHookAdapter.symlink('orig.txt', '/tmp/incoming-sym');

    rejectWriteOrSymlink = true;
    await expect(atomicHookAdapter.mv('/tmp/incoming.txt', `${ROOT_MAIN}/dest-sym`)).rejects.toThrow('cow-budget-exceeded');
    expect((await vfs.lstat(`${ROOT_MAIN}/dest-sym`)).isSymbolicLink()).toBe(true);
    expect(await atomicHookAdapter.exists('/tmp/incoming.txt')).toBe(true);

    await expect(atomicHookAdapter.cp(`${ROOT_MAIN}/src-sym`, `${ROOT_MAIN}/dest-sym`)).rejects.toThrow('cow-budget-exceeded');
    expect((await vfs.lstat(`${ROOT_MAIN}/dest-sym`)).isSymbolicLink()).toBe(true);

    await expect(atomicHookAdapter.mv('/tmp/incoming-sym', `${ROOT_MAIN}/dest-sym`)).rejects.toThrow('cow-budget-exceeded');
    expect((await vfs.lstat(`${ROOT_MAIN}/dest-sym`)).isSymbolicLink()).toBe(true);
    expect((await atomicHookAdapter.lstat('/tmp/incoming-sym')).isSymbolicLink).toBe(true);

    // 钩子放行时，单次覆盖只触发一次语义写前事件（不再先删后写产生两次事件）
    rejectWriteOrSymlink = false;
    hookEvents.length = 0;
    await atomicHookAdapter.cp(`${ROOT_MAIN}/src-sym`, `${ROOT_MAIN}/dest-sym`);
    expect(hookEvents).toEqual([{ kind: 'symlink', path: `${ROOT_MAIN}/dest-sym` }]);

    hookEvents.length = 0;
    await atomicHookAdapter.mv('/tmp/incoming-sym', `${ROOT_MAIN}/dest-sym`);
    expect(hookEvents).toEqual([{ kind: 'symlink', path: `${ROOT_MAIN}/dest-sym` }]);

    hookEvents.length = 0;
    await atomicHookAdapter.mv('/tmp/incoming.txt', `${ROOT_MAIN}/dest-sym`);
    expect(hookEvents).toEqual([{ kind: 'write', path: `${ROOT_MAIN}/dest-sym` }]);
    expect((await vfs.lstat(`${ROOT_MAIN}/dest-sym`)).isFile()).toBe(true);
    expect(await vfs.readFile(`${ROOT_MAIN}/dest-sym`, 'utf8')).toBe('new-content');
    expect(await vfs.readFile(`${ROOT_MAIN}/orig.txt`, 'utf8')).toBe('orig-content');
  });

  it('allows at most one benign writeFile(/dev/fd/<10..63>) probe with EROFS while blocking /dev/fd/0, repeated writes, and /dev/fd/.. escapes', async () => {
    await vfs.writeFile(`${ROOT_MAIN}/ps-a.txt`, 'zebra\napple\nmango\n');
    await vfs.writeFile(`${ROOT_MAIN}/ps-b.txt`, 'mango\nzebra\napple\n');

    for (const mode of ['readonly', 'readwrite'] as const) {
      const adapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode });
      try {
        // 良性探测：精确规范路径 /dev/fd/<10..63> 的首次 writeFile 返回 EROFS 且不触发 securityViolation
        await expect(adapter.writeFile('/dev/fd/63', 'probe')).rejects.toMatchObject({ code: 'EROFS' });
        expect(adapter.securityViolation).toBeNull();
        expect(adapter.getWrittenWorkspacePaths()).toEqual([]);

        // 同一适配器实例后续再次直接写 /dev/fd/63 必须按 path-escape 拦截并记录 securityViolation
        await expect(adapter.writeFile('/dev/fd/63', 'repeat-probe')).rejects.toMatchObject({ code: 'EACCES' });
        expect(adapter.securityViolation?.code).toBe('path-escape');

        // 同一适配器实例在探测后写入其他 /dev/fd/<10..63> 描述符同样按 path-escape 拦截
        const secondFdProbe = new ShellVfsAdapter({ sessionId: SID_MAIN, mode });
        try {
          await expect(secondFdProbe.writeFile('/dev/fd/63', 'first')).rejects.toMatchObject({ code: 'EROFS' });
          expect(secondFdProbe.securityViolation).toBeNull();
          await expect(secondFdProbe.writeFile('/dev/fd/62', 'second')).rejects.toMatchObject({ code: 'EACCES' });
          expect(secondFdProbe.securityViolation?.code).toBe('path-escape');
        } finally {
          secondFdProbe.dispose();
        }

        // 下边界描述符 /dev/fd/10 同样至多放行一次 EROFS 探测，后续直接写入按 path-escape 拦截
        const lowerBoundProbe = new ShellVfsAdapter({ sessionId: SID_MAIN, mode });
        try {
          await expect(lowerBoundProbe.writeFile('/dev/fd/10', 'first-10')).rejects.toMatchObject({ code: 'EROFS' });
          expect(lowerBoundProbe.securityViolation).toBeNull();
          await expect(lowerBoundProbe.writeFile('/dev/fd/10', 'second-10')).rejects.toMatchObject({ code: 'EACCES' });
          expect(lowerBoundProbe.securityViolation?.code).toBe('path-escape');
        } finally {
          lowerBoundProbe.dispose();
        }

        // 真实 just-bash 进程替换（含子 shell 与串联）在 readonly 与 readwrite 模式下均可正常执行
        const psAdapter = new ShellVfsAdapter({ sessionId: SID_MAIN, mode });
        try {
          const psBash = createShellEngine({ fs: psAdapter, cwd: ROOT_MAIN });
          const psRes = await psBash.exec(
            '(diff <(sort ps-a.txt) <(sort ps-b.txt)) && diff <(sort ps-b.txt) <(sort ps-a.txt)',
          );
          expect(psRes.exitCode, mode).toBe(0);
          expect(psRes.stdout, mode).toBe('');
          expect(psRes.stderr, mode).toBe('');
          expect(psAdapter.securityViolation, mode).toBeNull();
        } finally {
          psAdapter.dispose();
        }

        // resolvePath 必须保留指向 /dev/fd/<10..63> 或 /dev/fd/.. 的穿越原样，避免被规范化绕过
        expect(adapter.resolvePath('/', '/dev/fd/63/../63')).toBe('/dev/fd/63/../63');
        expect(adapter.resolvePath('/', '/dev/fd/../../tmp/pwn')).toBe('/dev/fd/../../tmp/pwn');

        // 非进程替换描述符（如 /dev/fd/0、/dev/fd/9、/dev/fd/64、/dev/fd/010）及 /dev/fd/.. 变体一律按 path-escape 拦截
        for (const badPath of [
          '/dev/fd/0',
          '/dev/fd/1',
          '/dev/fd/9',
          '/dev/fd/010',
          '/dev/fd/64',
          '/dev/fd/63\n',
          '/dev/fd/..',
          '/dev/fd/63/../63',
          '/dev/fd/../tmp/pwn',
          '/dev//fd/63',
          '/dev/fd/abc',
        ]) {
          const probe = new ShellVfsAdapter({ sessionId: SID_MAIN, mode });
          try {
            await expect(probe.writeFile(badPath, 'x'), `${mode}:${badPath}`).rejects.toMatchObject({ code: 'EACCES' });
            expect(probe.securityViolation?.code, `${mode}:${badPath}`).toBe('path-escape');
          } finally {
            probe.dispose();
          }
        }

        // read / stat / append / rm / mkdir 针对 /dev/fd/63 仍被按 path-escape 拦截
        const nonProbeOps: Array<[string, (a: ShellVfsAdapter) => Promise<unknown>]> = [
          ['readFile', (a) => a.readFile('/dev/fd/63')],
          ['stat', (a) => a.stat('/dev/fd/63')],
          ['lstat', (a) => a.lstat('/dev/fd/63')],
          ['appendFile', (a) => a.appendFile('/dev/fd/63', 'x')],
          ['rm', (a) => a.rm('/dev/fd/63')],
          ['mkdir', (a) => a.mkdir('/dev/fd/63')],
        ];
        for (const [label, op] of nonProbeOps) {
          const probe = new ShellVfsAdapter({ sessionId: SID_MAIN, mode });
          try {
            await expect(op(probe), `${mode}:${label}`).rejects.toMatchObject({ code: 'EACCES' });
            expect(probe.securityViolation?.code, `${mode}:${label}`).toBe('path-escape');
          } finally {
            probe.dispose();
          }
        }
      } finally {
        adapter.dispose();
      }
    }
  });
});
