import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_MEMORIES_DIR, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import {
  completeTerminalPath,
  listWorkspaceDirEntries,
  type TerminalDirEntry,
} from './terminal-completion';

const SESSION_ID = 'aedb831e-1285-4030-bd82-8c9581b5107f';
const OTHER_SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ROOT = workspaceRootForSession(SESSION_ID);

describe('completeTerminalPath', () => {
  const tree: Record<string, TerminalDirEntry[]> = {
    [ROOT]: [
      { name: 'reports', isDir: true },
      { name: 'readme.md', isDir: false },
      { name: 'my folder', isDir: true },
      { name: 'my report.csv', isDir: false },
      { name: '.shell-outputs', isDir: true },
    ],
    [`${ROOT}/reports`]: [
      { name: 'q1-2025.csv', isDir: false },
      { name: 'q1-2026.csv', isDir: false },
      { name: 'summary.md', isDir: false },
    ],
    [`${ROOT}/my folder`]: [
      { name: 'notes.txt', isDir: false },
    ],
  };

  const mockListDir = vi.fn(async (dir: string) => {
    const entries = tree[dir];
    if (!entries) throw new Error(`ENOENT: ${dir}`);
    return entries;
  });

  beforeEach(() => {
    mockListDir.mockClear();
  });

  it('auto-completes unique files with trailing space and unique directories with trailing slash', async () => {
    const fileRes = await completeTerminalPath('cat read', 8, ROOT, ROOT, mockListDir);
    expect(fileRes).toEqual({
      nextInput: 'cat readme.md ',
      nextCursor: 14,
      candidates: [],
      applied: true,
    });

    const dirRes = await completeTerminalPath('ls rep', 6, ROOT, ROOT, mockListDir);
    expect(dirRes).toEqual({
      nextInput: 'ls reports/',
      nextCursor: 11,
      candidates: [],
      applied: true,
    });
  });

  it('computes common prefix and returns candidate list on multiple matches', async () => {
    const firstTab = await completeTerminalPath('cat reports/q', 13, ROOT, ROOT, mockListDir);
    expect(firstTab).toEqual({
      nextInput: 'cat reports/q1-202',
      nextCursor: 18,
      candidates: ['q1-2025.csv', 'q1-2026.csv'],
      applied: true,
    });

    const secondTab = await completeTerminalPath('cat reports/q1-202', 18, ROOT, ROOT, mockListDir);
    expect(secondTab).toEqual({
      nextInput: 'cat reports/q1-202',
      nextCursor: 18,
      candidates: ['q1-2025.csv', 'q1-2026.csv'],
      applied: false,
    });
  });

  it('escapes spaces in unquoted tokens, supports nested completion, and preserves active quotes', async () => {
    const dirWithSpace = await completeTerminalPath('ls my\\ f', 8, ROOT, ROOT, mockListDir);
    expect(dirWithSpace).toEqual({
      nextInput: 'ls my\\ folder/',
      nextCursor: 14,
      candidates: [],
      applied: true,
    });

    // 继续按 Tab 进入带空格目录内部补全文件
    const nested = await completeTerminalPath('cat my\\ folder/n', 16, ROOT, ROOT, mockListDir);
    expect(nested).toEqual({
      nextInput: 'cat my\\ folder/notes.txt ',
      nextCursor: 25,
      candidates: [],
      applied: true,
    });

    // 双引号内补全文件自动闭合引号并加空格
    const quoted = await completeTerminalPath('cat "my r', 9, ROOT, ROOT, mockListDir);
    expect(quoted).toEqual({
      nextInput: 'cat "my report.csv" ',
      nextCursor: 20,
      candidates: [],
      applied: true,
    });

    // 单引号内补全目录保持未闭合以便继续下钻
    const singleQuotedDir = await completeTerminalPath("ls 'my f", 8, ROOT, ROOT, mockListDir);
    expect(singleQuotedDir).toEqual({
      nextInput: "ls 'my folder/",
      nextCursor: 14,
      candidates: [],
      applied: true,
    });

    // 光标紧邻已存在的闭合引号前补全文件时，复用原闭合引号而不是多插一个孤立引号
    const insideClosedDouble = await completeTerminalPath('cat "my r"', 9, ROOT, ROOT, mockListDir);
    expect(insideClosedDouble).toEqual({
      nextInput: 'cat "my report.csv" ',
      nextCursor: 20,
      candidates: [],
      applied: true,
    });

    const insideClosedSingle = await completeTerminalPath("cat 'my r'", 9, ROOT, ROOT, mockListDir);
    expect(insideClosedSingle).toEqual({
      nextInput: "cat 'my report.csv' ",
      nextCursor: 20,
      candidates: [],
      applied: true,
    });
  });

  it('hides dot-entries unless explicitly prefixed with "." and handles pipes/redirections and mid-line cursors', async () => {
    const emptyToken = await completeTerminalPath('ls ', 3, ROOT, ROOT, mockListDir);
    expect(emptyToken.candidates).toEqual(['my folder/', 'my report.csv', 'readme.md', 'reports/']);
    expect(emptyToken.candidates).not.toContain('.shell-outputs/');

    const dotPrefix = await completeTerminalPath('ls .sh', 6, ROOT, ROOT, mockListDir);
    expect(dotPrefix).toEqual({
      nextInput: 'ls .shell-outputs/',
      nextCursor: 18,
      candidates: [],
      applied: true,
    });

    // 管道后的令牌与行中光标（后面已有空格时不重复插空格）
    const midLine = await completeTerminalPath('grep foo read | wc -l', 13, ROOT, ROOT, mockListDir);
    expect(midLine).toEqual({
      nextInput: 'grep foo readme.md | wc -l',
      nextCursor: 18,
      candidates: [],
      applied: true,
    });
  });

  it('allows relative ".." within workspaceRoot but strictly refuses escapes outside workspaceRoot', async () => {
    const insideParent = await completeTerminalPath('cat ../read', 11, ROOT, `${ROOT}/reports`, mockListDir);
    expect(insideParent).toEqual({
      nextInput: 'cat ../readme.md ',
      nextCursor: 17,
      candidates: [],
      applied: true,
    });

    mockListDir.mockClear();
    const blockedInputs = [
      'cat ../',
      'cat ../../etc/',
      'cat ~/.cebian/',
      'cat /home/user/.cebian/',
      `cat /workspaces/${OTHER_SESSION_ID}/`,
      'cat __proto__/',
    ];
    for (const input of blockedInputs) {
      const res = await completeTerminalPath(input, input.length, ROOT, ROOT, mockListDir);
      expect(res, input).toEqual({
        nextInput: input,
        nextCursor: input.length,
        candidates: [],
        applied: false,
      });
    }
    expect(mockListDir).not.toHaveBeenCalled();

    // 在一级子目录中尝试 ../../ 逃逸同样拒绝
    const escapeFromSub = await completeTerminalPath('cat ../../', 10, ROOT, `${ROOT}/reports`, mockListDir);
    expect(escapeFromSub.applied).toBe(false);
    expect(mockListDir).not.toHaveBeenCalled();
  });
});

describe('listWorkspaceDirEntries (real VFS)', () => {
  beforeEach(async () => {
    await vfs.rm(ROOT, { recursive: true, force: true });
  });

  afterEach(async () => {
    await vfs.rm(ROOT, { recursive: true, force: true });
  });

  it('lists real directories and files via vfs.readDirectoryEntries and refuses symlink escapes into protected or other-session dirs', async () => {
    const otherRoot = workspaceRootForSession(OTHER_SESSION_ID);
    await vfs.writeFile(`${ROOT}/alpha.txt`, 'a');
    await vfs.mkdir(`${ROOT}/nested`);
    await vfs.writeFile(`${ROOT}/nested/beta.csv`, 'b');
    await vfs.writeFile(`${CEBIAN_MEMORIES_DIR}/secret-memory.md`, 'private');
    await vfs.writeFile(`${otherRoot}/other-secret.txt`, 'other');
    await vfs.symlink(CEBIAN_MEMORIES_DIR, `${ROOT}/leak-memories`);
    await vfs.symlink(otherRoot, `${ROOT}/leak-other`);

    try {
      const res = await completeTerminalPath('ls nes', 6, ROOT, ROOT, listWorkspaceDirEntries);
      expect(res).toEqual({
        nextInput: 'ls nested/',
        nextCursor: 10,
        candidates: [],
        applied: true,
      });

      // 通过符号链接尝试补全 ~/.cebian/memories 或其他会话工作区必须返回空，绝不泄露文件名
      const leakMem = await completeTerminalPath('cat leak-memories/', 18, ROOT, ROOT, listWorkspaceDirEntries);
      expect(leakMem).toEqual({
        nextInput: 'cat leak-memories/',
        nextCursor: 18,
        candidates: [],
        applied: false,
      });

      const leakOther = await completeTerminalPath('cat leak-other/', 15, ROOT, ROOT, listWorkspaceDirEntries);
      expect(leakOther).toEqual({
        nextInput: 'cat leak-other/',
        nextCursor: 15,
        candidates: [],
        applied: false,
      });
    } finally {
      await vfs.unlink(`${ROOT}/leak-memories`).catch(() => {});
      await vfs.unlink(`${ROOT}/leak-other`).catch(() => {});
      await vfs.rm(`${CEBIAN_MEMORIES_DIR}/secret-memory.md`, { force: true });
      await vfs.rm(otherRoot, { recursive: true, force: true });
    }
  });
});
