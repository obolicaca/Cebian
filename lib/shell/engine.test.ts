import { InMemoryFs, type IFileSystem } from 'just-bash/browser';
import { describe, expect, it } from 'vitest';
import {
  createShellEngine,
  getAvailableShellCommands,
  parseShellAst,
  type ShellEngineOptions,
} from '@/lib/shell/engine';
import { gzipSync } from '@/lib/shims/node-zlib';

const SAMPLE_FILES = {
  '/work/logs.txt': [
    '2026-01-01 INFO boot ok',
    '2026-01-01 ERROR db timeout',
    '2026-01-02 WARN cache miss',
    '2026-01-02 ERROR auth failed',
    '2026-01-02 ERROR db timeout',
  ].join('\n') + '\n',
  '/work/items.json': JSON.stringify({
    items: [
      { id: 2, name: 'beta', score: 80 },
      { id: 1, name: 'alpha', score: 95 },
      { id: 3, name: 'gamma', score: 70 },
    ],
  }),
  '/work/scores.csv': 'name,team,score\nalice,core,90\nbob,ui,75\ncarol,core,95\n',
  '/work/v1.txt': 'line1\nold-value\nline3\n',
  '/work/v2.txt': 'line1\nnew-value\nline3\n',
};

describe('shell engine (just-bash/browser)', () => {
  it('executes core text, JSON, diff, and multi-stage pipeline commands', async () => {
    const bash = createShellEngine({ files: SAMPLE_FILES, cwd: '/work' });

    const grepHit = await bash.exec('grep ERROR logs.txt | cut -d" " -f3- | sort | uniq -c | sort -rn');
    expect(grepHit.exitCode).toBe(0);
    expect(grepHit.stdout.trim().split('\n').map((line) => line.trim())).toEqual([
      '2 db timeout',
      '1 auth failed',
    ]);

    // grep 未命中返回退出码 1，不应抛异常
    const grepMiss = await bash.exec('grep NON_EXISTENT logs.txt');
    expect(grepMiss.exitCode).toBe(1);
    expect(grepMiss.stdout).toBe('');

    const rg = await bash.exec('rg -n "ERROR|WARN" logs.txt');
    expect(rg.exitCode).toBe(0);
    expect(rg.stdout).toContain('2:2026-01-01 ERROR db timeout');
    expect(rg.stdout).toContain('3:2026-01-02 WARN cache miss');

    const jq = await bash.exec(`jq -r '.items | sort_by(.id) | map(.name) | join(",")' items.json`);
    expect(jq.exitCode).toBe(0);
    expect(jq.stdout).toBe('alpha,beta,gamma\n');

    const awk = await bash.exec("awk -F, 'NR>1 && $2==\"core\" { sum += $3 } END { print sum }' scores.csv");
    expect(awk.exitCode).toBe(0);
    expect(awk.stdout).toBe('185\n');

    const sed = await bash.exec("sed 's/old-value/updated/g' v1.txt | sort");
    expect(sed.exitCode).toBe(0);
    expect(sed.stdout).toBe('line1\nline3\nupdated\n');

    const diffChanged = await bash.exec('diff -u v1.txt v2.txt');
    expect(diffChanged.exitCode).toBe(1);
    expect(diffChanged.stdout).toContain('-old-value');
    expect(diffChanged.stdout).toContain('+new-value');

    const diffSame = await bash.exec('diff -u v1.txt v1.txt');
    expect(diffSame.exitCode).toBe(0);
    expect(diffSame.stdout).toBe('');
  });

  it('supports redirections, command substitution, and control flow loops', async () => {
    const bash = createShellEngine({ files: SAMPLE_FILES, cwd: '/work' });

    const script = [
      'count=$(grep -c ERROR logs.txt)',
      'echo "errors=$count" > summary.txt',
      'for f in v1.txt v2.txt; do',
      '  if grep -q new-value "$f"; then',
      '    echo "hit:$f" >> summary.txt',
      '  fi',
      'done',
      'cat missing.txt 2> err.txt || true',
      'wc -l < summary.txt',
    ].join('\n');

    const run = await bash.exec(script);
    expect(run.exitCode).toBe(0);
    expect(run.stdout.trim()).toBe('2');
    expect(await bash.readFile('/work/summary.txt')).toBe('errors=3\nhit:v2.txt\n');
    expect(await bash.readFile('/work/err.txt')).toContain('missing.txt');
  });

  it('runs gzip/gunzip/zcat/rg -z via node:zlib shim and blocks sneaky multi-member zip bombs', async () => {
    const bash = createShellEngine({ files: SAMPLE_FILES, cwd: '/work' });

    const pipeline = await bash.exec('cat logs.txt | gzip -9 | gunzip | wc -l');
    expect(pipeline.exitCode).toBe(0);
    expect(pipeline.stdout.trim()).toBe('5');

    const fastLevel = await bash.exec('cat logs.txt | gzip -1 | gunzip | head -n 1');
    expect(fastLevel.exitCode).toBe(0);
    expect(fastLevel.stdout).toBe('2026-01-01 INFO boot ok\n');

    const fileRoundTrip = await bash.exec('gzip -k v1.txt && zcat v1.txt.gz && rg -z old-value v1.txt.gz');
    expect(fileRoundTrip.exitCode).toBe(0);
    expect(fileRoundTrip.stdout).toContain('old-value');

    // 破坏格式输入应返回非 0 退出码而非未捕获崩溃
    const badGzip = await bash.exec('printf "not-gzip" | gunzip');
    expect(badGzip.exitCode).toBe(1);
    expect(badGzip.stderr).toContain('not in gzip format');

    // 验证浏览器环境无全局 Buffer 时 gzip/gunzip 管道仍能正常工作
    const originalBuffer = globalThis.Buffer;
    try {
      Reflect.deleteProperty(globalThis, 'Buffer');
      const noBufferRun = await bash.exec('printf "hello-sw\\n" | gzip | gunzip');
      expect(noBufferRun.stderr).toBe('');
      expect(noBufferRun.exitCode).toBe(0);
      expect(noBufferRun.stdout).toBe('hello-sw\n');
    } finally {
      globalThis.Buffer = originalBuffer;
    }

    // 构造末成员 ISIZE 极小（10 字节）的多成员压缩炸弹：绕过 just-bash 尾部 ISIZE 预检，
    // 直接验证 node:zlib shim 的流式 maxOutputLength 在 rg -z / gunzip / zcat 全链路优雅拦停
    const member1 = gzipSync(new Uint8Array(512 * 1024));
    const member2 = gzipSync('tail-small');
    const sneakyBomb = new Uint8Array(member1.byteLength + member2.byteLength);
    sneakyBomb.set(member1, 0);
    sneakyBomb.set(member2, member1.byteLength);

    const bounded = createShellEngine({
      cwd: '/work',
      executionLimits: { maxOutputSize: 4096 },
    });
    await bounded.fs.writeFile('/work/sneaky.gz', sneakyBomb);

    const rgBomb = await bounded.exec('rg -z tail-small sneaky.gz');
    expect(rgBomb.exitCode).toBe(1);
    expect(rgBomb.stdout).toBe('');

    const gunzipFileBomb = await bounded.exec('gunzip -c sneaky.gz');
    expect(gunzipFileBomb.exitCode).toBe(1);
    expect(gunzipFileBomb.stderr).toContain('Cannot create a Buffer larger than 4096 bytes');

    const zcatBomb = await bounded.exec('zcat sneaky.gz');
    expect(zcatBomb.exitCode).toBe(1);
    expect(zcatBomb.stderr).toContain('Cannot create a Buffer larger than 4096 bytes');

    const gunzipStdinBomb = await bounded.exec('cat sneaky.gz | gunzip');
    expect(gunzipStdinBomb.exitCode).toBe(1);
    expect(gunzipStdinBomb.stderr).toContain('Cannot create a Buffer larger than 4096 bytes');

    // 验证 gzip 压缩输出超过 maxOutputSize 时返回退出码 1 而非未捕获异常
    const tinyOutput = createShellEngine({
      cwd: '/work',
      executionLimits: { maxOutputSize: 50, maxStringLength: 100_000 },
    });
    let highEntropy = '';
    for (let i = 0; i < 500; i++) highEntropy += String.fromCharCode(33 + ((i * 73 + i * i * 17) % 90));
    const gzipOverflow = await tinyOutput.exec('gzip', { stdin: highEntropy });
    expect(gzipOverflow.exitCode).toBe(1);
    expect(gzipOverflow.stderr).toContain('Cannot create a Buffer larger than 50 bytes');
  });

  it('parses shell commands into AST via Bash.transform() without retaining error state', () => {
    const parsed = parseShellAst('cat logs.txt | grep ERROR > errors.txt && wc -l errors.txt');
    expect(parsed.ast.type).toBe('Script');
    expect(parsed.ast.statements.length).toBeGreaterThan(0);
    expect(parsed.script).toContain('grep');

    const complex = parseShellAst('x=$(echo hi); cat <<EOF\n  body\nEOF\neval "echo $x"');
    expect(complex.ast.type).toBe('Script');
    expect(complex.ast.statements).toHaveLength(3);

    const empty = parseShellAst('# comment only\n   ');
    expect(empty.ast.type).toBe('Script');
    expect(empty.ast.statements).toHaveLength(0);

    // 语法错误与超长源码异常后，单例解析器仍保持无状态可用
    expect(() => parseShellAst('if then fi ;;;')).toThrow();
    expect(parseShellAst('echo after-syntax-error').ast.statements).toHaveLength(1);

    expect(() => parseShellAst('a'.repeat(8 * 1024 * 1024 + 1))).toThrow();
    expect(parseShellAst('echo after-oversize').ast.statements).toHaveLength(1);
  });

  it('accepts an injected async-only IFileSystem seam for VfsAdapter integration', async () => {
    const backing = new InMemoryFs({ '/workspaces/s1/note.txt': 'alpha\nbeta\n' });
    // 仅暴露异步 IFileSystem 方法（无 writeFileSync），模拟后续 VfsAdapter 接入形态
    const asyncFs: IFileSystem = {
      readFile: (path, options) => backing.readFile(path, options),
      readFileBuffer: (path) => backing.readFileBuffer(path),
      writeFile: (path, content, options) => backing.writeFile(path, content, options),
      appendFile: (path, content, options) => backing.appendFile(path, content, options),
      exists: (path) => backing.exists(path),
      stat: (path) => backing.stat(path),
      mkdir: (path, options) => backing.mkdir(path, options),
      readdir: (path) => backing.readdir(path),
      rm: (path, options) => backing.rm(path, options),
      cp: (src, dest, options) => backing.cp(src, dest, options),
      mv: (src, dest) => backing.mv(src, dest),
      resolvePath: (base, path) => backing.resolvePath(base, path),
      getAllPaths: () => backing.getAllPaths(),
      chmod: (path, mode) => backing.chmod(path, mode),
      symlink: (target, linkPath) => backing.symlink(target, linkPath),
      link: (existingPath, newPath) => backing.link(existingPath, newPath),
      readlink: (path) => backing.readlink(path),
      lstat: (path) => backing.lstat(path),
      realpath: (path) => backing.realpath(path),
      utimes: (path, atime, mtime) => backing.utimes(path, atime, mtime),
    };

    const bash = createShellEngine({ fs: asyncFs, cwd: '/workspaces/s1' });
    const run = await bash.exec('grep beta note.txt > out.txt && cat out.txt');
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toBe('beta\n');
    expect(await backing.readFile('/workspaces/s1/out.txt')).toBe('beta\n');
  });

  it('terminates runaway bash and awk loops deterministically under hardened executionLimits', async () => {
    const bash = createShellEngine({ cwd: '/work' });

    const infiniteLoop = await bash.exec('while true; do :; done');
    expect(infiniteLoop.exitCode).toBe(126);
    expect(infiniteLoop.stderr).toMatch(/too many|limit exceeded/i);

    const infiniteAwk = await bash.exec("awk 'BEGIN { while (1) {} }'");
    expect(infiniteAwk.exitCode).toBe(126);
    expect(infiniteAwk.stderr).toMatch(/limit|iteration/i);

    const tighter = createShellEngine({
      cwd: '/work',
      executionLimits: { maxLoopIterations: 5 },
    });
    const bounded = await tighter.exec('i=0; while [ $i -lt 20 ]; do i=$((i+1)); done');
    expect(bounded.exitCode).toBe(126);
  });

  it('honors AbortSignal for both pre-aborted and in-flight commands', async () => {
    const bash = createShellEngine({ files: SAMPLE_FILES, cwd: '/work' });

    const preAborted = new AbortController();
    preAborted.abort();
    const skipped = await bash.exec('echo should-not-write > marker.txt', {
      signal: preAborted.signal,
    });
    expect(skipped.exitCode).toBe(124);
    expect(skipped.stderr).toContain('execution aborted');
    expect(await bash.fs.exists('/work/marker.txt')).toBe(false);

    const liveController = new AbortController();
    const timer = setTimeout(() => liveController.abort(), 30);
    const start = Date.now();
    try {
      const aborted = await bash.exec('sleep 10', { signal: liveController.signal });
      const elapsed = Date.now() - start;
      expect(aborted.exitCode).toBe(124);
      expect(aborted.stderr).toContain('execution aborted');
      expect(elapsed).toBeLessThan(2000);
    } finally {
      clearTimeout(timer);
    }
  });

  it('keeps networking, python, js-exec, Node-only commands, and headless DOM commands strictly disabled', async () => {
    // 即使调用方绕过 TypeScript 类型传入危险开关，引擎仍强制关闭离线外的一切能力
    const untrustedOptions = {
      cwd: '/work',
      network: { dangerouslyAllowFullInternetAccess: true },
      python: true,
      javascript: true,
    } as unknown as ShellEngineOptions;
    const bash = createShellEngine(untrustedOptions);

    for (const cmd of ['curl https://example.com', 'wget https://example.com', 'python3 -c "print(1)"', 'node -e "1"', 'js-exec "1"']) {
      const res = await bash.exec(cmd);
      expect(res.exitCode).toBe(127);
    }

    // just-bash@3.6.4/browser 显式排除了 Node 专属的 yq/xan/tar/sqlite3，确保返回退出码 127 且不崩溃
    for (const excluded of ['yq .', 'xan --help', 'tar --help', 'sqlite3 --help']) {
      const res = await bash.exec(excluded);
      expect(res.exitCode).toBe(127);
      expect(res.stderr).toContain('not available in browser environments');
    }

    // 无 DOM 解析器（如 Chrome MV3 Service Worker）时剔除 html-to-markdown，避免运行时抛出 document is not defined
    const headlessHtml = await bash.exec('echo "<h1>hi</h1>" | html-to-markdown');
    expect(headlessHtml.exitCode).toBe(127);
    expect(headlessHtml.stderr).not.toContain('document is not defined');

    const available = getAvailableShellCommands();
    expect(available).toContain('grep');
    expect(available).toContain('rg');
    expect(available).toContain('jq');
    expect(available).toContain('awk');
    expect(available).toContain('sed');
    expect(available).toContain('diff');
    expect(available).toContain('sort');
    expect(available).toContain('gzip');
    expect(available).toContain('gunzip');
    expect(available).not.toContain('curl');
    expect(available).not.toContain('yq');
    expect(available).not.toContain('xan');
    expect(available).not.toContain('tar');
    expect(available).not.toContain('html-to-markdown');

    // 当运行环境具备 window.DOMParser（Firefox MV2 / VFS 页面）时，清单重新包含 html-to-markdown
    const originalWindow = globalThis.window;
    try {
      Object.defineProperty(globalThis, 'window', {
        value: { DOMParser: class FakeDOMParser {} },
        configurable: true,
        writable: true,
      });
      expect(getAvailableShellCommands()).toContain('html-to-markdown');
    } finally {
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
    }
  });
});
