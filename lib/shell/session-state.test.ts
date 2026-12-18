import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import {
  analyzeShellStateChanges,
  computeRelativeCwd,
  isAllowedPersistedEnvKey,
  reconcilePersistedEnv,
  sanitizePersistedEnv,
  validateRealWorkspaceDir,
} from '@/lib/shell/session-state';

const SID = '88888888-8888-4888-8888-888888888881';
const ROOT = workspaceRootForSession(SID);

async function removeTreeSafely(targetPath: string): Promise<void> {
  let st;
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

describe('lib/shell/session-state', () => {
  beforeEach(async () => {
    await vfs.writeFile(`${ROOT}/sub/nested/file.txt`, 'ok\n');
    await vfs.writeFile(`${ROOT}/regular.txt`, 'plain\n');
    await vfs.symlink(`${ROOT}/sub`, `${ROOT}/sym-sub`);
  });

  afterEach(async () => {
    await removeTreeSafely(ROOT);
  });

  it('filters blocked control env keys, prototype keys, prefixes, invalid names, and enforces 64-var / 32 KiB limits', () => {
    for (const allowed of ['REGION', 'APP_ENV', '_custom_1', 'fooBar']) {
      expect(isAllowedPersistedEnvKey(allowed), allowed).toBe(true);
    }

    for (const blocked of [
      'HOME',
      'CDPATH',
      'PATH',
      'PWD',
      'OLDPWD',
      'IFS',
      'ENV',
      'BASH_ENV',
      'SHELLOPTS',
      'BASHOPTS',
      'PS1',
      'PS2',
      'PS4',
      'PROMPT_COMMAND',
      'TMPDIR',
      'USER',
      'SHELL',
      '_',
      'SHLVL',
      'RANDOM',
      'LINENO',
      'SECONDS',
      '__proto__',
      'constructor',
      'prototype',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'NODE_OPTIONS',
      '1BAD',
      'BAD-NAME',
      '',
      'A\0B',
    ]) {
      expect(isAllowedPersistedEnvKey(blocked), blocked).toBe(false);
    }

    const many: Record<string, string> = {
      PATH: '/evil',
      LD_PRELOAD: 'bad.so',
      __proto__: 'polluted',
    };
    for (let i = 0; i < 70; i++) {
      many[`K_${i}`] = `v_${i}`;
    }
    const sanitizedCount = sanitizePersistedEnv(many);
    expect(Object.keys(sanitizedCount)).toHaveLength(64);
    expect(sanitizedCount.PATH).toBeUndefined();
    expect(sanitizedCount.LD_PRELOAD).toBeUndefined();

    // 32 KiB UTF-8 字节预算（含多字节 UTF-8 字符）
    const bigMultiByte = '中'.repeat(7000); // 21,000 UTF-8 bytes
    const sanitizedBytes = sanitizePersistedEnv({
      FIRST: bigMultiByte,
      SECOND: bigMultiByte,
      SMALL: 'ok',
    });
    expect(Object.keys(sanitizedBytes)).toEqual(['FIRST', 'SMALL']);
  });

  it('validates real workspace directories and computes relative cwd safely', async () => {
    expect(computeRelativeCwd(ROOT, ROOT)).toBe('');
    expect(computeRelativeCwd(ROOT, `${ROOT}/sub/nested`)).toBe('sub/nested');
    expect(computeRelativeCwd(ROOT, '/tmp')).toBe('');
    expect(computeRelativeCwd(ROOT, '/home/user/.cebian/skills')).toBe('/home/user/.cebian/skills');

    expect(await validateRealWorkspaceDir(ROOT, ROOT)).toBe(ROOT);
    expect(await validateRealWorkspaceDir(ROOT, `${ROOT}/sub/nested`)).toBe(`${ROOT}/sub/nested`);

    // 尚未落盘的工作区根目录视作合法虚拟根目录
    const freshRoot = workspaceRootForSession('99999999-9999-4999-8999-999999999991');
    expect(await validateRealWorkspaceDir(freshRoot, freshRoot)).toBe(freshRoot);
    expect(await validateRealWorkspaceDir(freshRoot, `${freshRoot}/missing`)).toBeNull();

    for (const invalid of [
      '',
      '/tmp',
      `${ROOT}/regular.txt`,
      `${ROOT}/sym-sub`,
      `${ROOT}/sym-sub/nested`,
      `${ROOT}/missing`,
      `${ROOT}/sub/../../etc`,
      `${ROOT}/__proto__`,
      `${ROOT}/bad\0dir`,
      `${ROOT}/\ud800`,
    ]) {
      expect(await validateRealWorkspaceDir(ROOT, invalid), invalid).toBeNull();
    }
  });

  it('keeps andChain export/unexport strictly separate from unconditional sets and resolves precedence by exitCode === 0', () => {
    // 1. export A=1; false && export -n A -> exitCode=1 时 A 必须保留导出；exitCode=0 时取消导出
    const a1 = analyzeShellStateChanges('export A=1; false && export -n A');
    expect(a1.exported.has('A')).toBe(true);
    expect(a1.unexported.has('A')).toBe(false);
    expect(a1.andChainUnexported.has('A')).toBe(true);

    expect(
      reconcilePersistedEnv({}, {}, { A: '1' }, {}, a1, 1),
    ).toEqual({ A: '1' });
    expect(
      reconcilePersistedEnv({}, {}, { A: '1' }, {}, a1, 0),
    ).toEqual({});

    // 2. export -n REGION; false && export REGION=2 -> exitCode=1 时 REGION 必须移除；exitCode=0 时导出新值
    const a2 = analyzeShellStateChanges('export -n REGION; false && export REGION=2');
    expect(a2.unexported.has('REGION')).toBe(true);
    expect(a2.exported.has('REGION')).toBe(false);
    expect(a2.andChainExported.has('REGION')).toBe(true);

    expect(
      reconcilePersistedEnv({ REGION: 'east' }, { REGION: 'east' }, { REGION: 'east' }, { REGION: 'east' }, a2, 1),
    ).toEqual({});
    expect(
      reconcilePersistedEnv({ REGION: 'east' }, { REGION: 'east' }, { REGION: '2' }, { REGION: 'east' }, a2, 0),
    ).toEqual({ REGION: '2' });

    // 3. 同一 andChain 内部顺序：后发生的动作胜出
    const a3 = analyzeShellStateChanges('true && export A=1 && export -n A');
    expect(a3.andChainExported.has('A')).toBe(false);
    expect(a3.andChainUnexported.has('A')).toBe(true);
    expect(reconcilePersistedEnv({}, {}, { A: '1' }, {}, a3, 0)).toEqual({});

    const a4 = analyzeShellStateChanges('true && export -n A && export A=1');
    expect(a4.andChainUnexported.has('A')).toBe(false);
    expect(a4.andChainExported.has('A')).toBe(true);
    expect(reconcilePersistedEnv({ A: '0' }, { A: '0' }, { A: '1' }, { A: '0' }, a4, 0)).toEqual({ A: '1' });

    // 4. 含 `||`、外层 Group/函数后接 `; true`、取反 `!` 或后台 `&` 时，`exitCode === 0` 不能证明 `&&` 右支已执行
    const orFallbackExport = analyzeShellStateChanges('LOCAL=secret; false && export LOCAL || true');
    expect(orFallbackExport.andChainExported.has('LOCAL')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, orFallbackExport, 0)).toEqual({});

    const orFallbackUnexport = analyzeShellStateChanges('export A=1; false && export -n A || true');
    expect(orFallbackUnexport.andChainUnexported.has('A')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { A: '1' }, {}, orFallbackUnexport, 0)).toEqual({ A: '1' });

    const groupNonTailExport = analyzeShellStateChanges('LOCAL=secret; { false && export LOCAL; }; true');
    expect(groupNonTailExport.andChainExported.has('LOCAL')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, groupNonTailExport, 0)).toEqual({});

    const groupNonTailUnexport = analyzeShellStateChanges('export A=1; { false && export -n A; }; true');
    expect(groupNonTailUnexport.andChainUnexported.has('A')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { A: '1' }, {}, groupNonTailUnexport, 0)).toEqual({ A: '1' });

    const fnNonTailExport = analyzeShellStateChanges('f() { false && export LOCAL; }; LOCAL=secret; f; true');
    expect(fnNonTailExport.andChainExported.has('LOCAL')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, fnNonTailExport, 0)).toEqual({});

    const negatedGroupExport = analyzeShellStateChanges('LOCAL=secret; ! { false && export LOCAL; }');
    expect(negatedGroupExport.andChainExported.has('LOCAL')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, negatedGroupExport, 0)).toEqual({});

    const bgSubshell = analyzeShellStateChanges('export BG_VAR=1 &');
    expect(bgSubshell.exported.has('BG_VAR')).toBe(false);
    expect(bgSubshell.mutatedPwdDirectly).toBe(false);
  });

  it('gates allexport on unconditional execution and blocks conditional-only export from leaking locally assigned variables', () => {
    // 1. LOCAL=secret; if false; then export LOCAL; fi
    const c1 = analyzeShellStateChanges('LOCAL=secret; if false; then export LOCAL; fi');
    expect(c1.locallyAssigned.has('LOCAL')).toBe(true);
    expect(c1.exported.has('LOCAL')).toBe(false);
    expect(c1.conditionalExported.has('LOCAL')).toBe(true);
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, c1, 0)).toEqual({});

    // 2. LOCAL=secret; if false; then export LOCAL=other; fi
    const c2 = analyzeShellStateChanges('LOCAL=secret; if false; then export LOCAL=other; fi');
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, c2, 0)).toEqual({});

    // 3. LOCAL=secret; false && export LOCAL (exitCode=1) 与 LOCAL=secret; false && export LOCAL; true (exitCode=0)
    const c3 = analyzeShellStateChanges('LOCAL=secret; false && export LOCAL');
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, c3, 1)).toEqual({});
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, c3, 0)).toEqual({ LOCAL: 'secret' });

    const c3b = analyzeShellStateChanges('LOCAL=secret; false && export LOCAL; true');
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, c3b, 0)).toEqual({});

    // 4. 其他非导出局部赋值途径（declare / readonly / read / printf -v / getopts）+ 未执行条件 export
    for (const cmd of [
      'declare LOCAL=secret; if false; then export LOCAL; fi',
      'readonly LOCAL=secret; if false; then export LOCAL; fi',
      'read LOCAL <<< secret; if false; then export LOCAL; fi',
      'printf -v LOCAL secret; if false; then export LOCAL; fi',
      'getopts a LOCAL -a; if false; then export LOCAL; fi',
      'for LOCAL in secret; do :; done; if false; then export LOCAL; fi',
    ]) {
      const analysis = analyzeShellStateChanges(cmd);
      expect(analysis.locallyAssigned.has('LOCAL'), cmd).toBe(true);
      expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, analysis, 0), cmd).toEqual({});
    }

    // 5. 无局部赋值时的纯条件 export：分支真正执行（值落入 execEnv）则保留，未执行（不在 execEnv）则不持久化
    const condOnly = analyzeShellStateChanges('if true; then export COND_OK=yes; fi');
    expect(reconcilePersistedEnv({}, {}, { COND_OK: 'yes' }, {}, condOnly, 0)).toEqual({ COND_OK: 'yes' });
    expect(reconcilePersistedEnv({}, {}, {}, {}, condOnly, 0)).toEqual({});

    // 6. 无条件 export 仍可导出先前局部赋值的变量
    const uncondExport = analyzeShellStateChanges('LOCAL=secret; export LOCAL');
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, uncondExport, 0)).toEqual({ LOCAL: 'secret' });

    // 7. if false; then set -a; fi; LOCAL=secret 以及位置参数形式的 set - -a / set foo -a 均不得开启 allexport
    const condAllexport = analyzeShellStateChanges('if false; then set -a; fi; LOCAL=secret');
    expect(condAllexport.exported.has('LOCAL')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, condAllexport, 0)).toEqual({});

    const andChainAllexport = analyzeShellStateChanges('false && set -a; LOCAL=secret');
    expect(andChainAllexport.exported.has('LOCAL')).toBe(false);
    expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, andChainAllexport, 0)).toEqual({});

    for (const nonOptionSet of [
      'set - -a; LOCAL=secret',
      'set foo -a; LOCAL=secret',
      'set "$x" -a; LOCAL=secret',
    ]) {
      const analysis = analyzeShellStateChanges(nonOptionSet);
      expect(analysis.exported.has('LOCAL'), nonOptionSet).toBe(false);
      expect(reconcilePersistedEnv({}, {}, { LOCAL: 'secret' }, {}, analysis, 0), nonOptionSet).toEqual({});
    }

    // 无条件 set -a / set +a 与 set -o / +o allexport 仍正常工作
    const uncondAllexport = analyzeShellStateChanges('set -a; EXP=1; set +a; LOC=2');
    expect(reconcilePersistedEnv({}, {}, { EXP: '1', LOC: '2' }, {}, uncondAllexport, 0)).toEqual({ EXP: '1' });

    const longAllexport = analyzeShellStateChanges('set -o allexport; EXP=1; if false; then set +o allexport; fi; EXP2=2; set +o allexport; LOC=3');
    expect(reconcilePersistedEnv({}, {}, { EXP: '1', EXP2: '2', LOC: '3' }, {}, longAllexport, 0)).toEqual({
      EXP: '1',
      EXP2: '2',
    });
  });

  it('tracks readonly, local, getopts, eval/source/., dynamic commands, and dynamic var names for mutatedPwdDirectly', () => {
    const pwdMutatingCases = [
      'PWD=/tmp',
      'export PWD=/tmp',
      'export -p "$v"',
      'declare PWD=/tmp',
      'readonly PWD=/tmp',
      'readonly -p "$v"',
      'f() { local PWD; }; f',
      'f() { local PWD=/tmp; }; f',
      'f() { local -p "$v"; }; f',
      'getopts a PWD -a',
      'getopts -- a PWD -a',
      'eval "PWD=/tmp"',
      'source env.sh',
      '. env.sh',
      '"$cmd" PWD=/tmp',
      'builtin "$cmd" PWD=/tmp',
      'command "$cmd" PWD=/tmp',
      'export "$v=/tmp"',
      'export -n "$v"',
      'declare "$v=/tmp"',
      'typeset "$v=/tmp"',
      'readonly "$v=/tmp"',
      'f() { local "$v"; }; f',
      'getopts a "$v" -a',
      'declare -n r=PWD',
      'unset "$v"',
      'printf -v "$v" /tmp',
      'read "$v" <<< /tmp',
      ': {PWD}>/dev/null',
      '(( PWD = 0 ))',
      'let PWD=0',
      'for (( PWD=0; 0; 0 )); do :; done',
      'if then', // syntax error -> conservative mutatedPwdDirectly=true
    ];
    for (const cmd of pwdMutatingCases) {
      expect(analyzeShellStateChanges(cmd).mutatedPwdDirectly, cmd).toBe(true);
    }

    // eval / source / . / 动态命令名 / export -p "$v" 也会置位 sawDynamicExport
    for (const cmd of ['eval "export X=1"', 'source env.sh', '. env.sh', '"$cmd" X=1', 'builtin "$cmd" X=1', 'export -p "$v"']) {
      expect(analyzeShellStateChanges(cmd).sawDynamicExport, cmd).toBe(true);
    }
    expect(analyzeShellStateChanges('export -p FOO').exported.has('FOO')).toBe(true);

    // 安全命令与子 shell / 管道不得误判 mutatedPwdDirectly，local 也不得误清外层已导出变量
    const safeNonPwdCases = [
      'cd sub && export REGION=east',
      'readonly CONST=42',
      'declare -p "$v"',
      'getopts a opt -a',
      'f() { local REGION=inner; }; f',
      '(PWD=/tmp; export SUB=1)',
      'export PIPE_VAR=1 | cat',
    ];
    for (const cmd of safeNonPwdCases) {
      expect(analyzeShellStateChanges(cmd).mutatedPwdDirectly, cmd).toBe(false);
    }

    const localShadow = analyzeShellStateChanges('f() { local REGION=inner; }; f');
    expect(localShadow.unexported.has('REGION')).toBe(false);
    expect(
      reconcilePersistedEnv({ REGION: 'east' }, { REGION: 'east' }, { REGION: 'east' }, { REGION: 'east' }, localShadow, 0),
    ).toEqual({ REGION: 'east' });
  });
});
