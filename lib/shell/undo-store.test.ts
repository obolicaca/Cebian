import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import {
  CEBIAN_HOME,
  contextArchiveDirForSession,
  shellOutputsDirForSession,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { createSessionShellRunner } from '@/lib/shell/runner';
import {
  DEFAULT_MAX_UNDO_BYTES,
  DEFAULT_MAX_UNDO_CHECKPOINTS,
  createShellUndoStore,
} from '@/lib/shell/undo-store';

const SID_MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SID_OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ROOT_MAIN = workspaceRootForSession(SID_MAIN);
const ROOT_OTHER = workspaceRootForSession(SID_OTHER);
const PROTECTED_MEMORY = `${CEBIAN_HOME}/memories/undo-store-guard.md`;

const textDecoder = new TextDecoder();

async function readText(path: string): Promise<string> {
  const raw = await vfs.readFile(path);
  return raw instanceof Uint8Array ? textDecoder.decode(raw) : String(raw);
}

async function readBytes(path: string): Promise<Uint8Array> {
  const raw = await vfs.readFile(path);
  return raw instanceof Uint8Array ? raw : new TextEncoder().encode(String(raw));
}

async function pathExistsLstat(targetPath: string): Promise<boolean> {
  try {
    await vfs.lstat(targetPath);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return false;
    throw error;
  }
}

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

async function seedWorkspace(): Promise<void> {
  await removeTreeSafely(ROOT_MAIN);
  await removeTreeSafely(ROOT_OTHER);
  await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'alpha\n');
  await vfs.writeFile(`${ROOT_MAIN}/b.txt`, 'beta\n');
  await vfs.writeFile(`${ROOT_MAIN}/v1.txt`, 'line1\nold-value\nline3\n');
  await vfs.writeFile(`${ROOT_MAIN}/script.sh`, '#!/bin/sh\necho hi\n', { mode: 0o644 });
  await vfs.writeFile(`${ROOT_MAIN}/sub/note.txt`, 'nested-note\n');
  await vfs.writeFile(`${ROOT_MAIN}/tree/root.txt`, 'tree-root\n');
  await vfs.writeFile(`${ROOT_MAIN}/tree/inner/leaf.txt`, 'tree-leaf\n');
  await vfs.mkdir(`${ROOT_MAIN}/tree/empty_sub`, { recursive: true });
  await vfs.symlink('root.txt', `${ROOT_MAIN}/tree/link.txt`);
  await vfs.mkdir(`${ROOT_MAIN}/existing_empty`, { recursive: true });
  await vfs.writeFile(`${ROOT_OTHER}/secret.txt`, 'other-session\n');
  await vfs.writeFile(PROTECTED_MEMORY, 'protected\n');
}

describe('ShellUndoStore & SessionShellRunner CoW undo integration', () => {
  const runners: Array<{ dispose(): void }> = [];

  function makeRunner(options?: Parameters<typeof createSessionShellRunner>[1]) {
    const runner = createSessionShellRunner(SID_MAIN, options);
    runners.push(runner);
    return runner;
  }

  beforeEach(async () => {
    await seedWorkspace();
  });

  afterEach(async () => {
    while (runners.length > 0) {
      runners.pop()!.dispose();
    }
    await removeTreeSafely(ROOT_MAIN);
    await removeTreeSafely(ROOT_OTHER);
    await removeTreeSafely(PROTECTED_MEMORY);
  });

  it('tracks and undoes file creation and nested mkdir -p creation cleanly', async () => {
    const runner = makeRunner();

    const res = await runner.exec({
      command: 'mkdir -p deep/sub/dir && echo created-data > deep/sub/dir/out.txt',
      mode: 'readwrite',
    });

    expect(res.exitCode).toBe(0);
    expect(res.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/deep/sub/dir/out.txt`, kind: 'created' },
    ]);
    expect(res.undoCheckpointId).toBeTruthy();
    expect(res.details.changedFiles).toEqual(res.changedFiles);
    expect(res.details.undoCheckpointId).toBe(res.undoCheckpointId);

    const undone = await runner.undoCheckpoint(res.undoCheckpointId!);
    expect(undone).toEqual({
      ok: true,
      restored: [{ path: `${ROOT_MAIN}/deep/sub/dir/out.txt`, kind: 'created' }],
    });
    expect(await pathExistsLstat(`${ROOT_MAIN}/deep/sub/dir/out.txt`)).toBe(false);
    expect(await pathExistsLstat(`${ROOT_MAIN}/deep/sub/dir`)).toBe(false);
    expect(await pathExistsLstat(`${ROOT_MAIN}/deep/sub`)).toBe(false);
    expect(await pathExistsLstat(`${ROOT_MAIN}/deep`)).toBe(false);
  });

  it('tracks empty directory creation and preserves pre-existing ancestor directories on undo', async () => {
    const runner = makeRunner();

    const res = await runner.exec({
      command: 'mkdir -p sub/new_child/leaf_dir',
      mode: 'readwrite',
    });

    expect(res.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/sub/new_child/leaf_dir`, kind: 'created' },
    ]);
    expect(res.undoCheckpointId).toBeTruthy();

    const undone = await runner.undoCheckpoint(res.undoCheckpointId!);
    expect(undone.ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/sub/new_child/leaf_dir`)).toBe(false);
    expect(await pathExistsLstat(`${ROOT_MAIN}/sub/new_child`)).toBe(false);
    // 原有父目录及其文件完好无损
    expect(await pathExistsLstat(`${ROOT_MAIN}/sub`)).toBe(true);
    expect(await readText(`${ROOT_MAIN}/sub/note.txt`)).toBe('nested-note\n');
  });

  it('tracks and undoes overwrite, append, binary overwrite, and sed -i in-place edits', async () => {
    const runner = makeRunner();
    const binaryBytes = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x42]);
    await vfs.writeFile(`${ROOT_MAIN}/raw.bin`, binaryBytes);

    // 1. 覆写 + 追加
    const res1 = await runner.exec({
      command: 'echo overwritten > a.txt && echo appended >> b.txt',
      mode: 'readwrite',
    });
    expect(res1.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/a.txt`, kind: 'modified' },
      { path: `${ROOT_MAIN}/b.txt`, kind: 'modified' },
    ]);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('overwritten\n');
    expect(await readText(`${ROOT_MAIN}/b.txt`)).toBe('beta\nappended\n');

    expect((await runner.undoCheckpoint(res1.undoCheckpointId!)).ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');
    expect(await readText(`${ROOT_MAIN}/b.txt`)).toBe('beta\n');

    // 2. sed -i 原地替换
    const res2 = await runner.exec({
      command: "sed -i 's/old-value/replaced-value/g' v1.txt",
      mode: 'readwrite',
    });
    expect(res2.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/v1.txt`, kind: 'modified' },
    ]);
    expect(await readText(`${ROOT_MAIN}/v1.txt`)).toBe('line1\nreplaced-value\nline3\n');

    expect((await runner.undoCheckpoint(res2.undoCheckpointId!)).ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/v1.txt`)).toBe('line1\nold-value\nline3\n');

    // 3. 二进制文件覆写还原（确保非 UTF-8 字节无损）
    const res3 = await runner.exec({
      command: 'printf "corrupted" > raw.bin',
      mode: 'readwrite',
    });
    expect(res3.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/raw.bin`, kind: 'modified' },
    ]);
    expect((await runner.undoCheckpoint(res3.undoCheckpointId!)).ok).toBe(true);
    expect(Array.from(await readBytes(`${ROOT_MAIN}/raw.bin`))).toEqual(Array.from(binaryBytes));
  });

  it('tracks and restores single file rm and recursive rm -rf directory trees (including empty subdirs & symlinks)', async () => {
    const runner = makeRunner();

    const res = await runner.exec({
      command: 'rm a.txt && rm -rf tree',
      mode: 'readwrite',
    });

    expect(res.exitCode).toBe(0);
    expect(res.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/a.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree/empty_sub`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree/inner/leaf.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree/link.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree/root.txt`, kind: 'deleted' },
    ]);
    expect(await pathExistsLstat(`${ROOT_MAIN}/a.txt`)).toBe(false);
    expect(await pathExistsLstat(`${ROOT_MAIN}/tree`)).toBe(false);

    const undone = await runner.undoCheckpoint(res.undoCheckpointId!);
    expect(undone.ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');
    expect(await readText(`${ROOT_MAIN}/tree/root.txt`)).toBe('tree-root\n');
    expect(await readText(`${ROOT_MAIN}/tree/inner/leaf.txt`)).toBe('tree-leaf\n');
    expect((await vfs.lstat(`${ROOT_MAIN}/tree/empty_sub`)).isDirectory()).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/tree/link.txt`)).isSymbolicLink()).toBe(true);
    expect(await vfs.readlink(`${ROOT_MAIN}/tree/link.txt`)).toBe('root.txt');
  });

  it('tracks and restores mv file renames, mv overwrites, and mv directory subtrees', async () => {
    const runner = makeRunner();

    // 1. 重命名到新路径
    const res1 = await runner.exec({
      command: 'mv a.txt a_renamed.txt',
      mode: 'readwrite',
    });
    expect(res1.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/a.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/a_renamed.txt`, kind: 'created' },
    ]);
    expect((await runner.undoCheckpoint(res1.undoCheckpointId!)).ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');
    expect(await pathExistsLstat(`${ROOT_MAIN}/a_renamed.txt`)).toBe(false);

    // 2. 移动并覆盖已有目标文件
    const res2 = await runner.exec({
      command: 'mv a.txt b.txt',
      mode: 'readwrite',
    });
    expect(res2.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/a.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/b.txt`, kind: 'modified' },
    ]);
    expect(await readText(`${ROOT_MAIN}/b.txt`)).toBe('alpha\n');
    expect((await runner.undoCheckpoint(res2.undoCheckpointId!)).ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');
    expect(await readText(`${ROOT_MAIN}/b.txt`)).toBe('beta\n');

    // 3. 目录重命名
    const res3 = await runner.exec({
      command: 'mv tree tree_moved',
      mode: 'readwrite',
    });
    expect(res3.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/tree/empty_sub`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree/inner/leaf.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree/link.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree/root.txt`, kind: 'deleted' },
      { path: `${ROOT_MAIN}/tree_moved/empty_sub`, kind: 'created' },
      { path: `${ROOT_MAIN}/tree_moved/inner/leaf.txt`, kind: 'created' },
      { path: `${ROOT_MAIN}/tree_moved/link.txt`, kind: 'created' },
      { path: `${ROOT_MAIN}/tree_moved/root.txt`, kind: 'created' },
    ]);
    expect((await runner.undoCheckpoint(res3.undoCheckpointId!)).ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/tree_moved`)).toBe(false);
    expect(await readText(`${ROOT_MAIN}/tree/inner/leaf.txt`)).toBe('tree-leaf\n');
    expect(await vfs.readlink(`${ROOT_MAIN}/tree/link.txt`)).toBe('root.txt');

    // 4. 目录移动覆盖已有空目录：撤销时应还原原目录并保留原有空目录
    const res4 = await runner.exec({
      command: 'mv tree existing_empty',
      mode: 'readwrite',
    });
    expect((await runner.undoCheckpoint(res4.undoCheckpointId!)).ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/tree/root.txt`)).toBe('tree-root\n');
    expect((await vfs.lstat(`${ROOT_MAIN}/existing_empty`)).isDirectory()).toBe(true);
    expect(await vfs.readdir(`${ROOT_MAIN}/existing_empty`)).toEqual([]);

    // 5. 同命令链式移动（mv tree t1 && mv t1 t2）以及改后删（echo mod > tree/root.txt && rm -rf tree）
    const res5 = await runner.exec({
      command: 'mv tree t1 && mv t1 t2',
      mode: 'readwrite',
    });
    expect(res5.changedFiles?.some((c) => c.path.includes('/t1/'))).toBe(false);
    expect((await runner.undoCheckpoint(res5.undoCheckpointId!)).ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/t1`)).toBe(false);
    expect(await pathExistsLstat(`${ROOT_MAIN}/t2`)).toBe(false);
    expect(await readText(`${ROOT_MAIN}/tree/root.txt`)).toBe('tree-root\n');

    const res6 = await runner.exec({
      command: 'echo mutated > tree/root.txt && rm -rf tree',
      mode: 'readwrite',
    });
    expect((await runner.undoCheckpoint(res6.undoCheckpointId!)).ok).toBe(true);
    // 必须恢复命令开始前的原内容，而不是删除前的中间修改值
    expect(await readText(`${ROOT_MAIN}/tree/root.txt`)).toBe('tree-root\n');

    // 6. 跨挂载点移动（/tmp <-> workspace）也能完整撤销
    const res7 = await runner.exec({
      command: 'mkdir -p /tmp/stage && echo staged > /tmp/stage/item.txt && mv /tmp/stage imported && mv a.txt /tmp/moved-out.txt',
      mode: 'readwrite',
    });
    expect(await readText(`${ROOT_MAIN}/imported/item.txt`)).toBe('staged\n');
    expect(await pathExistsLstat(`${ROOT_MAIN}/a.txt`)).toBe(false);
    expect((await runner.undoCheckpoint(res7.undoCheckpointId!)).ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/imported`)).toBe(false);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');
  });

  it('tracks and restores file↔directory type replacements, symlinks, and chmod metadata changes', async () => {
    const runner = makeRunner();

    // 文件替换为目录
    const res1 = await runner.exec({
      command: 'rm a.txt && mkdir a.txt && echo child > a.txt/inner.txt',
      mode: 'readwrite',
    });
    expect(res1.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/a.txt`, kind: 'modified' },
      { path: `${ROOT_MAIN}/a.txt/inner.txt`, kind: 'created' },
    ]);
    expect((await runner.undoCheckpoint(res1.undoCheckpointId!)).ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/a.txt`)).isFile()).toBe(true);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');

    // 目录替换为文件
    const res2 = await runner.exec({
      command: 'rm -rf sub && echo flat > sub',
      mode: 'readwrite',
    });
    expect((await runner.undoCheckpoint(res2.undoCheckpointId!)).ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/sub`)).isDirectory()).toBe(true);
    expect(await readText(`${ROOT_MAIN}/sub/note.txt`)).toBe('nested-note\n');

    // 符号链接创建与撤销
    const res3 = await runner.exec({
      command: 'ln -s a.txt alias.txt',
      mode: 'readwrite',
    });
    expect(res3.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/alias.txt`, kind: 'created' },
    ]);
    expect((await runner.undoCheckpoint(res3.undoCheckpointId!)).ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/alias.txt`)).toBe(false);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');

    // chmod 元数据修改与撤销
    const res4 = await runner.exec({
      command: 'chmod 755 script.sh',
      mode: 'readwrite',
    });
    expect(res4.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/script.sh`, kind: 'modified' },
    ]);
    expect((await vfs.lstat(`${ROOT_MAIN}/script.sh`)).mode & 0o777).toBe(0o755);
    expect((await runner.undoCheckpoint(res4.undoCheckpointId!)).ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/script.sh`)).mode & 0o777).toBe(0o644);
  });

  it('still records changedFiles and undoCheckpointId when command exits non-zero after partial writes', async () => {
    const runner = makeRunner();

    const res = await runner.exec({
      command: 'echo partial > partial.txt && echo mutated > a.txt && false',
      mode: 'readwrite',
    });

    expect(res.exitCode).toBe(1);
    expect(res.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/a.txt`, kind: 'modified' },
      { path: `${ROOT_MAIN}/partial.txt`, kind: 'created' },
    ]);
    expect(res.undoCheckpointId).toBeTruthy();

    const undone = await runner.undoCheckpoint(res.undoCheckpointId!);
    expect(undone.ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/partial.txt`)).toBe(false);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');
  });

  it('detects conflicts on subsequent edits/deletions/untracked dir children/missing ancestors and supports force override', async () => {
    const runner = makeRunner();

    // 1. 后续步骤修改了同一文件（即使是同字节长度、同毫秒修改也能靠 SHA-256 检出）
    const cp1 = await runner.exec({
      command: 'printf "11111" > a.txt',
      mode: 'readwrite',
    });
    await runner.exec({
      command: 'printf "22222" > a.txt',
      mode: 'readwrite',
    });

    const conflict1 = await runner.undoCheckpoint(cp1.undoCheckpointId!);
    expect(conflict1).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/a.txt`],
    });
    // 冲突时不改写工作区
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('22222');

    // force: true 覆盖还原
    const forced1 = await runner.undoCheckpoint(cp1.undoCheckpointId!, { force: true });
    expect(forced1.ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');

    // 2. 后续步骤在新建目录内新增了未追踪文件
    const cp2 = await runner.exec({
      command: 'mkdir -p batch && echo first > batch/first.txt',
      mode: 'readwrite',
    });
    await runner.exec({
      command: 'echo extra > batch/second.txt',
      mode: 'readwrite',
    });

    const conflict2 = await runner.undoCheckpoint(cp2.undoCheckpointId!);
    expect(conflict2).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/batch/second.txt`],
    });
    expect(await readText(`${ROOT_MAIN}/batch/second.txt`)).toBe('extra\n');

    const forced2 = await runner.undoCheckpoint(cp2.undoCheckpointId!, { force: true });
    expect(forced2.ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/batch`)).toBe(false);

    // 3. 后续步骤删除了被删文件的父目录（或替换成普通文件）
    const cp3 = await runner.exec({
      command: 'rm sub/note.txt',
      mode: 'readwrite',
    });
    await runner.exec({
      command: 'rmdir sub && echo blocker > sub',
      mode: 'readwrite',
    });

    const conflict3 = await runner.undoCheckpoint(cp3.undoCheckpointId!);
    expect(conflict3).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/sub`],
    });
    expect((await vfs.lstat(`${ROOT_MAIN}/sub`)).isFile()).toBe(true);

    const forced3 = await runner.undoCheckpoint(cp3.undoCheckpointId!, { force: true });
    expect(forced3.ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/sub`)).isDirectory()).toBe(true);
    expect(await readText(`${ROOT_MAIN}/sub/note.txt`)).toBe('nested-note\n');

    // 4. 移动后的目录内文件被后续命令修改时检出冲突
    const cp4 = await runner.exec({
      command: 'mv tree tree_v2',
      mode: 'readwrite',
    });
    await runner.exec({
      command: 'echo changed >> tree_v2/root.txt',
      mode: 'readwrite',
    });

    const conflict4 = await runner.undoCheckpoint(cp4.undoCheckpointId!);
    expect(conflict4).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/tree_v2/root.txt`],
    });
  });

  it('guards against double-undo and concurrent duplicate undo calls', async () => {
    const runner = makeRunner();
    const res = await runner.exec({
      command: 'echo once > single.txt',
      mode: 'readwrite',
    });
    const cpId = res.undoCheckpointId!;

    const [first, second] = await Promise.all([
      runner.undoCheckpoint(cpId),
      runner.undoCheckpoint(cpId),
    ]);
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: 'already_undone' });

    const third = await runner.undoCheckpoint(cpId);
    expect(third).toEqual({ ok: false, reason: 'already_undone' });
  });

  it('enforces FIFO max 10 checkpoints budget by default', async () => {
    expect(DEFAULT_MAX_UNDO_CHECKPOINTS).toBe(10);
    expect(DEFAULT_MAX_UNDO_BYTES).toBe(10 * 1024 * 1024);

    const runner = makeRunner();
    const ids: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const res = await runner.exec({
        command: `echo file-${i} > f${i}.txt`,
        mode: 'readwrite',
      });
      expect(res.undoCheckpointId).toBeTruthy();
      ids.push(res.undoCheckpointId!);
    }

    // 最早 2 条被 FIFO 淘汰
    expect(await runner.undoCheckpoint(ids[0])).toEqual({ ok: false, reason: 'not_found' });
    expect(await runner.undoCheckpoint(ids[1])).toEqual({ ok: false, reason: 'not_found' });
    // 第 3 条与最新第 12 条均存活并可精确还原
    expect((await runner.undoCheckpoint(ids[2])).ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/f3.txt`)).toBe(false);
    expect((await runner.undoCheckpoint(ids[11])).ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/f12.txt`)).toBe(false);
    // 被淘汰检查点对应文件保持原状
    expect(await readText(`${ROOT_MAIN}/f1.txt`)).toBe('file-1\n');
  });

  it('enforces FIFO byte budget and gracefully skips oversized single-command snapshots without failing', async () => {
    await vfs.writeFile(`${ROOT_MAIN}/b1.txt`, 'x'.repeat(60));
    await vfs.writeFile(`${ROOT_MAIN}/b2.txt`, 'y'.repeat(50));
    await vfs.writeFile(`${ROOT_MAIN}/b3.txt`, 'z'.repeat(40));
    await vfs.writeFile(`${ROOT_MAIN}/huge.txt`, 'H'.repeat(150));

    const runner = makeRunner({ undoMaxBytes: 100 });

    const r1 = await runner.exec({ command: 'printf "1" > b1.txt', mode: 'readwrite' });
    expect(r1.undoCheckpointId).toBeTruthy();

    // 60 + 50 > 100 → 淘汰 r1，保留 r2（50 字节）
    const r2 = await runner.exec({ command: 'printf "2" > b2.txt', mode: 'readwrite' });
    expect(r2.undoCheckpointId).toBeTruthy();
    expect(await runner.undoCheckpoint(r1.undoCheckpointId!)).toEqual({ ok: false, reason: 'not_found' });

    // 50 + 40 = 90 <= 100 → r2 与 r3 同时存活
    const r3 = await runner.exec({ command: 'printf "3" > b3.txt', mode: 'readwrite' });
    expect(r3.undoCheckpointId).toBeTruthy();

    // 单次快照 150 > 100 → 命令成功、changedFiles 准确、跳过存储检查点，且不淘汰 r2/r3
    const rHuge = await runner.exec({ command: 'printf "shrunk" > huge.txt', mode: 'readwrite' });
    expect(rHuge.exitCode).toBe(0);
    expect(await readText(`${ROOT_MAIN}/huge.txt`)).toBe('shrunk');
    expect(rHuge.changedFiles).toEqual([{ path: `${ROOT_MAIN}/huge.txt`, kind: 'modified' }]);
    expect(rHuge.undoCheckpointId).toBeUndefined();

    // 已有 r2 与 r3 均未被超限命令误淘汰
    expect((await runner.undoCheckpoint(r2.undoCheckpointId!)).ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/b2.txt`)).toBe('y'.repeat(50));
    expect((await runner.undoCheckpoint(r3.undoCheckpointId!)).ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/b3.txt`)).toBe('z'.repeat(40));
  });

  it('produces no checkpoint for readonly runs, /tmp-only writes, no-op mutations, and internal directories', async () => {
    const runner = makeRunner();

    // 1. readonly 命令
    const rRead = await runner.exec({ command: 'cat a.txt', mode: 'readonly' });
    expect(rRead.changedFiles).toBeUndefined();
    expect(rRead.undoCheckpointId).toBeUndefined();

    // 2. 仅写内存 /tmp
    const rTmp = await runner.exec({ command: 'echo scratch > /tmp/only-tmp.txt', mode: 'readwrite' });
    expect(rTmp.changedFiles).toBeUndefined();
    expect(rTmp.undoCheckpointId).toBeUndefined();

    // 3. 同命令创建并立即删除（净变更为零）
    const rNoop1 = await runner.exec({ command: 'echo temp > ephemeral.txt && rm ephemeral.txt', mode: 'readwrite' });
    expect(rNoop1.changedFiles).toBeUndefined();
    expect(rNoop1.undoCheckpointId).toBeUndefined();

    // 4. 覆写完全相同的字节内容（净变更为零）
    const rNoop2 = await runner.exec({ command: 'printf "alpha\\n" > a.txt', mode: 'readwrite' });
    expect(rNoop2.changedFiles).toBeUndefined();
    expect(rNoop2.undoCheckpointId).toBeUndefined();

    // 5. 排除 .shell-outputs/ 与 .context-archive/
    await vfs.writeFile(`${shellOutputsDirForSession(SID_MAIN)}/prev.log`, 'old-log');
    await vfs.writeFile(`${contextArchiveDirForSession(SID_MAIN)}/ctx.txt`, 'old-ctx');
    const rInternal = await runner.exec({
      command: 'echo x > .shell-outputs/prev.log && echo y > .context-archive/ctx.txt',
      mode: 'readwrite',
    });
    expect(rInternal.changedFiles).toBeUndefined();
    expect(rInternal.undoCheckpointId).toBeUndefined();
  });

  it('clears checkpoints on reset/clear/dispose and ignores out-of-workspace mutation events', async () => {
    const store = createShellUndoStore(SID_MAIN);
    const rec = store.beginRecording();

    // 故意投喂越界路径、工作区根、其他会话与受保护路径：全部静默忽略，绝不记录或改写
    await rec.onBeforeWorkspaceWrite({ kind: 'delete', path: ROOT_MAIN });
    await rec.onBeforeWorkspaceWrite({ kind: 'delete', path: `${ROOT_OTHER}/secret.txt` });
    await rec.onBeforeWorkspaceWrite({ kind: 'delete', path: PROTECTED_MEMORY });
    await rec.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/../${SID_OTHER}/escape.txt` });
    await rec.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/__proto__/pollute.txt` });
    const out = await rec.finalize();
    expect(out.changedFiles).toEqual([]);
    expect(out.undoCheckpointId).toBeUndefined();
    expect(store.getCheckpointCount()).toBe(0);

    // 验证 reset() 与 dispose() 清空检查点
    const runner = makeRunner();
    const r1 = await runner.exec({ command: 'echo 1 > reset-check.txt', mode: 'readwrite' });
    expect(r1.undoCheckpointId).toBeTruthy();
    runner.reset();
    expect(await runner.undoCheckpoint(r1.undoCheckpointId!)).toEqual({ ok: false, reason: 'not_found' });

    const r2 = await runner.exec({ command: 'echo 2 > dispose-check.txt', mode: 'readwrite' });
    expect(r2.undoCheckpointId).toBeTruthy();
    runner.dispose();
    expect(await runner.undoCheckpoint(r2.undoCheckpointId!)).toEqual({ ok: false, reason: 'not_found' });

    // 其他会话与受保护目录始终毫发无损
    expect(await readText(`${ROOT_OTHER}/secret.txt`)).toBe('other-session\n');
    expect(await readText(PROTECTED_MEMORY)).toBe('protected\n');
    store.dispose();
  });

  it('never traverses intermediate symlinks during conflict checks, finalize, or force undo', async () => {
    const runner = makeRunner();

    // 1A. 命令在已有目录 sub 中新建文件，后续 sub 被替换为指向 secret 的符号链接且存在同名同内容文件：
    //     撤销必须识别冲突且绝不穿透符号链接误删 secret/new.txt
    const cpCreate = await runner.exec({
      command: 'echo payload > sub/new.txt',
      mode: 'readwrite',
    });
    await runner.exec({
      command: 'rm -rf sub && mkdir secret && echo payload > secret/new.txt && ln -s secret sub',
      mode: 'readwrite',
    });

    const conflictCreate = await runner.undoCheckpoint(cpCreate.undoCheckpointId!);
    expect(conflictCreate.ok).toBe(false);
    if (!conflictCreate.ok) {
      expect(conflictCreate.reason).toBe('conflict');
    }
    expect(await readText(`${ROOT_MAIN}/secret/new.txt`)).toBe('payload\n');

    // 即使用 force: true 强行撤销该次新建，也绝不能穿透符号链接 sub 删除 secret/new.txt
    const forcedCreate = await runner.undoCheckpoint(cpCreate.undoCheckpointId!, { force: true });
    expect(forcedCreate.ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/secret/new.txt`)).toBe('payload\n');

    // 1B. 命令修改或删除 sub/note.txt 后，sub 被替换为指向 vault 的符号链接，vault/note.txt 为目录：
    //     force: true 强行还原 sub/note.txt 时绝不能穿透 sub 递归删除 vault/note.txt/precious.txt
    await seedWorkspace();
    const cpMod = await runner.exec({
      command: 'echo edited > sub/note.txt',
      mode: 'readwrite',
    });
    await runner.exec({
      command: 'rm -rf sub && mkdir -p vault/note.txt && echo priceless > vault/note.txt/precious.txt && ln -s vault sub',
      mode: 'readwrite',
    });

    const forcedMod = await runner.undoCheckpoint(cpMod.undoCheckpointId!, { force: true });
    expect(forcedMod.ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/sub`)).isDirectory()).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/sub`)).isSymbolicLink()).toBe(false);
    expect(await readText(`${ROOT_MAIN}/sub/note.txt`)).toBe('nested-note\n');
    expect(await readText(`${ROOT_MAIN}/vault/note.txt/precious.txt`)).toBe('priceless\n');

    // 1C. 同一命令内先在 sub 写文件，再 rm -rf sub 并 ln -s mirror sub（mirror/temp.txt 同内容）：
    //     finalize 不得穿透符号链接误报 sub/temp.txt 为新增，且撤销不得误删 mirror/temp.txt
    await seedWorkspace();
    const cpSameCmd = await runner.exec({
      command: 'echo same > sub/temp.txt && rm -rf sub && mkdir mirror && echo same > mirror/temp.txt && ln -s mirror sub',
      mode: 'readwrite',
    });
    expect(cpSameCmd.changedFiles?.some((c) => c.path === `${ROOT_MAIN}/sub/temp.txt`)).toBe(false);
    const undoneSameCmd = await runner.undoCheckpoint(cpSameCmd.undoCheckpointId!);
    expect(undoneSameCmd.ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/sub/note.txt`)).toBe('nested-note\n');
    expect(await pathExistsLstat(`${ROOT_MAIN}/mirror`)).toBe(false);
  });

  it('tracks and cleanly undoes directory moves out of excluded internal dirs (.shell-outputs/)', async () => {
    const runner = makeRunner();
    const internalBundle = `${shellOutputsDirForSession(SID_MAIN)}/bundle/item.txt`;
    await vfs.writeFile(internalBundle, 'exported-data\n');

    const res = await runner.exec({
      command: 'mv .shell-outputs/bundle exported',
      mode: 'readwrite',
    });
    expect(res.exitCode).toBe(0);
    expect(res.changedFiles).toEqual([
      { path: `${ROOT_MAIN}/exported/item.txt`, kind: 'created' },
    ]);
    expect(res.undoCheckpointId).toBeTruthy();

    // 紧接着直接撤销（force: false）不应误报冲突，且应完整移除 exported 目录
    const undone = await runner.undoCheckpoint(res.undoCheckpointId!);
    expect(undone.ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/exported`)).toBe(false);
  });

  it('aborts cleanly without crashing or resurrecting files if clear() or dispose() runs mid-undo', async () => {
    const store = createShellUndoStore(SID_MAIN);
    const rec = store.beginRecording();
    await rec.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/a.txt` });
    await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'mutated-a\n');
    await rec.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/b.txt` });
    await vfs.writeFile(`${ROOT_MAIN}/b.txt`, 'mutated-b\n');
    const finalized = await rec.finalize();
    const cpId = finalized.undoCheckpointId!;

    // 在 undoCheckpointInternal 已进入第一次异步 await 后触发 clear()：
    // 不得抛出 TypeError（cp.entries.clear 掏空正在遍历的 Map），且不得把 cpId 写回 undoneIds
    const origLstat = vfs.lstat.bind(vfs);
    let clearedOnce = false;
    const lstatSpy = vi.spyOn(vfs, 'lstat').mockImplementation(async (p) => {
      const st = await origLstat(p);
      if (!clearedOnce && p === `${ROOT_MAIN}/a.txt`) {
        clearedOnce = true;
        store.clear();
      }
      return st;
    });
    try {
      const res = await store.undoCheckpoint(cpId);
      expect(res).toEqual({ ok: false, reason: 'not_found' });
      expect(await store.undoCheckpoint(cpId)).toEqual({ ok: false, reason: 'not_found' });
      // clear() 发生在冲突预检阶段，不应对 VFS 执行任何回写
      expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('mutated-a\n');
      expect(await readText(`${ROOT_MAIN}/b.txt`)).toBe('mutated-b\n');
    } finally {
      lstatSpy.mockRestore();
    }

    // 在 Stage 3 写入第一个文件时触发 dispose()（模拟 session_delete 删工作区 + destroySession）：
    // 必须立即中止后续文件写入，不得崩溃也不得把已删目录重新写回
    const rec2 = store.beginRecording();
    await rec2.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/a.txt` });
    await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'mutated-2a\n');
    await rec2.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/b.txt` });
    await vfs.writeFile(`${ROOT_MAIN}/b.txt`, 'mutated-2b\n');
    const finalized2 = await rec2.finalize();
    const cpId2 = finalized2.undoCheckpointId!;

    const origWriteFile = vfs.writeFile.bind(vfs);
    let disposedDuringWrite = false;
    const writeSpy = vi.spyOn(vfs, 'writeFile').mockImplementation(async (p, data, opts, check) => {
      const out = await origWriteFile(p, data, opts, check);
      if (!disposedDuringWrite && p === `${ROOT_MAIN}/a.txt`) {
        disposedDuringWrite = true;
        store.dispose();
        await removeTreeSafely(ROOT_MAIN);
      }
      return out;
    });
    try {
      const res2 = await store.undoCheckpoint(cpId2);
      expect(res2).toEqual({ ok: false, reason: 'not_found' });
      expect(await pathExistsLstat(ROOT_MAIN)).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }

    // 在途 VFS 调用因并发 dispose()/rm 抛出 ENOENT 时，必须收敛为 not_found 而非向外抛错
    await seedWorkspace();
    const store3 = createShellUndoStore(SID_MAIN);
    const rec3 = store3.beginRecording();
    await rec3.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/a.txt` });
    await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'mutated-3a\n');
    const finalized3 = await rec3.finalize();
    const cpId3 = finalized3.undoCheckpointId!;

    const origReadFile = vfs.readFile.bind(vfs);
    const readSpy = vi.spyOn(vfs, 'readFile').mockImplementation(async (p, enc) => {
      if (p === `${ROOT_MAIN}/a.txt`) {
        store3.dispose();
        const err = Object.assign(new Error(`ENOENT: no such file ${p}`), { code: 'ENOENT' });
        throw err;
      }
      return origReadFile(p, enc as undefined);
    });
    try {
      expect(await store3.undoCheckpoint(cpId3)).toEqual({ ok: false, reason: 'not_found' });
    } finally {
      readSpy.mockRestore();
      store3.dispose();
    }
  });

  it('stops ancestor checks at self-loop symlinks, sibling symlink redirects, and file blockers without crashing', async () => {
    // 场景 (a): rm parent/sub/file.txt 后 rm -rf parent && ln -s parent parent（自引用符号链接环）
    await vfs.writeFile(`${ROOT_MAIN}/parent/sub/file.txt`, 'deep-original-a\n');
    const runnerA = makeRunner();
    const delA = await runnerA.exec({ command: 'rm parent/sub/file.txt', mode: 'readwrite' });
    expect(delA.undoCheckpointId).toBeTruthy();
    await runnerA.exec({ command: 'rm -rf parent && ln -s parent parent', mode: 'readwrite' });

    const conflictA = await runnerA.undoCheckpoint(delA.undoCheckpointId!);
    expect(conflictA).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/parent`],
    });
    const forceA = await runnerA.undoCheckpoint(delA.undoCheckpointId!, { force: true });
    expect(forceA.ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/parent`)).isDirectory()).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/parent`)).isSymbolicLink()).toBe(false);
    expect((await vfs.lstat(`${ROOT_MAIN}/parent/sub`)).isDirectory()).toBe(true);
    expect(await readText(`${ROOT_MAIN}/parent/sub/file.txt`)).toBe('deep-original-a\n');

    // 场景 (b): rm parent/sub/file.txt 后 ln -s vault parent（指向同级目录 vault，不得穿透或误删 vault）
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/parent/sub/file.txt`, 'deep-original-b\n');
    await vfs.writeFile(`${ROOT_MAIN}/vault/sub/file.txt`, 'vault-precious\n');
    const runnerB = makeRunner();
    const delB = await runnerB.exec({ command: 'rm parent/sub/file.txt', mode: 'readwrite' });
    expect(delB.undoCheckpointId).toBeTruthy();
    await runnerB.exec({ command: 'rm -rf parent && ln -s vault parent', mode: 'readwrite' });

    const lstatSpyB = vi.spyOn(vfs, 'lstat');
    let conflictB: Awaited<ReturnType<typeof runnerB.undoCheckpoint>>;
    try {
      conflictB = await runnerB.undoCheckpoint(delB.undoCheckpointId!);
      // 遇到符号链接 parent 后立即终止，绝不继续对 parent/sub 或 parent/sub/file.txt 调用 lstat
      const statPathsB = lstatSpyB.mock.calls.map(([p]) => String(p));
      expect(statPathsB).not.toContain(`${ROOT_MAIN}/parent/sub`);
      expect(statPathsB).not.toContain(`${ROOT_MAIN}/parent/sub/file.txt`);
    } finally {
      lstatSpyB.mockRestore();
    }
    expect(conflictB).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/parent`],
    });
    expect(await readText(`${ROOT_MAIN}/vault/sub/file.txt`)).toBe('vault-precious\n');
    const forceB = await runnerB.undoCheckpoint(delB.undoCheckpointId!, { force: true });
    expect(forceB.ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/parent`)).isDirectory()).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/parent`)).isSymbolicLink()).toBe(false);
    expect(await readText(`${ROOT_MAIN}/parent/sub/file.txt`)).toBe('deep-original-b\n');
    expect(await readText(`${ROOT_MAIN}/vault/sub/file.txt`)).toBe('vault-precious\n');

    // 场景 (c): rm parent/sub/file.txt 后 echo blocker > parent（普通文件占位，仅报告 parent 冲突）
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/parent/sub/file.txt`, 'deep-original-c\n');
    const runnerC = makeRunner();
    const delC = await runnerC.exec({ command: 'rm parent/sub/file.txt', mode: 'readwrite' });
    expect(delC.undoCheckpointId).toBeTruthy();
    await runnerC.exec({ command: 'rm -rf parent && echo blocker > parent', mode: 'readwrite' });

    const conflictC = await runnerC.undoCheckpoint(delC.undoCheckpointId!);
    expect(conflictC).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/parent`],
    });
    const forceC = await runnerC.undoCheckpoint(delC.undoCheckpointId!, { force: true });
    expect(forceC.ok).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/parent`)).isDirectory()).toBe(true);
    expect((await vfs.lstat(`${ROOT_MAIN}/parent/sub`)).isDirectory()).toBe(true);
    expect(await readText(`${ROOT_MAIN}/parent/sub/file.txt`)).toBe('deep-original-c\n');

    // 场景 (d): parent 自身也在 entries 中（rm -rf parent）且随后被替换为自引用符号链接，同样不得跳过 lstat(parent) 导致栈溢出
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/parent/sub/file.txt`, 'deep-original-d\n');
    const runnerD = makeRunner();
    const delD = await runnerD.exec({ command: 'rm -rf parent', mode: 'readwrite' });
    expect(delD.undoCheckpointId).toBeTruthy();
    await runnerD.exec({ command: 'ln -s parent parent', mode: 'readwrite' });

    const conflictD = await runnerD.undoCheckpoint(delD.undoCheckpointId!);
    expect(conflictD).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`${ROOT_MAIN}/parent`],
    });
    const forceD = await runnerD.undoCheckpoint(delD.undoCheckpointId!, { force: true });
    expect(forceD.ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/parent/sub/file.txt`)).toBe('deep-original-d\n');

    // 场景 (e): snapshotMissingAncestors 遇自环符号链接祖先（mkdir -p parent/sub/deep）不得递归崩溃
    await seedWorkspace();
    await vfs.symlink('parent', `${ROOT_MAIN}/parent`);
    const storeE = createShellUndoStore(SID_MAIN);
    try {
      const recE = storeE.beginRecording();
      await recE.onBeforeWorkspaceWrite({ kind: 'mkdir', path: `${ROOT_MAIN}/parent/sub/deep` });
      const outE = await recE.finalize();
      expect(outE.changedFiles).toEqual([]);
      expect(outE.undoCheckpointId).toBeUndefined();
    } finally {
      storeE.dispose();
    }

    // 场景 (f): workspaceRoot 缺失或被外部替换为符号链接时，冲突预检跳过深层 lstat 且报告顶层未追踪祖先冲突（不静默重建也不在预检期抛错）
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/parent/sub/file.txt`, 'deep-original-f\n');
    const runnerF = makeRunner();
    const delF = await runnerF.exec({ command: 'rm parent/sub/file.txt', mode: 'readwrite' });
    expect(delF.undoCheckpointId).toBeTruthy();

    await removeTreeSafely(ROOT_MAIN);
    const lstatSpyF1 = vi.spyOn(vfs, 'lstat');
    try {
      expect(await runnerF.undoCheckpoint(delF.undoCheckpointId!)).toEqual({
        ok: false,
        reason: 'conflict',
        conflicts: [`${ROOT_MAIN}/parent`],
      });
      const statPathsF1 = lstatSpyF1.mock.calls.map(([p]) => String(p));
      expect(statPathsF1).not.toContain(`${ROOT_MAIN}/parent`);
      expect(statPathsF1).not.toContain(`${ROOT_MAIN}/parent/sub`);
    } finally {
      lstatSpyF1.mockRestore();
    }
    expect(await pathExistsLstat(ROOT_MAIN)).toBe(false);

    // 替换为指向外部目录的符号链接同样零穿透、报告 parent 冲突而不抛出 Workspace root 错误
    await vfs.symlink(ROOT_OTHER, ROOT_MAIN);
    const lstatSpyF2 = vi.spyOn(vfs, 'lstat');
    try {
      expect(await runnerF.undoCheckpoint(delF.undoCheckpointId!)).toEqual({
        ok: false,
        reason: 'conflict',
        conflicts: [`${ROOT_MAIN}/parent`],
      });
      const statPathsF2 = lstatSpyF2.mock.calls.map(([p]) => String(p));
      expect(statPathsF2).not.toContain(`${ROOT_MAIN}/parent`);
      expect(statPathsF2).not.toContain(`${ROOT_MAIN}/parent/sub`);
    } finally {
      lstatSpyF2.mockRestore();
      await vfs.unlink(ROOT_MAIN);
    }

    // 缺失根时 force: true 仍可干净重建并还原
    const forceF = await runnerF.undoCheckpoint(delF.undoCheckpointId!, { force: true });
    expect(forceF.ok).toBe(true);
    expect(await readText(`${ROOT_MAIN}/parent/sub/file.txt`)).toBe('deep-original-f\n');
  });

  it('validates symlink restore targets in pre-flight before Stage 1 mutates VFS', async () => {
    // 预先植入指向工作区外的非法符号链接，再记录「新建文件 + 修改文件 + 删除该非法符号链接」的复合检查点
    await vfs.symlink('../../outside/secret.txt', `${ROOT_MAIN}/escape-link`);
    const store = createShellUndoStore(SID_MAIN);
    try {
      const rec = store.beginRecording();
      await rec.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/created-by-cmd.txt` });
      await vfs.writeFile(`${ROOT_MAIN}/created-by-cmd.txt`, 'new-content\n');
      await rec.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/a.txt` });
      await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'modified-a\n');
      await rec.onBeforeWorkspaceWrite({ kind: 'delete', path: `${ROOT_MAIN}/escape-link` });
      await vfs.unlink(`${ROOT_MAIN}/escape-link`);

      const finalized = await rec.finalize();
      expect(finalized.undoCheckpointId).toBeTruthy();

      // 无论 force 为 false 还是 true，预检必须在 Stage 1 删除 created-by-cmd.txt 前即拒绝
      await expect(store.undoCheckpoint(finalized.undoCheckpointId!)).rejects.toThrow(
        /escaping session workspace|outside workspace/i,
      );
      await expect(store.undoCheckpoint(finalized.undoCheckpointId!, { force: true })).rejects.toThrow(
        /escaping session workspace|outside workspace/i,
      );

      // 确认 VFS 零副作用：新建文件未被拆除、已改文件未被覆盖、非法符号链接未被恢复
      expect(await readText(`${ROOT_MAIN}/created-by-cmd.txt`)).toBe('new-content\n');
      expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('modified-a\n');
      expect(await pathExistsLstat(`${ROOT_MAIN}/escape-link`)).toBe(false);
    } finally {
      store.dispose();
    }
  });

  it('computes changedFiles without storing checkpoints or evicting live history when storeCheckpoint/recordUndoCheckpoint is false', async () => {
    // 1. 直接验证 ShellUndoStore.finalize({ storeCheckpoint: false })
    const store = createShellUndoStore(SID_MAIN, { maxCheckpoints: 1, maxTotalBytes: 64 });
    try {
      const recKeep = store.beginRecording();
      await recKeep.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/a.txt` });
      await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'chat-edit\n');
      const kept = await recKeep.finalize();
      expect(kept.undoCheckpointId).toBeTruthy();
      expect(store.getCheckpointCount()).toBe(1);
      const bytesBefore = store.getTotalSnapshotBytes();
      expect(bytesBefore).toBeGreaterThan(0);

      // 在已达 maxCheckpoints=1 容量时以 storeCheckpoint: false 记录多次变更，不得入库或淘汰 kept
      const recSkip = store.beginRecording();
      await recSkip.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/b.txt` });
      await vfs.writeFile(`${ROOT_MAIN}/b.txt`, 'terminal-edit\n');
      await recSkip.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/term-created.txt` });
      await vfs.writeFile(`${ROOT_MAIN}/term-created.txt`, 'new\n');
      const skipped = await recSkip.finalize({ storeCheckpoint: false });

      expect(skipped.undoCheckpointId).toBeUndefined();
      expect(skipped.changedFiles).toEqual([
        { path: `${ROOT_MAIN}/b.txt`, kind: 'modified' },
        { path: `${ROOT_MAIN}/term-created.txt`, kind: 'created' },
      ]);
      expect(store.getCheckpointCount()).toBe(1);
      expect(store.getTotalSnapshotBytes()).toBe(bytesBefore);

      // 原先保留的检查点仍存活且可精确还原
      const undone = await store.undoCheckpoint(kept.undoCheckpointId!);
      expect(undone.ok).toBe(true);
      expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('alpha\n');
    } finally {
      store.dispose();
    }

    // 1B. 字节预算上限下（maxCheckpoints=10, maxTotalBytes=100）：已有 60 字节检查点，
    //     storeCheckpoint: false 改写 50 字节文件（60 + 50 > 100）不得触发字节 FIFO 淘汰
    await vfs.writeFile(`${ROOT_MAIN}/keep60.txt`, 'k'.repeat(60));
    await vfs.writeFile(`${ROOT_MAIN}/term50.txt`, 't'.repeat(50));
    const byteStore = createShellUndoStore(SID_MAIN, { maxCheckpoints: 10, maxTotalBytes: 100 });
    try {
      const recChat = byteStore.beginRecording();
      await recChat.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/keep60.txt` });
      await vfs.writeFile(`${ROOT_MAIN}/keep60.txt`, 'chat-updated');
      const kept60 = await recChat.finalize();
      expect(kept60.undoCheckpointId).toBeTruthy();
      expect(byteStore.getTotalSnapshotBytes()).toBe(60);

      const recTerm = byteStore.beginRecording();
      await recTerm.onBeforeWorkspaceWrite({ kind: 'write', path: `${ROOT_MAIN}/term50.txt` });
      await vfs.writeFile(`${ROOT_MAIN}/term50.txt`, 'term-updated');
      const skipped50 = await recTerm.finalize({ storeCheckpoint: false });
      expect(skipped50.undoCheckpointId).toBeUndefined();
      expect(skipped50.changedFiles).toEqual([{ path: `${ROOT_MAIN}/term50.txt`, kind: 'modified' }]);
      expect(byteStore.getCheckpointCount()).toBe(1);
      expect(byteStore.getTotalSnapshotBytes()).toBe(60);

      expect((await byteStore.undoCheckpoint(kept60.undoCheckpointId!)).ok).toBe(true);
      expect(await readText(`${ROOT_MAIN}/keep60.txt`)).toBe('k'.repeat(60));
    } finally {
      byteStore.dispose();
    }

    // 2. 通过 SessionShellRunner.exec({ recordUndoCheckpoint: false }) 端到端验证
    await seedWorkspace();
    const runner = makeRunner({ undoMaxCheckpoints: 2 });
    const cp1 = await runner.exec({ command: 'echo chat1 > chat1.txt', mode: 'readwrite' });
    const cp2 = await runner.exec({ command: 'echo chat2 > chat2.txt', mode: 'readwrite' });
    expect(cp1.undoCheckpointId).toBeTruthy();
    expect(cp2.undoCheckpointId).toBeTruthy();

    for (let i = 1; i <= 5; i++) {
      const termRun = await runner.exec({
        command: `echo term-${i} > term-${i}.txt`,
        mode: 'readwrite',
        recordUndoCheckpoint: false,
      });
      expect(termRun.exitCode).toBe(0);
      expect(termRun.changedFiles).toEqual([{ path: `${ROOT_MAIN}/term-${i}.txt`, kind: 'created' }]);
      expect(termRun.undoCheckpointId).toBeUndefined();
      expect(termRun.details.undoCheckpointId).toBeUndefined();
    }

    // 两条 Chat 检查点均未被 5 次终端写入挤出 FIFO 队列
    expect((await runner.undoCheckpoint(cp1.undoCheckpointId!)).ok).toBe(true);
    expect((await runner.undoCheckpoint(cp2.undoCheckpointId!)).ok).toBe(true);
    expect(await pathExistsLstat(`${ROOT_MAIN}/chat1.txt`)).toBe(false);
    expect(await pathExistsLstat(`${ROOT_MAIN}/chat2.txt`)).toBe(false);
    expect(await readText(`${ROOT_MAIN}/term-5.txt`)).toBe('term-5\n');
  });
});
