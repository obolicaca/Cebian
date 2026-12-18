// 浏览器虚拟 Shell 内置离线命令速查清单（纯静态只读数据，零运行时依赖）。
//
// 刻意与 `lib/shell/engine.ts` 分离，避免设置页或侧边栏 UI 引入 `just-bash/browser`
// 造成前端打包体积膨胀；清单真实性由同目录 `command-reference.test.ts` 对齐无 DOM 环境下的
// `getAvailableShellCommands()` 强制校验，确保所列命令在 Chrome MV3 / Edge / Firefox 全端可用。

type ShellCommandGroupId =
  | 'search'
  | 'transform'
  | 'inspect'
  | 'files'
  | 'encode'
  | 'utilities'
  | 'cebian';

interface ShellCommandGroup {
  readonly id: ShellCommandGroupId;
  readonly commands: readonly string[];
}

const SHELL_COMMAND_GROUPS: readonly ShellCommandGroup[] = Object.freeze([
  Object.freeze({
    id: 'search',
    commands: Object.freeze(['grep', 'rg', 'find', 'diff', 'comm']),
  }),
  Object.freeze({
    id: 'transform',
    commands: Object.freeze(['jq', 'awk', 'sed', 'cut', 'tr', 'paste', 'join', 'column']),
  }),
  Object.freeze({
    id: 'inspect',
    commands: Object.freeze(['sort', 'uniq', 'wc', 'head', 'tail', 'nl', 'tac', 'stat', 'file', 'strings']),
  }),
  Object.freeze({
    id: 'files',
    commands: Object.freeze(['ls', 'tree', 'cat', 'du', 'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'tee']),
  }),
  Object.freeze({
    id: 'encode',
    commands: Object.freeze(['gzip', 'gunzip', 'zcat', 'base64', 'md5sum', 'sha1sum', 'sha256sum']),
  }),
  Object.freeze({
    id: 'utilities',
    commands: Object.freeze(['echo', 'printf', 'xargs', 'seq', 'expr', 'split', 'fold', 'date', 'basename', 'dirname']),
  }),
  Object.freeze({
    id: 'cebian',
    commands: Object.freeze(['office2txt', 'pdf2txt', 'emit']),
  }),
]);

export { SHELL_COMMAND_GROUPS };
export type { ShellCommandGroupId };
