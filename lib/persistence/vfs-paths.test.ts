import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { FOLDER_UPLOAD_DIR } from '@/lib/agent/folder-attachment';
import { listLibraryDirectory, listLibraryFiles, listLibraryTree } from '@/lib/library/files';
import { normalizePath as vfsNormalizePath, vfs } from '@/lib/persistence/vfs';
import {
  CEBIAN_HOME,
  CONTEXT_ARCHIVE_DIR,
  SHELL_OUTPUTS_DIR,
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isProtectedCebianPath,
  isShellOutputsPath,
  isWithinPath,
  isWorkspacePathForSession,
  normalizePath,
  resolveSessionWorkspacePath,
  shellOutputsDirForSession,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { resolveScopedPath, sessionSkillRoot } from '@/lib/tools/vfs-whitelist';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';

describe('vfs-paths shared helpers and boundary guards', () => {
  afterEach(async () => {
    await vfs.rm(workspaceRootForSession(SID_A), { recursive: true, force: true });
    await vfs.rm(workspaceRootForSession(SID_B), { recursive: true, force: true });
  });

  it('hoists normalizePath to vfs-paths and re-exports the same function from vfs.ts', () => {
    expect(vfsNormalizePath).toBe(normalizePath);
    expect(normalizePath('')).toBe('/');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('~')).toBe('/home/user');
    expect(normalizePath('~/docs//a/../b/')).toBe('/home/user/docs/b');
    expect(normalizePath('relative/path')).toBe('/relative/path');
    expect(normalizePath('/a/../../b')).toBe('/b');
  });

  it('identifies .shell-outputs paths consistently and excludes them from Library listings', async () => {
    const outDir = shellOutputsDirForSession(SID_A);
    expect(SHELL_OUTPUTS_DIR).toBe('.shell-outputs');
    expect(outDir).toBe(`/workspaces/${SID_A}/.shell-outputs`);
    expect(isShellOutputsPath(outDir)).toBe(true);
    expect(isShellOutputsPath(`${outDir}/call-123.log`)).toBe(true);
    expect(isShellOutputsPath(`/workspaces/${SID_A}//.shell-outputs/nested/out.log`)).toBe(true);
    expect(isShellOutputsPath(`/workspaces/${SID_A}/report.md`)).toBe(false);
    expect(isShellOutputsPath(`/workspaces/${SID_A}/sub/.shell-outputs/out.log`)).toBe(false);
    expect(isShellOutputsPath('/workspaces/.shell-outputs/out.log')).toBe(false);

    const visibleFile = `/workspaces/${SID_A}/report.md`;
    const spillFile = `${outDir}/call-1.log`;
    await vfs.writeFile(visibleFile, '# Report\n');
    await vfs.writeFile(spillFile, 'spilled stdout');

    const dirEntries = await listLibraryDirectory(workspaceRootForSession(SID_A));
    expect(dirEntries.map((entry) => entry.path)).toEqual([visibleFile]);
    expect(await listLibraryDirectory(outDir)).toEqual([]);

    const treePaths = (await listLibraryTree()).map((entry) => entry.path);
    expect(treePaths).toContain(visibleFile);
    expect(treePaths).not.toContain(outDir);
    expect(treePaths).not.toContain(spillFile);

    const filePaths = (await listLibraryFiles()).map((entry) => entry.path);
    expect(filePaths).toContain(visibleFile);
    expect(filePaths).not.toContain(spillFile);
  });

  it('enforces isWithinPath, hasForbiddenPathSegment, and isProtectedCebianPath boundaries', () => {
    expect(isWithinPath('/workspaces/a', '/workspaces/a')).toBe(true);
    expect(isWithinPath('/workspaces/a/file.txt', '/workspaces/a')).toBe(true);
    expect(isWithinPath('/workspaces/ab/file.txt', '/workspaces/a')).toBe(false);
    expect(isWithinPath('/any/path', '/')).toBe(true);
    expect(isWithinPath('/workspaces/a/\0bad', '/workspaces/a')).toBe(false);

    expect(hasForbiddenPathSegment('__proto__')).toBe(true);
    expect(hasForbiddenPathSegment('constructor')).toBe(true);
    expect(hasForbiddenPathSegment('prototype')).toBe(true);
    expect(hasForbiddenPathSegment('/workspaces/a/__proto__/x')).toBe(true);
    expect(hasForbiddenPathSegment('a\\constructor\\b')).toBe(true);
    expect(hasForbiddenPathSegment('/workspaces/a/normal-file.txt')).toBe(false);

    expect(isProtectedCebianPath(CEBIAN_HOME)).toBe(true);
    expect(isProtectedCebianPath('~/.cebian')).toBe(true);
    expect(isProtectedCebianPath('~/.cebian/memories/note.md')).toBe(true);
    expect(isProtectedCebianPath('/home/user/.cebian/skills/s/SKILL.md')).toBe(true);
    expect(isProtectedCebianPath('/home/user/.cebian/prompts/p.md')).toBe(true);
    expect(isProtectedCebianPath('/home/user/.cebian-extra/file.txt')).toBe(false);
    expect(isProtectedCebianPath(`/workspaces/${SID_A}/.cebian/file.txt`)).toBe(false);
    expect(isProtectedCebianPath('~/.cebian/\0memories')).toBe(false);
  });

  it('validates session workspace membership via isWorkspacePathForSession', () => {
    const rootA = workspaceRootForSession(SID_A);
    expect(isWorkspacePathForSession(`${rootA}/file.txt`, SID_A)).toBe(true);
    expect(isWorkspacePathForSession(`${rootA}/sub/a.txt`, SID_A)).toBe(true);
    expect(isWorkspacePathForSession(rootA, SID_A)).toBe(false);
    expect(isWorkspacePathForSession(rootA, SID_A, { allowRoot: true })).toBe(true);

    expect(isWorkspacePathForSession(`${workspaceRootForSession(SID_B)}/file.txt`, SID_A)).toBe(false);
    expect(isWorkspacePathForSession(`${rootA}/../${SID_B}/file.txt`, SID_A)).toBe(false);
    expect(isWorkspacePathForSession(`${rootA}/__proto__/a.txt`, SID_A)).toBe(false);
    expect(isWorkspacePathForSession(`${rootA}/bad\0.txt`, SID_A)).toBe(false);
    expect(isWorkspacePathForSession(`${rootA}/file.txt`, 'not-a-uuid')).toBe(false);
    expect(isWorkspacePathForSession(`${rootA}/file.txt`, undefined)).toBe(false);
  });

  it('resolves valid session workspace paths and blocks escapes, NUL bytes, and prototype segments', () => {
    const rootA = workspaceRootForSession(SID_A);
    expect(resolveSessionWorkspacePath(SID_A, '')).toBe(rootA);
    expect(resolveSessionWorkspacePath(SID_A, '.')).toBe(rootA);
    expect(resolveSessionWorkspacePath(SID_A, 'notes/a.txt')).toBe(`${rootA}/notes/a.txt`);
    expect(resolveSessionWorkspacePath(SID_A, 'sub/../a.txt')).toBe(`${rootA}/a.txt`);
    expect(resolveSessionWorkspacePath(SID_A, '../a.txt', 'sub')).toBe(`${rootA}/a.txt`);
    expect(resolveSessionWorkspacePath(SID_A, `${rootA}/deep/file.md`)).toBe(`${rootA}/deep/file.md`);
    expect(resolveSessionWorkspacePath(SID_A, `${rootA}/`)).toBe(rootA);

    // 越界、绕出再绕回、受保护目录、NUL、原型链段与非法 sessionId 全部拒绝
    expect(() => resolveSessionWorkspacePath('bad-id', 'a.txt')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, '..')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, `../${SID_B}/secret.txt`)).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, `../${SID_A}/a.txt`)).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, `${rootA}/../${SID_A}/a.txt`)).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, `/workspaces//${SID_A}/../${SID_A}/a.txt`)).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, `/workspaces/${SID_B}/../${SID_A}/a.txt`)).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, `~/.cebian/../../../workspaces/${SID_A}/a.txt`)).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, `/tmp/../workspaces/${SID_A}/a.txt`)).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, '../../a.txt', 'sub')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, 'a.txt', '../other')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, '~/.cebian/memories/a.md')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, '~\\escape')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, 'a\0b.txt')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, '__proto__/evil.txt')).toThrow();
    expect(() => resolveSessionWorkspacePath(SID_A, 'sub/constructor/x')).toThrow();

    expect(escapesRootViaDotDot(`${rootA}/sub/../a.txt`, rootA)).toBe(false);
    expect(escapesRootViaDotDot(`${rootA}/../${SID_A}/a.txt`, rootA)).toBe(true);
    expect(escapesRootViaDotDot(`/workspaces/${SID_B}/../${SID_A}/a.txt`, rootA)).toBe(true);
    expect(escapesRootViaDotDot(`${rootA}/../../tmp/a.txt`, '/tmp')).toBe(true);
    expect(escapesRootViaDotDot('/tmp/sub/../a.txt', '/tmp')).toBe(false);
  });

  it('reserves .shell-outputs in vfs-whitelist alongside uploads and context archive', () => {
    expect(() => sessionSkillRoot(SID_A, SHELL_OUTPUTS_DIR)).toThrow(/reserved/i);
    expect(() => sessionSkillRoot(SID_A, CONTEXT_ARCHIVE_DIR)).toThrow(/reserved/i);
    expect(() => sessionSkillRoot(SID_A, FOLDER_UPLOAD_DIR)).toThrow(/reserved/i);
    expect(() => sessionSkillRoot(SID_A, '__proto__')).toThrow(/Invalid skill name/i);

    const skillRoot = sessionSkillRoot(SID_A, 'my-skill');
    expect(resolveScopedPath('sub/file.txt', skillRoot)).toBe(`${skillRoot}/sub/file.txt`);
    expect(resolveScopedPath('sub/../file.txt', skillRoot)).toBe(`${skillRoot}/file.txt`);
    expect(() => resolveScopedPath('../escape.txt', skillRoot)).toThrow(/escapes/i);
    expect(() => resolveScopedPath('../my-skill/file.txt', skillRoot)).toThrow(/escapes/i);
    expect(() => resolveScopedPath('__proto__/a.txt', skillRoot)).toThrow(/invalid segment/i);
    expect(() => resolveScopedPath('a\0b.txt', skillRoot)).toThrow(/invalid segment/i);
  });
});
