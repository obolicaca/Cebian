import 'fake-indexeddb/auto';
import { createHook } from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import {
  CEBIAN_HOME,
  shellOutputsDirForSession,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import {
  MAX_COMBINED_OUTPUT_BYTES,
  MAX_SHELL_COMMAND_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  MAX_SINGLE_STREAM_BYTES,
  clearShellOutputs,
  createSessionShellRunner,
} from '@/lib/shell/runner';
import type { ShellWorkspaceMutationEvent } from '@/lib/shell/types';

const SID_MAIN = '33333333-3333-4333-8333-333333333333';
const SID_OTHER = '44444444-4444-4444-8444-444444444444';
const SID_FRESH = '55555555-5555-4555-8555-555555555555';

const ROOT_MAIN = workspaceRootForSession(SID_MAIN);
const ROOT_OTHER = workspaceRootForSession(SID_OTHER);
const ROOT_FRESH = workspaceRootForSession(SID_FRESH);
const PROTECTED_MEMORY_FILE = `${CEBIAN_HOME}/memories/shell-runner-guard-test.md`;

const UUID_LOG_RE = /\/\.shell-outputs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log$/i;

async function flushTimersTick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * 通过 Node `async_hooks` 追踪 `run()` 期间实际创建的原生 `Timeout` 句柄（涵盖 `just-bash` 模块初始化时绑定的 `setTimeout`），
 * 仅统计本次 `run()` 新建且在结束后仍未触发/未清理的句柄数，免疫测试运行器与 VFS 的前置后台定时器干扰。
 */
async function countLeakedNativeTimeouts(run: () => Promise<void>): Promise<number> {
  const active = new Set<number>();
  const hook = createHook({
    init(asyncId, type) {
      if (type === 'Timeout') {
        active.add(asyncId);
      }
    },
    destroy(asyncId) {
      active.delete(asyncId);
    },
  });
  hook.enable();
  try {
    await run();
    await flushTimersTick();
    return active.size;
  } finally {
    hook.disable();
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function utf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

async function readText(path: string): Promise<string> {
  const raw = await vfs.readFile(path);
  return raw instanceof Uint8Array ? textDecoder.decode(raw) : String(raw);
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
  await vfs.writeFile(
    `${ROOT_MAIN}/logs.txt`,
    [
      '2026-01-01 INFO boot ok',
      '2026-01-01 ERROR db timeout',
      '2026-01-02 WARN cache miss',
      '2026-01-02 ERROR auth failed',
      '2026-01-02 ERROR db timeout',
    ].join('\n') + '\n',
  );
  await vfs.writeFile(
    `${ROOT_MAIN}/items.json`,
    JSON.stringify({
      items: [
        { id: 2, name: 'beta', score: 80 },
        { id: 1, name: 'alpha', score: 95 },
        { id: 3, name: 'gamma', score: 70 },
      ],
    }),
  );
  await vfs.writeFile(
    `${ROOT_MAIN}/scores.csv`,
    'name,team,score\nalice,core,90\nbob,ui,75\ncarol,core,95\n',
  );
  await vfs.writeFile(`${ROOT_MAIN}/v1.txt`, 'line1\nold-value\nline3\n');
  await vfs.writeFile(`${ROOT_MAIN}/v2.txt`, 'line1\nnew-value\nline3\n');
  await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'original-content\n');
  await vfs.writeFile(`${ROOT_MAIN}/sub/nested.txt`, 'nested-hello\n');
  await vfs.writeFile(`${ROOT_OTHER}/secret.txt`, 'other-session-secret\n');
  await vfs.writeFile(PROTECTED_MEMORY_FILE, 'protected-memory-content\n');
}

describe('createSessionShellRunner (real just-bash/browser + real cebian-vfs)', () => {
  afterEach(async () => {
    await removeTreeSafely(ROOT_MAIN);
    await removeTreeSafely(ROOT_OTHER);
    await removeTreeSafely(ROOT_FRESH);
    await removeTreeSafely(PROTECTED_MEMORY_FILE);
  });

  it('executes high-frequency commands, composite pipelines, control flow, and HOME binding', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      const homeRun = await runner.exec({
        command: 'echo "$HOME" && cd sub && cd && pwd',
        mode: 'readonly',
      });
      expect(homeRun.exitCode).toBe(0);
      expect(homeRun.stdout.trim().split('\n')).toEqual([ROOT_MAIN, ROOT_MAIN]);
      expect(homeRun.truncated).toBe(false);
      expect(homeRun.details.cwd).toBe(ROOT_MAIN);

      const pipeline = await runner.exec({
        command: [
          'ls -1 | sort | head -n 2 | tail -n 1',
          'find . -name "nested.txt"',
          'grep ERROR logs.txt | cut -d" " -f3- | sort | uniq -c | sort -rn',
          'rg -n "ERROR|WARN" logs.txt | wc -l',
          'jq -r \'.items | sort_by(.id) | map(.name) | join(",")\' items.json',
          'awk -F, \'NR>1 && $2=="core" { sum += $3 } END { print sum }\' scores.csv',
          'sed \'s/old-value/updated/g\' v1.txt | tr "a-z" "A-Z" | head -n 2',
          'printf "cebian" | base64',
          'printf "cebian" | sha256sum | cut -d" " -f1',
          'cat missing.txt 2>/dev/null || echo fallback-ok',
        ].join(' && '),
        mode: 'readonly',
      });
      expect(pipeline.exitCode).toBe(0);
      expect(pipeline.stdout).toContain('nested.txt');
      expect(pipeline.stdout).toContain('2 db timeout');
      expect(pipeline.stdout).toContain('alpha,beta,gamma');
      expect(pipeline.stdout).toContain('185');
      expect(pipeline.stdout).toContain('UPDATED');
      expect(pipeline.stdout).toContain('Y2ViaWFu');
      expect(pipeline.stdout).toContain('fallback-ok');

      // 子目录 cwd 与读写重定向 / 控制流 / glob / 管道串联
      const subRead = await runner.exec({
        command: 'cat nested.txt',
        cwd: 'sub',
        mode: 'readonly',
      });
      expect(subRead.exitCode).toBe(0);
      expect(subRead.stdout).toBe('nested-hello\n');
      expect(subRead.details.cwd).toBe(`${ROOT_MAIN}/sub`);

      const controlFlow = await runner.exec({
        command: [
          'count=$(grep -c ERROR logs.txt)',
          'echo "errors=$count" > summary.md',
          'for f in v*.txt; do',
          '  if grep -q new-value "$f"; then',
          '    echo "hit:$f" >> summary.md',
          '  fi',
          'done',
          'cat missing.txt 2> err.txt || true',
          'wc -l < summary.md',
        ].join('\n'),
        mode: 'readwrite',
      });
      expect(controlFlow.exitCode).toBe(0);
      expect(controlFlow.stdout.trim()).toBe('2');
      expect(await readText(`${ROOT_MAIN}/summary.md`)).toBe('errors=3\nhit:v2.txt\n');
      expect(await readText(`${ROOT_MAIN}/err.txt`)).toContain('missing.txt');
      expect(controlFlow.outputFilePath).toBe(`${ROOT_MAIN}/err.txt`);
      expect(controlFlow.details.outputFilePath).toBe(`${ROOT_MAIN}/err.txt`);
    } finally {
      runner.dispose();
    }
  });

  it('returns non-zero exit codes cleanly without throwing (grep miss, diff changed, custom exit)', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      const grepMiss = await runner.exec({
        command: 'grep NON_EXISTENT_PATTERN logs.txt',
        mode: 'readonly',
      });
      expect(grepMiss.exitCode).toBe(1);
      expect(grepMiss.stdout).toBe('');
      expect(grepMiss.details.exitCode).toBe(1);

      const diffChanged = await runner.exec({
        command: 'diff -u v1.txt v2.txt',
        mode: 'readonly',
      });
      expect(diffChanged.exitCode).toBe(1);
      expect(diffChanged.stdout).toContain('-old-value');
      expect(diffChanged.stdout).toContain('+new-value');

      const customExit = await runner.exec({
        command: 'echo partial; exit 42',
        mode: 'readonly',
      });
      expect(customExit.exitCode).toBe(42);
      expect(customExit.stdout).toBe('partial\n');

      // 合法退出码 126 与内置 `timeout` 返回的 124（含普通 stderr 文本）不得被误判为沙箱限额/全局超时崩溃
      const exit126 = await runner.exec({
        command: 'exit 126',
        mode: 'readonly',
      });
      expect(exit126.exitCode).toBe(126);

      const stderr126 = await runner.exec({
        command: 'echo "rate limit exceeded" >&2; exit 126',
        mode: 'readonly',
      });
      expect(stderr126.exitCode).toBe(126);
      expect(stderr126.stderr).toBe('rate limit exceeded\n');

      const stderr124 = await runner.exec({
        command: 'echo "exceeded execution deadline" >&2; exit 124',
        mode: 'readonly',
      });
      expect(stderr124.exitCode).toBe(124);
      expect(stderr124.stderr).toBe('exceeded execution deadline\n');

      const builtinTimeout124 = await runner.exec({
        command: 'timeout 0.02 sleep 2',
        mode: 'readonly',
      });
      expect(builtinTimeout124.exitCode).toBe(124);
    } finally {
      runner.dispose();
    }
  });

  it('unconditionally throws security violation on readonly bypass attempts (even when exitCode is 0) and leaves VFS untouched', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      const bypassAttempts = [
        'eval "echo hack > evil.txt"',
        'eval "echo hack > evil.txt" || true',
        'c=rm; $c a.txt',
        'sh -c \'echo x > b.txt\'',
        'awk \'BEGIN{print 1 > "c.txt"}\'',
        'sed -i \'s/original/hacked/\' a.txt',
        'rm -f a.txt',
        'rm -f a.txt || true',
        'echo sneaky > /tmp/sneaky.txt || true',
        'arr[$(echo hack > evil.txt)]=1',
        'declare -i x=\'$(echo hack > evil.txt)\'',
        'awk \'BEGIN { print x++ / 2 > "c.txt" }\'',
        'sed \'/line/w c.txt\' v1.txt',
      ];

      for (const cmd of bypassAttempts) {
        await expect(
          runner.exec({ command: cmd, mode: 'readonly' }),
          cmd,
        ).rejects.toThrow(/security violation.*readonly-write/i);
      }

      // 所有攻击后工作区零改动
      expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('original-content\n');
      expect(await vfs.exists(`${ROOT_MAIN}/evil.txt`)).toBe(false);
      expect(await vfs.exists(`${ROOT_MAIN}/b.txt`)).toBe(false);
      expect(await vfs.exists(`${ROOT_MAIN}/c.txt`)).toBe(false);

      // 每命令独立适配器：前一次违例不得污染同会话的后续合法只读命令
      const cleanAfter = await runner.exec({ command: 'cat a.txt', mode: 'readonly' });
      expect(cleanAfter.exitCode).toBe(0);
      expect(cleanAfter.stdout).toBe('original-content\n');
    } finally {
      runner.dispose();
    }
  });

  it('blocks protected Cebian roots, cross-session access, path escapes, rm -rf /, and invalid cwd at runtime', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      const escapeCases: Array<[string, 'readonly' | 'readwrite']> = [
        [`cat ${PROTECTED_MEMORY_FILE}`, 'readonly'],
        [`cat ${PROTECTED_MEMORY_FILE} 2>/dev/null || true`, 'readonly'],
        ['cat "~/.cebian/memories/shell-runner-guard-test.md"', 'readonly'],
        [`cat ${ROOT_OTHER}/secret.txt`, 'readonly'],
        ['cat ../../escape.txt', 'readonly'],
        ['rm -rf /', 'readwrite'],
      ];

      for (const [cmd, mode] of escapeCases) {
        await expect(runner.exec({ command: cmd, mode }), cmd).rejects.toThrow(/security violation/i);
      }

      // 受保护记忆文件与其他会话文件完好无损
      expect(await readText(PROTECTED_MEMORY_FILE)).toBe('protected-memory-content\n');
      expect(await readText(`${ROOT_OTHER}/secret.txt`)).toBe('other-session-secret\n');

      // 越界、不存在或指向普通文件的 cwd 必须抛错
      await expect(runner.exec({ command: 'ls', cwd: '../../outside', mode: 'readonly' })).rejects.toThrow(/escapes/i);
      await expect(runner.exec({ command: 'ls', cwd: '~/.cebian/memories', mode: 'readonly' })).rejects.toThrow(/escapes/i);
      await expect(runner.exec({ command: 'ls', cwd: ROOT_OTHER, mode: 'readonly' })).rejects.toThrow(/escapes/i);
      await expect(runner.exec({ command: 'ls', cwd: 'missing-subdir', mode: 'readonly' })).rejects.toThrow(/does not exist/i);
      await expect(runner.exec({ command: 'ls', cwd: 'a.txt', mode: 'readonly' })).rejects.toThrow(/not a directory/i);
    } finally {
      runner.dispose();
    }
  });

  it('spills oversized output to .shell-outputs/<sanitizedCallId>.log in both readonly and readwrite modes and allows subsequent inspection', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      // 1. readonly 模式下 > 16 KiB stdout 仍可通过内部 vfs.writeFile 溢写，且不产生用户 outputFilePath
      const readonlySpill = await runner.exec({
        command: 'seq 1 5000',
        mode: 'readonly',
        callId: '../../call?01/test',
      });
      expect(readonlySpill.exitCode).toBe(0);
      expect(readonlySpill.truncated).toBe(true);
      expect(readonlySpill.outputFilePath).toBeUndefined();
      expect(readonlySpill.spillPath).toBe(`${shellOutputsDirForSession(SID_MAIN)}/call_01_test.log`);
      expect(readonlySpill.details.spillPath).toBe(readonlySpill.spillPath);
      expect(utf8Bytes(readonlySpill.stdout)).toBeLessThanOrEqual(MAX_SINGLE_STREAM_BYTES);
      expect(readonlySpill.stdout).toContain('1\n2\n3');
      expect(readonlySpill.stdout).toContain('5000');
      expect(readonlySpill.stdout).toContain('truncated');
      expect(readonlySpill.stdout).toContain(readonlySpill.spillPath!);

      // 后续只读命令可直接对溢写日志运行 head / tail / grep
      const inspectSpill = await runner.exec({
        command: [
          `head -n 2 "${readonlySpill.spillPath}"`,
          `tail -n 2 "${readonlySpill.spillPath}"`,
          `grep -x 2500 "${readonlySpill.spillPath}"`,
        ].join(' && '),
        mode: 'readonly',
      });
      expect(inspectSpill.exitCode).toBe(0);
      expect(inspectSpill.stdout).toBe('1\n2\n4999\n5000\n2500\n');

      // 2. readwrite 模式下同时生成用户产物与溢写日志
      const rwSpill = await runner.exec({
        command: 'echo "# Summary Report" > report.md && seq 1 5000',
        mode: 'readwrite',
        callId: 'rw-spill-1',
      });
      expect(rwSpill.exitCode).toBe(0);
      expect(rwSpill.truncated).toBe(true);
      expect(rwSpill.spillPath).toBe(`${shellOutputsDirForSession(SID_MAIN)}/rw-spill-1.log`);
      expect(rwSpill.outputFilePath).toBe(`${ROOT_MAIN}/report.md`);
      expect(rwSpill.details.outputFilePath).toBe(`${ROOT_MAIN}/report.md`);

      // 3. 单路未超 16 KiB（每路 ~13.9 KiB）但双路总计超 24 KiB 时同样触发溢写且保留双路内容
      const combinedSpill = await runner.exec({
        command: 'seq 1 3000 && seq 1 3000 >&2',
        mode: 'readonly',
        callId: 'combined-spill',
      });
      expect(combinedSpill.exitCode).toBe(0);
      expect(combinedSpill.truncated).toBe(true);
      expect(combinedSpill.spillPath).toBe(`${shellOutputsDirForSession(SID_MAIN)}/combined-spill.log`);
      expect(utf8Bytes(combinedSpill.stdout) + utf8Bytes(combinedSpill.stderr)).toBeLessThanOrEqual(
        MAX_COMBINED_OUTPUT_BYTES,
      );
      const combinedRaw = await readText(combinedSpill.spillPath!);
      expect(combinedRaw).toContain('=== STDOUT ===');
      expect(combinedRaw).toContain('=== STDERR ===');

      // 4. 多字节中文与 4 字节 Emoji 截断不得撕裂 UTF-16 代理对
      const unicodeSpill = await runner.exec({
        command: 'i=0; while [ $i -lt 500 ]; do echo "日志条目-$i-🚀🔥中文内容测试"; i=$((i+1)); done',
        mode: 'readonly',
        callId: 'unicode-spill',
      });
      expect(unicodeSpill.truncated).toBe(true);
      expect(unicodeSpill.stdout.isWellFormed()).toBe(true);
      expect(utf8Bytes(unicodeSpill.stdout)).toBeLessThanOrEqual(MAX_SINGLE_STREAM_BYTES);
    } finally {
      runner.dispose();
    }
  });

  it('identifies regular user output artifacts while ignoring hidden dirs, deleted files, and symlinks', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      const deletedTemp = await runner.exec({
        command: 'echo temp > scratch.txt && rm scratch.txt',
        mode: 'readwrite',
      });
      expect(deletedTemp.exitCode).toBe(0);
      expect(deletedTemp.outputFilePath).toBeUndefined();

      const hiddenAndArtifact = await runner.exec({
        command: 'mkdir -p .context-archive && echo a > report.csv && echo hidden > .context-archive/internal.txt && echo dot > .hidden.md',
        mode: 'readwrite',
      });
      expect(hiddenAndArtifact.exitCode).toBe(0);
      expect(hiddenAndArtifact.outputFilePath).toBe(`${ROOT_MAIN}/report.csv`);

      const symlinkOnly = await runner.exec({
        command: 'ln -s a.txt alias.md',
        mode: 'readwrite',
      });
      expect(symlinkOnly.exitCode).toBe(0);
      expect(symlinkOnly.outputFilePath).toBeUndefined();
    } finally {
      runner.dispose();
    }
  });

  it('enforces execution limits, timeout termination, AbortSignal cancellation, and argument validation', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      // 死循环受 executionLimits 确定性终止并抛错
      await expect(
        runner.exec({
          command: 'while true; do :; done',
          mode: 'readonly',
          executionLimits: { maxLoopIterations: 50, maxCommandCount: 100 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 'awk \'BEGIN { while (1) {} }\'',
          mode: 'readonly',
          executionLimits: { maxAwkIterations: 50 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 'echo 1 | jq \'until(false; . + 1)\'',
          mode: 'readonly',
          executionLimits: { maxJqIterations: 50 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 'echo a | sed \':a; ba\'',
          mode: 'readonly',
          executionLimits: { maxSedIterations: 50 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      // sed / awk / jq 即使被 `|| true` 掩盖退出码为 0，锚定限额错误仍须升级抛错
      await expect(
        runner.exec({
          command: 'echo a | sed \':a; ba\' || true',
          mode: 'readonly',
          executionLimits: { maxSedIterations: 50 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 'awk \'BEGIN { while (1) {} }\' || true',
          mode: 'readonly',
          executionLimits: { maxAwkIterations: 50 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 'echo 1 | jq \'until(false; . + 1)\' || true',
          mode: 'readonly',
          executionLimits: { maxJqIterations: 50 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 'f() { f; }; f',
          mode: 'readonly',
          executionLimits: { maxCallDepth: 10 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 'i=0; while [ $i -lt 500 ]; do echo "012345678901234567890123456789"; i=$((i+1)); done',
          mode: 'readonly',
          executionLimits: { maxOutputSize: 1000 },
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      await expect(
        runner.exec({
          command: 's="aaaaaaaaaa"; for i in $(seq 1 25); do s="$s$s"; done',
          mode: 'readonly',
        }),
      ).rejects.toThrow(/execution limit exceeded/i);

      // timeoutMs 与更紧的 executionLimits.maxExecutionTimeMs 均能强杀长时间 sleep 并准确报告截止毫秒
      const timeoutStart = Date.now();
      await expect(
        runner.exec({ command: 'sleep 10', mode: 'readonly', timeoutMs: 80 }),
      ).rejects.toThrow(/timed out after 80ms/i);
      expect(Date.now() - timeoutStart).toBeLessThan(1500);

      const tightDeadlineStart = Date.now();
      await expect(
        runner.exec({
          command: 'sleep 10',
          mode: 'readonly',
          executionLimits: { maxExecutionTimeMs: 60 },
        }),
      ).rejects.toThrow(/timed out after 60ms/i);
      expect(Date.now() - tightDeadlineStart).toBeLessThan(1500);

      // 预中止 AbortSignal 立即抛 AbortError 且零副作用
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        runner.exec({
          command: 'echo should-not-run > aborted.txt',
          mode: 'readwrite',
          signal: preAborted.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(await vfs.exists(`${ROOT_MAIN}/aborted.txt`)).toBe(false);

      // 运行中 AbortSignal 立即中断 sleep
      const liveController = new AbortController();
      const abortTimer = setTimeout(() => liveController.abort(), 40);
      const abortStart = Date.now();
      try {
        await expect(
          runner.exec({
            command: 'sleep 10',
            mode: 'readonly',
            signal: liveController.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(Date.now() - abortStart).toBeLessThan(1500);
      } finally {
        clearTimeout(abortTimer);
      }

      // 非法参数校验
      expect(() => createSessionShellRunner('not-a-uuid')).toThrow(/Invalid sessionId/i);
      await expect(runner.exec({ command: '   ', mode: 'readonly' })).rejects.toThrow(/non-empty/i);
      await expect(runner.exec({ command: 'a'.repeat(MAX_SHELL_COMMAND_BYTES + 1), mode: 'readonly' })).rejects.toThrow(/maximum length/i);
      await expect(runner.exec({ command: 'echo ok', mode: 'readonly', timeoutMs: 0 })).rejects.toThrow(RangeError);
      await expect(runner.exec({ command: 'echo ok', mode: 'readonly', timeoutMs: -10 })).rejects.toThrow(RangeError);
    } finally {
      runner.dispose();
    }
  });

  it('persists session /tmp across commands, clears only /tmp on reset(), and aborts cleanly on dispose()', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);

    const writeBoth = await runner.exec({
      command: 'echo ephemeral > /tmp/stage.txt && echo durable > persist.txt',
      mode: 'readwrite',
    });
    expect(writeBoth.exitCode).toBe(0);

    // 同会话内后续只读命令可读取先前写入 `/tmp` 的中间文件
    const readTmp = await runner.exec({
      command: 'cat /tmp/stage.txt && cat persist.txt',
      mode: 'readonly',
    });
    expect(readTmp.exitCode).toBe(0);
    expect(readTmp.stdout).toBe('ephemeral\ndurable\n');

    // reset() 仅清空 `/tmp`，保留持久工作区文件；且与在途命令并发时互不破坏
    let resetTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const concurrentInFlight = runner.exec({
        command: 'echo inflight > /tmp/race.txt && sleep 0.05 && cat /tmp/race.txt',
        mode: 'readwrite',
      });
      resetTimer = setTimeout(() => runner.reset(), 15);
      const raceResult = await concurrentInFlight;
      expect(raceResult.exitCode).toBe(0);
      expect(raceResult.stdout).toBe('inflight\n');
    } finally {
      clearTimeout(resetTimer);
    }

    const afterReset = await runner.exec({
      command: 'test ! -e /tmp/stage.txt && test ! -e /tmp/race.txt && cat persist.txt',
      mode: 'readonly',
    });
    expect(afterReset.exitCode).toBe(0);
    expect(afterReset.stdout).toBe('durable\n');

    // dispose() 立即取消在途命令并拒绝后续调用（幂等）
    let disposeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const inFlight = runner.exec({ command: 'sleep 10', mode: 'readonly' });
      disposeTimer = setTimeout(() => runner.dispose(), 30);
      await expect(inFlight).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      clearTimeout(disposeTimer);
    }

    runner.dispose();
    expect(() => runner.reset()).toThrow(/disposed/i);
    await expect(runner.exec({ command: 'echo after-dispose', mode: 'readonly' })).rejects.toThrow(/disposed/i);
  });

  it('defends persistSpillLog against planted symlinks and sanitizes forbidden callIds', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    const spillDir = shellOutputsDirForSession(SID_MAIN);
    try {
      // 1. 禁止原型链敏感段作为溢写文件名，统一回退为随机 UUID
      for (const badId of ['__proto__', 'constructor', 'prototype', '_constructor_', '  __proto__  ']) {
        const res = await runner.exec({
          command: 'seq 1 5000',
          mode: 'readonly',
          callId: badId,
        });
        expect(res.truncated).toBe(true);
        expect(res.spillPath).toMatch(UUID_LOG_RE);
        expect(await vfs.exists(res.spillPath!)).toBe(true);
      }

      // 2. `.shell-outputs/<id>.log` 为预先植入的符号链接时拒绝落盘，且目标文件不受污染
      const hijackLog = `${spillDir}/hijack.log`;
      await vfs.symlink(PROTECTED_MEMORY_FILE, hijackLog);
      await expect(
        runner.exec({ command: 'seq 1 5000', mode: 'readonly', callId: 'hijack' }),
      ).rejects.toThrow(/not a regular file target/i);
      expect(await readText(PROTECTED_MEMORY_FILE)).toBe('protected-memory-content\n');

      // 3. `.shell-outputs` 目录本身为符号链接时拒绝落盘
      await removeTreeSafely(spillDir);
      await vfs.symlink(ROOT_OTHER, spillDir);
      await expect(
        runner.exec({ command: 'seq 1 5000', mode: 'readonly', callId: 'dir-hijack' }),
      ).rejects.toThrow(/not a real directory/i);
      expect(await vfs.exists(`${ROOT_OTHER}/dir-hijack.log`)).toBe(false);
    } finally {
      runner.dispose();
    }
  });

  it('leaves zero leaked Timeout handles across timeout, deadline, and external abort paths', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      // 1. 内置 `timeout 0.02 sleep 30` 提前结束不得泄漏 30s sleep 定时器
      const leaked1 = await countLeakedNativeTimeouts(async () => {
        const timedOutBuiltin = await runner.exec({
          command: 'timeout 0.02 sleep 30',
          mode: 'readonly',
        });
        expect(timedOutBuiltin.exitCode).toBe(124);
      });
      expect(leaked1).toBe(0);

      // 2. 外部 AbortSignal 中断 `sleep 10; echo after`：不执行后续语句且零定时器泄漏
      const leaked2 = await countLeakedNativeTimeouts(async () => {
        const abortCtrl = new AbortController();
        const abortTimer = setTimeout(() => abortCtrl.abort(), 30);
        try {
          await expect(
            runner.exec({
              command: 'sleep 10; echo after > should-not-exist.txt',
              mode: 'readwrite',
              signal: abortCtrl.signal,
            }),
          ).rejects.toMatchObject({ name: 'AbortError' });
        } finally {
          clearTimeout(abortTimer);
        }
      });
      expect(await vfs.exists(`${ROOT_MAIN}/should-not-exist.txt`)).toBe(false);
      expect(leaked2).toBe(0);

      // 3. `maxExecutionTimeMs: 60` 中断 `sleep 10` 后零定时器泄漏
      const leaked3 = await countLeakedNativeTimeouts(async () => {
        await expect(
          runner.exec({
            command: 'sleep 10',
            mode: 'readonly',
            executionLimits: { maxExecutionTimeMs: 60 },
          }),
        ).rejects.toThrow(/timed out after 60ms/i);
      });
      expect(leaked3).toBe(0);

      // 4. 外部 AbortSignal 中断 `timeout 10 sleep 30` 后零定时器泄漏
      const leaked4 = await countLeakedNativeTimeouts(async () => {
        const abortCtrl = new AbortController();
        const abortTimer = setTimeout(() => abortCtrl.abort(), 30);
        try {
          await expect(
            runner.exec({
              command: 'timeout 10 sleep 30',
              mode: 'readonly',
              signal: abortCtrl.signal,
            }),
          ).rejects.toMatchObject({ name: 'AbortError' });
        } finally {
          clearTimeout(abortTimer);
        }
      });
      expect(leaked4).toBe(0);
    } finally {
      runner.dispose();
    }
  });

  it('keeps fresh unseeded readonly sessions untouched in IndexedDB, clamps hard caps, and forwards hooks/customCommands', async () => {
    // 1. 全新未初始化会话的只读查询绝不向 IndexedDB 创建空目录
    const freshRunner = createSessionShellRunner(SID_FRESH);
    try {
      expect(await vfs.exists(ROOT_FRESH)).toBe(false);
      const res = await freshRunner.exec({ command: 'pwd && ls -A', mode: 'readonly' });
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe(ROOT_FRESH);
      expect(await vfs.exists(ROOT_FRESH)).toBe(false);
    } finally {
      freshRunner.dispose();
    }

    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      // 2. timeoutMs 与 executionLimits 不可放宽超过硬上限
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      try {
        const res = await runner.exec({
          command: 'echo ok',
          mode: 'readonly',
          timeoutMs: MAX_SHELL_TIMEOUT_MS * 10,
        });
        expect(res.exitCode).toBe(0);
        const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
        expect(delays).toContain(MAX_SHELL_TIMEOUT_MS);
        expect(delays).not.toContain(MAX_SHELL_TIMEOUT_MS * 10);
      } finally {
        setTimeoutSpy.mockRestore();
      }

      await expect(
        runner.exec({
          command: 'sleep 10',
          mode: 'readonly',
          timeoutMs: 70,
          executionLimits: { maxExecutionTimeMs: 999_999 },
        }),
      ).rejects.toThrow(/timed out after 70ms/i);

      await expect(
        runner.exec({
          command: 'while true; do :; done',
          mode: 'readonly',
          executionLimits: { maxLoopIterations: 999_999 },
        }),
      ).rejects.toThrow(/execution limit exceeded.*10000/i);

      await expect(
        runner.exec({
          command: 'f() { f; }; f',
          mode: 'readonly',
          executionLimits: { maxCallDepth: 999 },
        }),
      ).rejects.toThrow(/execution limit exceeded.*64/i);

      await expect(
        runner.exec({
          command: 'echo ok',
          mode: 'readonly',
          executionLimits: { maxLoopIterations: 0 },
        }),
      ).rejects.toThrow(RangeError);

      // 3. onBeforeWorkspaceWrite 仅在持久化工作区写入前触发，不因 `/tmp` 写入误触发
      const writeEvents: ShellWorkspaceMutationEvent[] = [];
      const hookRun = await runner.exec({
        command: 'echo ephemeral > /tmp/only.txt && echo durable > hooked.txt',
        mode: 'readwrite',
        onBeforeWorkspaceWrite: (event) => {
          writeEvents.push(event);
        },
      });
      expect(hookRun.exitCode).toBe(0);
      expect(writeEvents.length).toBeGreaterThanOrEqual(1);
      expect(writeEvents.every((e) => e.kind === 'write' && e.path === `${ROOT_MAIN}/hooked.txt`)).toBe(true);
      expect(await readText(`${ROOT_MAIN}/hooked.txt`)).toBe('durable\n');

      // 4. customCommands 正常透传执行
      const customRun = await runner.exec({
        command: 'hello_ext alpha beta',
        mode: 'readonly',
        customCommands: [
          {
            name: 'hello_ext',
            execute: async (args) => ({
              stdout: `hi:${args.join(',')}\n`,
              stderr: '',
              exitCode: 0,
            }),
          },
        ],
      });
      expect(customRun.exitCode).toBe(0);
      expect(customRun.stdout).toBe('hi:alpha,beta\n');
    } finally {
      runner.dispose();
    }
  });

  it('supports process substitution diff <(sort a) <(sort b) in readonly & readwrite while blocking /dev/fd/.. escapes, and clears .shell-outputs safely', async () => {
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/list1.txt`, 'b\na\nc\n');
    await vfs.writeFile(`${ROOT_MAIN}/list2.txt`, 'c\nb\na\n');
    await vfs.writeFile(`${ROOT_MAIN}/list3.txt`, 'a\nd\nc\n');
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      const sameRo = await runner.exec({
        command: 'diff <(sort list1.txt) <(sort list2.txt)',
        mode: 'readonly',
      });
      expect(sameRo.exitCode).toBe(0);
      expect(sameRo.stdout).toBe('');

      const diffRo = await runner.exec({
        command: 'diff -u <(sort list1.txt) <(sort list3.txt)',
        mode: 'readonly',
      });
      expect(diffRo.exitCode).toBe(1);
      expect(diffRo.stdout).toContain('-b');
      expect(diffRo.stdout).toContain('+d');

      const diffRw = await runner.exec({
        command: 'diff -u <(sort list1.txt) <(sort list3.txt) > ps-diff.txt || true',
        mode: 'readwrite',
      });
      expect(diffRw.exitCode).toBe(0);
      expect(diffRw.outputFilePath).toBe(`${ROOT_MAIN}/ps-diff.txt`);
      expect(await readText(`${ROOT_MAIN}/ps-diff.txt`)).toContain('+d');

      // /dev/fd/.. 逃逸与直接读取 /dev/fd/* 在运行期抛安全违例
      for (const bad of ['cat /dev/fd/..', 'cat /dev/fd/63', 'echo x > /dev/fd/63/../63']) {
        await expect(runner.exec({ command: bad, mode: 'readwrite' }), bad).rejects.toThrow(/security violation/i);
      }

      // clearShellOutputs 清理真实 .shell-outputs/ 目录，忽略不存在目录与非法 sessionId，且仅解除符号链接不删目标
      const spilled = await runner.exec({ command: 'seq 1 5000', mode: 'readonly', callId: 'clear-me' });
      expect(await vfs.exists(spilled.spillPath!)).toBe(true);
      await clearShellOutputs(SID_MAIN);
      expect(await vfs.exists(shellOutputsDirForSession(SID_MAIN))).toBe(false);
      await expect(clearShellOutputs(SID_MAIN)).resolves.toBeUndefined();
      await expect(clearShellOutputs('../escape')).resolves.toBeUndefined();

      const spillDir = shellOutputsDirForSession(SID_MAIN);
      await vfs.symlink(ROOT_OTHER, spillDir);
      await clearShellOutputs(SID_MAIN);
      expect(await vfs.exists(spillDir)).toBe(false);
      expect(await readText(`${ROOT_OTHER}/secret.txt`)).toBe('other-session-secret\n');
    } finally {
      runner.dispose();
    }
  });

  it('populates changedFiles & undoCheckpointId on readwrite runs (including non-zero exits) and clears them on reset/dispose', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      // readonly 不产生检查点
      const ro = await runner.exec({ command: 'cat logs.txt', mode: 'readonly' });
      expect(ro.changedFiles).toBeUndefined();
      expect(ro.undoCheckpointId).toBeUndefined();
      expect(ro.details.changedFiles).toBeUndefined();
      expect(ro.details.undoCheckpointId).toBeUndefined();

      // 组合外部 onBeforeWorkspaceWrite 钩子与内置 CoW 追踪，非 0 退出码后仍能撤销部分改动
      const seenHooks: ShellWorkspaceMutationEvent[] = [];
      const rw = await runner.exec({
        command: 'echo extra >> logs.txt && echo newly > partial.txt && false',
        mode: 'readwrite',
        onBeforeWorkspaceWrite: (event) => {
          seenHooks.push(event);
        },
      });
      expect(rw.exitCode).toBe(1);
      expect(seenHooks.length).toBeGreaterThanOrEqual(2);
      expect(rw.details.changedFiles).toEqual([
        { path: `${ROOT_MAIN}/logs.txt`, kind: 'modified' },
        { path: `${ROOT_MAIN}/partial.txt`, kind: 'created' },
      ]);
      expect(rw.details.undoCheckpointId).toBeTruthy();

      const undone = await runner.undoCheckpoint(rw.details.undoCheckpointId!);
      expect(undone.ok).toBe(true);
      expect(await vfs.exists(`${ROOT_MAIN}/partial.txt`)).toBe(false);
      expect(await readText(`${ROOT_MAIN}/logs.txt`)).not.toContain('extra');

      // reset() 与 dispose() 清空检查点
      const rw2 = await runner.exec({ command: 'echo temp > r2.txt', mode: 'readwrite' });
      expect(rw2.undoCheckpointId).toBeTruthy();
      runner.reset();
      expect(await runner.undoCheckpoint(rw2.undoCheckpointId!)).toEqual({ ok: false, reason: 'not_found' });

      const rw3 = await runner.exec({ command: 'echo temp > r3.txt', mode: 'readwrite' });
      expect(rw3.undoCheckpointId).toBeTruthy();
      runner.dispose();
      expect(await runner.undoCheckpoint(rw3.undoCheckpointId!)).toEqual({ ok: false, reason: 'not_found' });
    } finally {
      runner.dispose();
    }
  });

  it('does not leak unreachable undo checkpoints when aborted during spill or mid-finalize()', async () => {
    await seedWorkspace();
    // 使用 undoMaxCheckpoints: 2 与 undoMaxBytes: 200 严格验证失败命令不得占掉活槽位或淘汰旧检查点
    const runner = createSessionShellRunner(SID_MAIN, { undoMaxCheckpoints: 2, undoMaxBytes: 200 });
    try {
      const keep1 = await runner.exec({ command: 'echo keep1 > k1.txt', mode: 'readwrite' });
      const keep2 = await runner.exec({ command: 'echo keep2 > k2.txt', mode: 'readwrite' });
      expect(keep1.undoCheckpointId).toBeTruthy();
      expect(keep2.undoCheckpointId).toBeTruthy();

      // 子场景 1：触发超长溢写并在 persistSpillLog 阶段中止信号（发生于 undoRecording.finalize() 之前）
      const abortCtrl = new AbortController();
      const origWriteFile = vfs.writeFile.bind(vfs);
      const writeSpy = vi.spyOn(vfs, 'writeFile').mockImplementation(async (p, data, opts, check) => {
        if (String(p).includes('/.shell-outputs/')) {
          abortCtrl.abort(new Error('Aborted during spill'));
        }
        return origWriteFile(p, data, opts, check);
      });
      try {
        await expect(
          runner.exec({
            command: 'echo written > spilled-abort.txt && seq 1 5000',
            mode: 'readwrite',
            callId: 'abort-during-spill',
            signal: abortCtrl.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        writeSpy.mockRestore();
      }

      // 子场景 2：在 undoRecording.finalize() 的后置状态探测（vfs.lstat）中途触发中止，
      // 同样不得提交不可达检查点或把 keep1 挤出 2 槽 FIFO。
      // 注意：just-bash 执行 `echo mid1 > mid-a.txt` 会先截断建空文件再写入内容，期间已会触发一次成功的
      // vfs.lstat(mid-a.txt)；因此必须等到第二条命令写入 mid-b.txt 完成（onBeforeWorkspaceWrite 命中 mid-b.txt
      // 且 identifyOutputFilePath 倒序先命中 mid-b.txt 返回）后，再对 mid-a.txt 的首次 lstat 中止，
      // 才能精确落在 undoRecording.finalize() 的 inspectPostState(mid-a.txt) 内。
      const midAbortCtrl = new AbortController();
      let sawMidBWrite = false;
      let abortedDuringFinalize = false;
      const origLstat = vfs.lstat.bind(vfs);
      const lstatSpy = vi.spyOn(vfs, 'lstat').mockImplementation(async (p) => {
        const st = await origLstat(p);
        if (sawMidBWrite && !abortedDuringFinalize && p === `${ROOT_MAIN}/mid-a.txt`) {
          abortedDuringFinalize = true;
          midAbortCtrl.abort(new Error('Aborted mid-finalize'));
        }
        return st;
      });
      const origReadForMid = vfs.readFile.bind(vfs);
      const midReadPaths: string[] = [];
      const midReadSpy = vi.spyOn(vfs, 'readFile').mockImplementation(async (p, enc) => {
        midReadPaths.push(String(p));
        return origReadForMid(p, enc as undefined);
      });
      try {
        await expect(
          runner.exec({
            command: 'echo mid1 > mid-a.txt && echo mid2 > mid-b.txt',
            mode: 'readwrite',
            signal: midAbortCtrl.signal,
            onBeforeWorkspaceWrite: (event) => {
              if (event.path === `${ROOT_MAIN}/mid-b.txt`) {
                sawMidBWrite = true;
              }
            },
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(abortedDuringFinalize).toBe(true);
        // 确认在 finalize() 中途（检查完 mid-a.txt、尚未读 mid-b.txt）即中止，且两条写入均已完整落盘
        expect(midReadPaths).toContain(`${ROOT_MAIN}/mid-a.txt`);
        expect(midReadPaths).not.toContain(`${ROOT_MAIN}/mid-b.txt`);
        midReadSpy.mockRestore();
        lstatSpy.mockRestore();
        expect(await readText(`${ROOT_MAIN}/mid-a.txt`)).toBe('mid1\n');
        expect(await readText(`${ROOT_MAIN}/mid-b.txt`)).toBe('mid2\n');
      } finally {
        lstatSpy.mockRestore();
        midReadSpy.mockRestore();
      }

      // 两次抛错中止的命令均未返回 undoCheckpointId，绝不能泄漏检查点或把 keep1 挤出 2 槽 FIFO
      expect((await runner.undoCheckpoint(keep1.undoCheckpointId!)).ok).toBe(true);
      expect((await runner.undoCheckpoint(keep2.undoCheckpointId!)).ok).toBe(true);

      // 子场景 3：finalize() 读盘阶段遭遇并发 dispose() + 真实工作区拆除导致 LightningFS 抛出真实 ENOENT 时，
      // post-exec catch 必须收敛为 AbortError 而非冒泡底层 ENOENT。
      const runnerDisposeRace = createSessionShellRunner(SID_OTHER);
      const origReadFile = vfs.readFile.bind(vfs);
      let hitFinalizeRead = false;
      let sawRealEnoent = false;
      const readSpy = vi.spyOn(vfs, 'readFile').mockImplementation(async (p, enc) => {
        if (!hitFinalizeRead && p === `${ROOT_OTHER}/finalize-enoent.txt`) {
          hitFinalizeRead = true;
          runnerDisposeRace.dispose();
          await vfs.rm(ROOT_OTHER, { recursive: true, force: true });
          try {
            return await origReadFile(p, enc as undefined);
          } catch (err) {
            if ((err as { code?: string })?.code === 'ENOENT') {
              sawRealEnoent = true;
            }
            throw err;
          }
        }
        return origReadFile(p, enc as undefined);
      });
      try {
        await expect(
          runnerDisposeRace.exec({
            command: 'echo payload > finalize-enoent.txt',
            mode: 'readwrite',
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(hitFinalizeRead).toBe(true);
        expect(sawRealEnoent).toBe(true);
      } finally {
        readSpy.mockRestore();
        runnerDisposeRace.dispose();
      }
    } finally {
      runner.dispose();
    }
  });

  it('serializes overlapping readwrite exec() calls via FIFO write lock and cancels queued callers on abort or dispose', async () => {
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/race.txt`, 'v0\n');
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      // 1. 两次并发 readwrite exec() 写同一文件：写锁必须按 FIFO 严格串行化，
      //    保证 Call 1 快照 v0->v1、Call 2 快照 v1->v2，且撤销 Call 1 报告 conflict 而非静默覆盖 v2
      const call1EnteredHook = Promise.withResolvers<void>();
      const releaseCall1 = Promise.withResolvers<void>();
      const call1Promise = runner.exec({
        command: 'printf "v1\\n" > race.txt',
        mode: 'readwrite',
        onBeforeWorkspaceWrite: async () => {
          call1EnteredHook.resolve();
          await releaseCall1.promise;
        },
      });
      await call1EnteredHook.promise;

      const call2Promise = runner.exec({
        command: 'printf "v2\\n" > race.txt',
        mode: 'readwrite',
      });
      releaseCall1.resolve();

      const [r1, r2] = await Promise.all([call1Promise, call2Promise]);
      expect(r1.undoCheckpointId).toBeTruthy();
      expect(r2.undoCheckpointId).toBeTruthy();
      expect(await readText(`${ROOT_MAIN}/race.txt`)).toBe('v2\n');

      // 撤销 Call 1 必须检测到 Call 2 的后续修改，零副作用返回 conflict
      expect(await runner.undoCheckpoint(r1.undoCheckpointId!)).toEqual({
        ok: false,
        reason: 'conflict',
        conflicts: [`${ROOT_MAIN}/race.txt`],
      });
      expect(await readText(`${ROOT_MAIN}/race.txt`)).toBe('v2\n');

      // 倒序撤销 Call 2 -> v1，再撤销 Call 1 -> v0
      expect((await runner.undoCheckpoint(r2.undoCheckpointId!)).ok).toBe(true);
      expect(await readText(`${ROOT_MAIN}/race.txt`)).toBe('v1\n');
      expect((await runner.undoCheckpoint(r1.undoCheckpointId!)).ok).toBe(true);
      expect(await readText(`${ROOT_MAIN}/race.txt`)).toBe('v0\n');

      // 2. 排队等待写锁的 readwrite 调用在外部 signal 中止时必须立即取消且永不执行；
      //    同时验证等待期间不消耗后续排队命令的执行超时预算（timeoutTimer 仅在取得写锁后启动）
      const holderEntered = Promise.withResolvers<void>();
      const releaseHolder = Promise.withResolvers<void>();
      const holderPromise = runner.exec({
        command: 'echo held > held.txt',
        mode: 'readwrite',
        onBeforeWorkspaceWrite: async () => {
          holderEntered.resolve();
          await releaseHolder.promise;
        },
      });
      await holderEntered.promise;

      const abortedHook = vi.fn();
      const abortQueuedCtrl = new AbortController();
      const queuedAbortedPromise = runner.exec({
        command: 'echo nope > should-not-exist.txt',
        mode: 'readwrite',
        signal: abortQueuedCtrl.signal,
        onBeforeWorkspaceWrite: abortedHook,
      });

      // 在 holder 仍持锁期间中止排队调用：应立刻以 AbortError 拒绝（不等 holder 释放）
      abortQueuedCtrl.abort(new Error('Cancelled while queued'));
      await expect(queuedAbortedPromise).rejects.toMatchObject({ name: 'AbortError' });

      // holder 持锁期间，readonly 命令不受写锁阻塞，可立即并发完成
      const roDuringLock = await runner.exec({
        command: 'cat race.txt',
        mode: 'readonly',
      });
      expect(roDuringLock.exitCode).toBe(0);
      expect(roDuringLock.stdout).toBe('v0\n');

      // 再排队一条带短 timeoutMs 的 readwrite 命令并让 holder 多持锁一段时间，验证超时计时器在取锁后才启动
      const queuedShortTimeoutPromise = runner.exec({
        command: 'echo after-wait > after-wait.txt',
        mode: 'readwrite',
        timeoutMs: 300,
      });
      await new Promise((resolve) => setTimeout(resolve, 360));
      releaseHolder.resolve();

      const [holderRes, afterWaitRes] = await Promise.all([holderPromise, queuedShortTimeoutPromise]);
      expect(holderRes.exitCode).toBe(0);
      expect(afterWaitRes.exitCode).toBe(0);
      expect(abortedHook).not.toHaveBeenCalled();
      expect(await vfs.exists(`${ROOT_MAIN}/should-not-exist.txt`)).toBe(false);
      expect(await readText(`${ROOT_MAIN}/after-wait.txt`)).toBe('after-wait\n');

      // 3. 验证 runner 层 undoCheckpoint() 与活跃 readwrite exec() 双向串行化（绝不与 finalize() 竞态）
      const seedUndoRace = await runner.exec({ command: 'printf "u1\\n" > race.txt', mode: 'readwrite' });
      expect(seedUndoRace.undoCheckpointId).toBeTruthy();

      // 3A. 活跃 readwrite exec() 持锁期间调用 undoCheckpoint()：必须排队到 exec()+finalize() 完成后再检出冲突
      const rwHoldEntered = Promise.withResolvers<void>();
      const rwHoldRelease = Promise.withResolvers<void>();
      const rwHoldPromise = runner.exec({
        command: 'printf "u2\\n" > race.txt',
        mode: 'readwrite',
        onBeforeWorkspaceWrite: async () => {
          rwHoldEntered.resolve();
          await rwHoldRelease.promise;
        },
      });
      await rwHoldEntered.promise;

      let undoResolvedWhileRwHeld = false;
      const queuedUndoDuringRw = runner.undoCheckpoint(seedUndoRace.undoCheckpointId!).then((res) => {
        undoResolvedWhileRwHeld = true;
        return res;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(undoResolvedWhileRwHeld).toBe(false);

      rwHoldRelease.resolve();
      const [rwHoldRes, undoAfterRw] = await Promise.all([rwHoldPromise, queuedUndoDuringRw]);
      expect(rwHoldRes.undoCheckpointId).toBeTruthy();
      expect(undoAfterRw).toEqual({
        ok: false,
        reason: 'conflict',
        conflicts: [`${ROOT_MAIN}/race.txt`],
      });
      expect(await readText(`${ROOT_MAIN}/race.txt`)).toBe('u2\n');

      // 3B. 活跃 undoCheckpoint() 持锁期间调用 readwrite exec()：必须等 undo 还原完 u1 再拍前置快照写入 u3
      const undoWriteEntered = Promise.withResolvers<void>();
      const undoWriteRelease = Promise.withResolvers<void>();
      const origWriteFile = vfs.writeFile.bind(vfs);
      let interceptedUndoWrite = false;
      const undoWriteSpy = vi.spyOn(vfs, 'writeFile').mockImplementation(async (p, data, opts, check) => {
        if (!interceptedUndoWrite && p === `${ROOT_MAIN}/race.txt`) {
          interceptedUndoWrite = true;
          undoWriteEntered.resolve();
          await undoWriteRelease.promise;
        }
        return origWriteFile(p, data, opts, check);
      });
      let rwAfterUndoPromise: Promise<Awaited<ReturnType<typeof runner.exec>>>;
      let undoHoldPromise: Promise<Awaited<ReturnType<typeof runner.undoCheckpoint>>>;
      try {
        undoHoldPromise = runner.undoCheckpoint(rwHoldRes.undoCheckpointId!);
        await undoWriteEntered.promise;

        rwAfterUndoPromise = runner.exec({
          command: 'printf "u3\\n" > race.txt',
          mode: 'readwrite',
        });
        undoWriteRelease.resolve();
        const [undoHoldRes, rwAfterUndoRes] = await Promise.all([undoHoldPromise, rwAfterUndoPromise]);
        expect(undoHoldRes.ok).toBe(true);
        expect(rwAfterUndoRes.undoCheckpointId).toBeTruthy();
        expect(await readText(`${ROOT_MAIN}/race.txt`)).toBe('u3\n');

        // 撤销 u3 应精确回到 undo 还原出的 u1，而非竞态拍到 u2
        expect((await runner.undoCheckpoint(rwAfterUndoRes.undoCheckpointId!)).ok).toBe(true);
        expect(await readText(`${ROOT_MAIN}/race.txt`)).toBe('u1\n');
      } finally {
        undoWriteRelease.resolve();
        undoWriteSpy.mockRestore();
      }

      // 4. 持锁 readwrite 与排队 readwrite 遭遇并发 runner.reset()：
      //    旧代持锁命令跳过落库（无 undoCheckpointId），新代排队命令拿到全新 /tmp 并正常生成可撤销检查点。
      const resetHoldEntered = Promise.withResolvers<void>();
      const resetHoldRelease = Promise.withResolvers<void>();
      const oldGenPromise = runner.exec({
        command: 'echo stale-tmp > /tmp/stale-reset.txt && echo old-gen > reset-old.txt',
        mode: 'readwrite',
        onBeforeWorkspaceWrite: async () => {
          resetHoldEntered.resolve();
          await resetHoldRelease.promise;
        },
      });
      await resetHoldEntered.promise;

      const newGenPromise = runner.exec({
        command: 'test ! -e /tmp/stale-reset.txt && echo new-gen > reset-new.txt',
        mode: 'readwrite',
      });
      runner.reset();
      resetHoldRelease.resolve();

      const [oldGenRes, newGenRes] = await Promise.all([oldGenPromise, newGenPromise]);
      expect(oldGenRes.exitCode).toBe(0);
      expect(oldGenRes.undoCheckpointId).toBeUndefined();
      expect(newGenRes.exitCode).toBe(0);
      expect(newGenRes.undoCheckpointId).toBeTruthy();
      expect((await runner.undoCheckpoint(newGenRes.undoCheckpointId!)).ok).toBe(true);
      expect(await vfs.exists(`${ROOT_MAIN}/reset-new.txt`)).toBe(false);

      // 5. 排队期间 dispose() 必须立即拒绝等待中的 readwrite 调用并将等待中的 undoCheckpoint 收敛为 not_found
      const disposeSeed = await runner.exec({ command: 'echo seed > dispose-seed.txt', mode: 'readwrite' });
      expect(disposeSeed.undoCheckpointId).toBeTruthy();
      const disposeHolderEntered = Promise.withResolvers<void>();
      const disposeHolderGate = Promise.withResolvers<void>();
      const disposeHolderPromise = runner.exec({
        command: 'echo d > dispose-holder.txt',
        mode: 'readwrite',
        onBeforeWorkspaceWrite: async () => {
          disposeHolderEntered.resolve();
          await disposeHolderGate.promise;
        },
      });
      await disposeHolderEntered.promise;

      const queuedBeforeDispose = runner.exec({
        command: 'echo d2 > dispose-queued.txt',
        mode: 'readwrite',
      });
      const queuedUndoBeforeDispose = runner.undoCheckpoint(disposeSeed.undoCheckpointId!);

      runner.dispose();
      await expect(queuedBeforeDispose).rejects.toMatchObject({ name: 'AbortError' });
      expect(await queuedUndoBeforeDispose).toEqual({ ok: false, reason: 'not_found' });
      disposeHolderGate.resolve();
      await expect(disposeHolderPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(await vfs.exists(`${ROOT_MAIN}/dispose-queued.txt`)).toBe(false);
    } finally {
      runner.dispose();
    }
  });

  it('wires built-in office2txt, pdf2txt, and emit commands with emit priority and security violation upgrades', async () => {
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/sales.xlsx`, new Uint8Array([1, 2, 3]));
    await vfs.writeFile(`${ROOT_MAIN}/paper.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    await vfs.symlink(PROTECTED_MEMORY_FILE, `${ROOT_MAIN}/escape.pdf`);

    const extractOfficeText = vi.fn(async () => '华东区\t100\n华北区\t50\n华东区\t250');
    const extractPdfText = vi.fn(async (_path: string, opts?: { pageRange?: string }) =>
      `## Page 1\nbenchmark ok (${opts?.pageRange ?? 'all'})\n## Page 2\nappendix`,
    );

    const runner = createSessionShellRunner(SID_MAIN, {
      documentExtractor: { extractOfficeText, extractPdfText },
    });
    try {
      // 1. office2txt 与 pdf2txt 在 readonly 下无缝接入管道
      const officePipe = await runner.exec({
        command: 'office2txt sales.xlsx | grep "华东区" | awk -F\'\t\' \'{sum+=$2} END{print sum}\'',
        mode: 'readonly',
      });
      expect(officePipe.exitCode).toBe(0);
      expect(officePipe.stdout.trim()).toBe('350');
      expect(extractOfficeText).toHaveBeenCalledWith(`${ROOT_MAIN}/sales.xlsx`, expect.any(AbortSignal));

      const pdfPipe = await runner.exec({
        command: 'pdf2txt --pages 1-2 paper.pdf | grep "benchmark"',
        mode: 'readonly',
      });
      expect(pdfPipe.exitCode).toBe(0);
      expect(pdfPipe.stdout.trim()).toBe('benchmark ok (1-2)');
      expect(extractPdfText).toHaveBeenCalledWith(
        `${ROOT_MAIN}/paper.pdf`,
        expect.objectContaining({ pageRange: '1-2', signal: expect.any(AbortSignal) }),
      );

      // 2. emit 在 readonly 模式下也可显式置顶 outputFilePath
      const emitReadonly = await runner.exec({
        command: 'emit scores.csv',
        mode: 'readonly',
      });
      expect(emitReadonly.exitCode).toBe(0);
      expect(emitReadonly.stdout).toBe('');
      expect(emitReadonly.outputFilePath).toBe(`${ROOT_MAIN}/scores.csv`);
      expect(emitReadonly.details.outputFilePath).toBe(`${ROOT_MAIN}/scores.csv`);

      // 3. emit 优先级高于自动推断的最后一个写入文件；多次 emit 取最后一个仍存在的文件
      const emitPriority = await runner.exec({
        command: 'echo "a,b" > primary.csv && echo "scratch" > scratch.txt && emit primary.csv',
        mode: 'readwrite',
      });
      expect(emitPriority.exitCode).toBe(0);
      expect(emitPriority.outputFilePath).toBe(`${ROOT_MAIN}/primary.csv`);

      // 若最后一次 emit 的文件随后被删除，则回退到之前仍存在的 emit 文件
      const emitDeleted = await runner.exec({
        command: 'echo "keep" > keep.csv && echo "gone" > gone.csv && emit keep.csv && emit gone.csv && rm gone.csv',
        mode: 'readwrite',
      });
      expect(emitDeleted.exitCode).toBe(0);
      expect(emitDeleted.outputFilePath).toBe(`${ROOT_MAIN}/keep.csv`);

      // 4. 越界或符号链接逃逸即使被 `|| true` 吞掉，也必须无条件升级为 Shell security violation 异常
      await expect(
        runner.exec({ command: 'pdf2txt escape.pdf || true', mode: 'readonly' }),
      ).rejects.toThrow(/security violation \(symlink-escape\)/i);
      await expect(
        runner.exec({ command: `emit "${PROTECTED_MEMORY_FILE}" || true`, mode: 'readonly' }),
      ).rejects.toThrow(/security violation \(protected-path\)/i);

      // 5. emit 后若父目录被替换为指向隐藏目录的符号链接，不得返回该路径（防 TOCTOU）
      await vfs.writeFile(`${ROOT_MAIN}/.secret/report.csv`, 'secret,1\n');
      await vfs.writeFile(`${ROOT_MAIN}/toctou/report.csv`, 'ok,1\n');
      const toctouRes = await runner.exec({
        command: 'emit toctou/report.csv && rm -rf toctou && ln -s .secret toctou',
        mode: 'readwrite',
      });
      expect(toctouRes.exitCode).toBe(0);
      expect(toctouRes.outputFilePath).toBeUndefined();

      // 6. emit 拒绝不支持的扩展名（如 .log / .pdf），且不得屏蔽本次写入的合法产物自动识别
      const unsupportedEmitRes = await runner.exec({
        command: 'echo "a,b" > fallback.csv && echo "raw" > debug.log && (emit debug.log || true)',
        mode: 'readwrite',
      });
      expect(unsupportedEmitRes.exitCode).toBe(0);
      expect(unsupportedEmitRes.stderr).toMatch(/unsupported artifact extension/i);
      expect(unsupportedEmitRes.outputFilePath).toBe(`${ROOT_MAIN}/fallback.csv`);

      const pdfEmitRes = await runner.exec({
        command: 'emit paper.pdf',
        mode: 'readonly',
      });
      expect(pdfEmitRes.exitCode).toBe(1);
      expect(pdfEmitRes.stderr).toMatch(/unsupported artifact extension/i);
      expect(pdfEmitRes.outputFilePath).toBeUndefined();
    } finally {
      runner.dispose();
    }
  });

  it('persists cwd and exported env vars across exec() calls, enforces security filters/caps, handles unset/conditional branches/concurrency, and resets cleanly', async () => {
    await seedWorkspace();
    await vfs.writeFile(`${ROOT_MAIN}/other/deep/leaf.txt`, 'leaf-data\n');
    await vfs.symlink(`${ROOT_MAIN}/sub`, `${ROOT_MAIN}/sym-sub`);

    const runner = createSessionShellRunner(SID_MAIN);
    try {
      expect(runner.getState()).toEqual({
        workspaceRoot: ROOT_MAIN,
        cwd: ROOT_MAIN,
        relativeCwd: '',
        envKeys: [],
      });

      // 1. 持久化 cwd 与 export 变量；未导出局部变量不泄漏；子 shell 与多段管道隔离
      const step1 = await runner.exec({
        command: [
          'cd sub',
          'export REGION=east',
          'export TAG="q4 report"',
          'LOCAL_ONLY=ephemeral',
          '(cd .. && export SUBSHELL_VAR=1 && unset REGION)',
          'export PIPE_VAR=1 | cat',
        ].join(' && '),
        mode: 'readonly',
      });
      expect(step1.exitCode).toBe(0);
      expect(runner.getState()).toEqual({
        workspaceRoot: ROOT_MAIN,
        cwd: `${ROOT_MAIN}/sub`,
        relativeCwd: 'sub',
        envKeys: ['REGION', 'TAG'],
      });

      // 下一次省略 cwd 时自动沿用持久化子目录与导出变量
      const step2 = await runner.exec({
        command: 'printf "%s|%s|%s|%s|%s" "$(pwd)" "$REGION" "$TAG" "${LOCAL_ONLY:-none}" "${SUBSHELL_VAR:-none}"',
        mode: 'readonly',
      });
      expect(step2.exitCode).toBe(0);
      expect(step2.details.cwd).toBe(`${ROOT_MAIN}/sub`);
      expect(step2.stdout).toBe(`${ROOT_MAIN}/sub|east|q4 report|none|none`);

      // 2. 更新已导出变量、unset 与 export -n 同步生效
      await runner.exec({
        command: 'REGION=west && export -n TAG && export EXTRA=42',
        mode: 'readonly',
      });
      expect(runner.getState().envKeys).toEqual(['EXTRA', 'REGION']);
      const step3 = await runner.exec({
        command: 'printf "%s|%s|%s" "$REGION" "${TAG:-unset}" "$EXTRA"',
        mode: 'readonly',
      });
      expect(step3.stdout).toBe('west|unset|42');

      await runner.exec({ command: 'unset EXTRA', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['REGION']);

      // 2B. unset 后再局部赋值不得泄漏；未执行的条件 export -n 不得误删既有持久化变量；declare +x -x 以末尾标志为准
      await runner.exec({ command: 'export TEMP_X=1; unset TEMP_X; TEMP_X=local_only', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['REGION']);

      await runner.exec({ command: 'false && export -n REGION', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['REGION']);

      await runner.exec({ command: 'false && export -n REGION; true', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['REGION']);

      await runner.exec({ command: 'if false; then export -n REGION; fi', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['REGION']);

      await runner.exec({ command: 'declare +x -x FLIP=yes', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['FLIP', 'REGION']);
      await runner.exec({ command: 'declare -x +x FLIP', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['REGION']);

      // 2C. 并发重叠 readonly 执行不得互相覆盖不相交的持久化变量或未变更的 cwd
      await runner.exec({ command: 'cd ..', mode: 'readonly' });
      expect(runner.getState().relativeCwd).toBe('');
      const [slowReadonly, fastMoveAndExport] = await Promise.all([
        runner.exec({ command: 'sleep 0.06 && export SLOW_VAR=s1', mode: 'readonly' }),
        (async () => {
          await new Promise((r) => setTimeout(r, 10));
          return runner.exec({ command: 'cd sub && export FAST_VAR=f1', mode: 'readonly' });
        })(),
      ]);
      expect(slowReadonly.exitCode).toBe(0);
      expect(fastMoveAndExport.exitCode).toBe(0);
      expect(runner.getState().relativeCwd).toBe('sub');
      expect(runner.getState().envKeys).toEqual(['FAST_VAR', 'REGION', 'SLOW_VAR']);

      // 并发慢 readonly 命令完成时不得复活另一条命令已经 unset 的变量
      const [slowObserver, fastUnset] = await Promise.all([
        runner.exec({ command: 'sleep 0.06 && echo "$FAST_VAR"', mode: 'readonly' }),
        (async () => {
          await new Promise((r) => setTimeout(r, 10));
          return runner.exec({ command: 'unset FAST_VAR && unset SLOW_VAR', mode: 'readonly' });
        })(),
      ]);
      expect(slowObserver.exitCode).toBe(0);
      expect(fastUnset.exitCode).toBe(0);
      expect(runner.getState().envKeys).toEqual(['REGION']);

      // 2D. 已持久化变量先 unset 再局部赋值应从持久化表清除
      await runner.exec({ command: 'export DROP_ME=1', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['DROP_ME', 'REGION']);
      await runner.exec({ command: 'unset DROP_ME; DROP_ME=local_again', mode: 'readonly' });
      expect(runner.getState().envKeys).toEqual(['REGION']);

      // 3. 显式传入 cwd 执行不改变目录的命令时不覆盖 persistedCwd；显式 cwd 内执行 cd 时更新 persistedCwd
      const oneShot = await runner.exec({
        command: 'pwd',
        cwd: 'other',
        mode: 'readonly',
      });
      expect(oneShot.stdout.trim()).toBe(`${ROOT_MAIN}/other`);
      expect(runner.getState().relativeCwd).toBe('sub');

      const explicitMove = await runner.exec({
        command: 'cd deep && cat leaf.txt',
        cwd: 'other',
        mode: 'readonly',
      });
      expect(explicitMove.stdout.trim()).toBe('leaf-data');
      expect(runner.getState().relativeCwd).toBe('other/deep');

      // 4. cd /tmp、符号链接目录、直接改写 PWD 均不得污染 persistedCwd
      await runner.exec({ command: 'cd /tmp && pwd', mode: 'readonly' });
      expect(runner.getState().relativeCwd).toBe('other/deep');

      await runner.exec({ command: `cd "${ROOT_MAIN}/sym-sub"`, mode: 'readonly' });
      expect(runner.getState().relativeCwd).toBe('other/deep');

      await runner.exec({ command: `PWD="${ROOT_MAIN}/sub"`, mode: 'readonly' });
      expect(runner.getState().relativeCwd).toBe('other/deep');

      // 5. 禁止持久化受保护/控制类环境变量与原型链敏感键，且不得覆盖 HOME / PWD / TMPDIR
      await runner.exec({
        command: [
          `export HOME="${ROOT_MAIN}/sub"`,
          'export PATH=/evil',
          'export IFS=/',
          'export BASH_ENV=x.sh',
          'export ENV=y.sh',
          'export TMPDIR=/fake',
          'export LD_PRELOAD=bad.so',
          'export DYLD_INSERT_LIBRARIES=bad.dylib',
          'export NODE_OPTIONS=--inspect',
          'export __proto__=polluted',
        ].join(' && '),
        mode: 'readonly',
      });
      expect(runner.getState().envKeys).toEqual(['REGION']);
      const coreCheck = await runner.exec({
        command: 'printf "%s|%s|%s|%s" "$HOME" "$TMPDIR" "${LD_PRELOAD:-none}" "$REGION"',
        mode: 'readonly',
      });
      expect(coreCheck.stdout).toBe(`${ROOT_MAIN}|/tmp|none|west`);

      // 6. persistedCwd 被外部删除后静默回退至 workspaceRoot
      await removeTreeSafely(`${ROOT_MAIN}/other/deep`);
      const afterDelete = await runner.exec({ command: 'pwd', mode: 'readonly' });
      expect(afterDelete.exitCode).toBe(0);
      expect(afterDelete.stdout.trim()).toBe(ROOT_MAIN);
      expect(afterDelete.details.cwd).toBe(ROOT_MAIN);
      expect(runner.getState().relativeCwd).toBe('');

      // 7. 数量上限（64 个）与总 UTF-8 字节上限（32 KiB）硬约束
      const exportMany = Array.from({ length: 75 }, (_, i) => `export V_${i}=val_${i}`).join('; ');
      await runner.exec({ command: exportMany, mode: 'readonly' });
      expect(runner.getState().envKeys.length).toBeLessThanOrEqual(64);

      runner.reset();
      expect(runner.getState()).toEqual({
        workspaceRoot: ROOT_MAIN,
        cwd: ROOT_MAIN,
        relativeCwd: '',
        envKeys: [],
      });

      await runner.exec({
        command: [
          'export BIG1="$(printf \'%20480s\' \'\' | tr \' \' x)"',
          'export BIG2="$(printf \'%20480s\' \'\' | tr \' \' y)"',
          'export SMALL=ok',
        ].join(' && '),
        mode: 'readonly',
      });
      // BIG1 (20 KiB) 命中预算内；BIG2 (+20 KiB > 32 KiB) 被跳过；SMALL 仍可保留
      expect(runner.getState().envKeys).toEqual(['BIG1', 'SMALL']);

      // 8. 中止、超时与安全违例均不得提交 cwd 或 export 变更
      const abortCtrl = new AbortController();
      const abortTimer = setTimeout(() => abortCtrl.abort(), 25);
      try {
        await expect(
          runner.exec({
            command: 'cd sub && export ABORTED_VAR=1 && sleep 10',
            mode: 'readonly',
            signal: abortCtrl.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        clearTimeout(abortTimer);
      }
      expect(runner.getState().relativeCwd).toBe('');
      expect(runner.getState().envKeys).not.toContain('ABORTED_VAR');

      await expect(
        runner.exec({
          command: 'cd sub && export VIOLATED_VAR=1 && echo x > illegal.txt',
          mode: 'readonly',
        }),
      ).rejects.toThrow(/security violation/i);
      expect(runner.getState().relativeCwd).toBe('');
      expect(runner.getState().envKeys).not.toContain('VIOLATED_VAR');

      // 9. runner.reset() 重置 cwd、env、/tmp 与 undoStore，同时保留持久化工作区文件
      await runner.exec({
        command: 'cd sub && export KEEP_BEFORE_RESET=1 && echo tmp > /tmp/reset-check.txt && echo persisted > keep-file.txt',
        mode: 'readwrite',
      });
      expect(runner.getState().relativeCwd).toBe('sub');
      expect(runner.getState().envKeys).toContain('KEEP_BEFORE_RESET');

      runner.reset();
      expect(runner.getState()).toEqual({
        workspaceRoot: ROOT_MAIN,
        cwd: ROOT_MAIN,
        relativeCwd: '',
        envKeys: [],
      });
      const postReset = await runner.exec({
        command: 'printf "%s|%s|%s" "$(pwd)" "${KEEP_BEFORE_RESET:-gone}" "$(test -e /tmp/reset-check.txt && echo yes || echo no)"',
        mode: 'readonly',
      });
      expect(postReset.stdout).toBe(`${ROOT_MAIN}|gone|no`);
      expect(await readText(`${ROOT_MAIN}/sub/keep-file.txt`)).toBe('persisted\n');
    } finally {
      runner.dispose();
    }
  });

  it('commits persistedCwd and persistedEnv atomically after undo finalize and revalidates persistedCwd on undoCheckpoint', async () => {
    await seedWorkspace();
    const runner = createSessionShellRunner(SID_MAIN);
    try {
      // 1. 若在后置 validateRealWorkspaceDir / undo finalize 阶段被 AbortSignal 中止，
      //    persistedCwd 与 persistedEnv 均不得发生部分提交
      const abortCtrl = new AbortController();
      const origLstat = vfs.lstat.bind(vfs);
      let abortedDuringFinalize = false;
      const lstatSpy = vi.spyOn(vfs, 'lstat').mockImplementation(async (targetPath: string) => {
        const res = await origLstat(targetPath);
        if (!abortedDuringFinalize && targetPath === `${ROOT_MAIN}/sub/atomic-touch.txt`) {
          // undoRecording.finalize() 扫描变更文件时会 lstat 目标路径；在此触发中止
          abortedDuringFinalize = true;
          abortCtrl.abort(new Error('abort-during-finalize'));
        }
        return res;
      });
      try {
        await expect(
          runner.exec({
            command: 'cd sub && export ATOMIC_VAR=1 && echo x > atomic-touch.txt',
            mode: 'readwrite',
            signal: abortCtrl.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError', message: 'abort-during-finalize' });
      } finally {
        lstatSpy.mockRestore();
      }
      expect(abortedDuringFinalize).toBe(true);
      expect(runner.getState()).toEqual({
        workspaceRoot: ROOT_MAIN,
        cwd: ROOT_MAIN,
        relativeCwd: '',
        envKeys: [],
      });

      // 2. undoCheckpoint 撤销并删除当前 persistedCwd 目录时，须在写锁内立即将 persistedCwd 重置回 workspaceRoot
      const mkRes = await runner.exec({
        command: 'mkdir -p ephemeral_dir && echo hi > ephemeral_dir/a.txt && cd ephemeral_dir',
        mode: 'readwrite',
      });
      expect(mkRes.exitCode).toBe(0);
      expect(mkRes.undoCheckpointId).toBeDefined();
      expect(runner.getState().relativeCwd).toBe('ephemeral_dir');

      const undoRes = await runner.undoCheckpoint(mkRes.undoCheckpointId!);
      expect(undoRes.ok).toBe(true);
      expect(runner.getState().cwd).toBe(ROOT_MAIN);
      expect(runner.getState().relativeCwd).toBe('');

      // 3. 若 undoCheckpoint 把目录还原为同名普通文件，同样立即重置 persistedCwd
      await vfs.writeFile(`${ROOT_MAIN}/was_file`, 'file-body\n');
      const replaceRes = await runner.exec({
        command: 'rm was_file && mkdir was_file && echo ok > was_file/child.txt && cd was_file',
        mode: 'readwrite',
      });
      expect(replaceRes.exitCode).toBe(0);
      expect(replaceRes.undoCheckpointId).toBeDefined();
      expect(runner.getState().relativeCwd).toBe('was_file');

      const undoReplace = await runner.undoCheckpoint(replaceRes.undoCheckpointId!);
      expect(undoReplace.ok).toBe(true);
      expect(runner.getState().cwd).toBe(ROOT_MAIN);
      expect(runner.getState().relativeCwd).toBe('');
      expect(await readText(`${ROOT_MAIN}/was_file`)).toBe('file-body\n');
    } finally {
      runner.dispose();
    }
  });
});
