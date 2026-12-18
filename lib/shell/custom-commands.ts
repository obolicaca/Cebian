// Cebian 虚拟 Shell 内置特色管道命令（基于 `just-bash/browser` 的 `defineCommand`）：
// - `office2txt <file>`：只读提取工作区内 Office 文档纯文本/Markdown 到标准输出，无缝接入 Unix 管道；
// - `pdf2txt [-p|--pages <range>] <file>`：只读提取工作区内 PDF 文本层（支持 1-based 页码范围）到标准输出；
// - `emit <file>`：显式将当前会话工作区内的产物文件登记为本次调用的置顶输出文件（`outputFilePath`）。
//
// 安全不变量：
// 1. 三个命令全部经 `ShellVfsAdapter` 的 `resolvePath` / `realpath` / `stat` 逐级做工作区边界与符号链接校验；
// 2. 任何越界（`~/.cebian/*`、跨会话目录、`..` 逃逸、符号链接逃逸、NUL、原型链污染段）均会触发 `adapter.securityViolation`；
// 3. 仅接受当前会话工作区内的普通文件，明确拒绝 `/tmp`、`/dev/null`、目录、缺失文件与超限文件；
// 4. `emit` 额外拒绝 `.shell-outputs/`、`.context-archive/` 与其他点号隐藏路径。

import { defineCommand, type CustomCommand, type ExecResult } from 'just-bash/browser';
import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { isOfficeDocument, MAX_OFFICE_BYTES, officeExtension } from '@/lib/content/office-formats';
import { validatePageRangeSpec } from '@/lib/content/pdf-page-range';
import { isContextArchivePath, isShellOutputsPath } from '@/lib/persistence/vfs-paths';
import { isShellArtifactPath, SHELL_ARTIFACT_EXTENSIONS } from '@/lib/tools/file-output';
import type { ShellDocumentExtractor } from './types';
import type { ShellVfsAdapter } from './vfs-adapter';

/** Cebian 注册进虚拟 Shell 沙箱的全部自定义内置命令名清单（单一事实源）。 */
const CEBIAN_CUSTOM_SHELL_COMMANDS = ['office2txt', 'pdf2txt', 'emit'] as const;

type CebianCustomShellCommandName = (typeof CEBIAN_CUSTOM_SHELL_COMMANDS)[number];

interface CreateCebianCustomCommandsOptions {
  adapter: ShellVfsAdapter;
  documentExtractor?: ShellDocumentExtractor;
  /** 每次 `emit <file>` 校验通过后回调，记录规范化的会话工作区绝对路径。 */
  onEmit?: (canonicalPath: string) => void;
}

type ResolvedWorkspaceFile =
  | { ok: true; canonicalPath: string; size: number }
  | { ok: false; result: ExecResult };

type ParsedSingleFileArgs =
  | { ok: true; file: string }
  | { ok: false; result: ExecResult };

type ParsedPdf2TxtArgs =
  | { ok: true; file: string; pageRange?: string }
  | { ok: false; result: ExecResult };

const OFFICE2TXT_USAGE = 'usage: office2txt <file>\n';
const PDF2TXT_USAGE = 'usage: pdf2txt [-p|--pages <range>] <file>\n';
const EMIT_USAGE = 'usage: emit <file>\n';
const SUPPORTED_EMIT_EXTENSIONS = SHELL_ARTIFACT_EXTENSIONS.map((ext) => `.${ext}`).join(', ');

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function formatPipeText(text: string): string {
  if (text.length === 0) return '';
  return text.endsWith('\n') ? text : `${text}\n`;
}

function parseSingleFileArgs(
  commandName: 'office2txt' | 'emit',
  usage: string,
  args: readonly string[],
): ParsedSingleFileArgs {
  let afterDoubleDash = false;
  const positional: string[] = [];

  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      return {
        ok: false,
        result: {
          stdout: '',
          stderr: `${commandName}: invalid option -- '${arg}'\n${usage}`,
          exitCode: 2,
        },
      };
    }
    positional.push(arg);
  }

  if (positional.length !== 1) {
    return {
      ok: false,
      result: { stdout: '', stderr: usage, exitCode: 2 },
    };
  }

  return { ok: true, file: positional[0] };
}

function parsePdf2TxtArgs(args: readonly string[]): ParsedPdf2TxtArgs {
  let afterDoubleDash = false;
  let pageRange: string | undefined;
  const positional: string[] = [];

  const setPageRange = (rawRange: string): ExecResult | null => {
    try {
      validatePageRangeSpec(rawRange);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        stdout: '',
        stderr: `pdf2txt: ${detail}\n${PDF2TXT_USAGE}`,
        exitCode: 2,
      };
    }
    pageRange = rawRange.trim();
    return null;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (arg === '-p' || arg === '--pages')) {
      if (i + 1 >= args.length) {
        return {
          ok: false,
          result: {
            stdout: '',
            stderr: `pdf2txt: option requires an argument -- '${arg}'\n${PDF2TXT_USAGE}`,
            exitCode: 2,
          },
        };
      }
      const rangeErr = setPageRange(args[++i]);
      if (rangeErr) return { ok: false, result: rangeErr };
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('--pages=')) {
      const rawVal = arg.slice('--pages='.length);
      if (rawVal.length === 0) {
        return {
          ok: false,
          result: {
            stdout: '',
            stderr: `pdf2txt: option requires an argument -- '--pages'\n${PDF2TXT_USAGE}`,
            exitCode: 2,
          },
        };
      }
      const rangeErr = setPageRange(rawVal);
      if (rangeErr) return { ok: false, result: rangeErr };
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-p') && arg.length > 2) {
      const rangeErr = setPageRange(arg.slice(2));
      if (rangeErr) return { ok: false, result: rangeErr };
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      return {
        ok: false,
        result: {
          stdout: '',
          stderr: `pdf2txt: invalid option -- '${arg}'\n${PDF2TXT_USAGE}`,
          exitCode: 2,
        },
      };
    }
    positional.push(arg);
  }

  if (positional.length !== 1) {
    return {
      ok: false,
      result: { stdout: '', stderr: PDF2TXT_USAGE, exitCode: 2 },
    };
  }

  return {
    ok: true,
    file: positional[0],
    ...(pageRange !== undefined ? { pageRange } : {}),
  };
}

/**
 * 经由 `ShellVfsAdapter` 将参数路径解析为当前会话工作区内的规范普通文件路径。
 *
 * - 越界路径、受保护 `~/.cebian/`、跨会话目录或符号链接逃逸均会触发 `adapter.securityViolation`；
 * - `/tmp` 与 `/dev/null` 不触发安全违例，但按业务约束返回退出码 `1` 与明确错误说明。
 */
async function resolveWorkspaceRegularFile(
  commandName: CebianCustomShellCommandName,
  rawArg: string,
  cwd: string,
  adapter: ShellVfsAdapter,
): Promise<ResolvedWorkspaceFile> {
  if (adapter.securityViolation) {
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: ${rawArg}: Permission denied\n`,
        exitCode: 1,
      },
    };
  }
  if (rawArg.length === 0) {
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: '': No such file or directory\n`,
        exitCode: 1,
      },
    };
  }

  const combined = adapter.resolvePath(cwd, rawArg);
  const workspacePrefix = `${adapter.workspaceRoot}/`;

  let canonicalPath: string;
  try {
    canonicalPath = await adapter.realpath(combined);
  } catch (error) {
    if (adapter.securityViolation) {
      return {
        ok: false,
        result: {
          stdout: '',
          stderr: `${commandName}: ${rawArg}: Permission denied\n`,
          exitCode: 1,
        },
      };
    }
    const code = errorCodeOf(error);
    if (code === 'ENOENT') {
      const isTmpTarget = combined === '/tmp' || combined.startsWith('/tmp/');
      return {
        ok: false,
        result: {
          stdout: '',
          stderr: isTmpTarget
            ? `${commandName}: ${rawArg}: Only files inside the current session workspace are supported\n`
            : `${commandName}: ${rawArg}: No such file or directory\n`,
          exitCode: 1,
        },
      };
    }
    if (code === 'ENOTDIR') {
      return {
        ok: false,
        result: {
          stdout: '',
          stderr: `${commandName}: ${rawArg}: Not a directory\n`,
          exitCode: 1,
        },
      };
    }
    if (code === 'ELOOP') {
      return {
        ok: false,
        result: {
          stdout: '',
          stderr: `${commandName}: ${rawArg}: Too many levels of symbolic links\n`,
          exitCode: 1,
        },
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: ${rawArg}: ${detail}\n`,
        exitCode: 1,
      },
    };
  }

  if (canonicalPath === adapter.workspaceRoot) {
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: ${rawArg}: Is a directory\n`,
        exitCode: 1,
      },
    };
  }

  if (!canonicalPath.startsWith(workspacePrefix)) {
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: ${rawArg}: Only files inside the current session workspace are supported\n`,
        exitCode: 1,
      },
    };
  }

  let stat;
  try {
    stat = await adapter.stat(canonicalPath);
  } catch (error) {
    if (adapter.securityViolation) {
      return {
        ok: false,
        result: {
          stdout: '',
          stderr: `${commandName}: ${rawArg}: Permission denied\n`,
          exitCode: 1,
        },
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: ${rawArg}: ${detail}\n`,
        exitCode: 1,
      },
    };
  }

  if (stat.isDirectory) {
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: ${rawArg}: Is a directory\n`,
        exitCode: 1,
      },
    };
  }

  if (!stat.isFile) {
    return {
      ok: false,
      result: {
        stdout: '',
        stderr: `${commandName}: ${rawArg}: Not a regular file\n`,
        exitCode: 1,
      },
    };
  }

  return { ok: true, canonicalPath, size: stat.size };
}

/** 创建绑定到当前执行适配器与文档提取边界的 Cebian 内置管道命令集。 */
function createCebianCustomCommands(
  options: CreateCebianCustomCommandsOptions,
): CustomCommand[] {
  const { adapter, documentExtractor, onEmit } = options;

  const office2txt = defineCommand('office2txt', async (args, ctx) => {
    const parsed = parseSingleFileArgs('office2txt', OFFICE2TXT_USAGE, args);
    if (!parsed.ok) return parsed.result;

    const resolved = await resolveWorkspaceRegularFile('office2txt', parsed.file, ctx.cwd, adapter);
    if (!resolved.ok) return resolved.result;

    if (!isOfficeDocument(resolved.canonicalPath)) {
      return {
        stdout: '',
        stderr: `office2txt: ${parsed.file}: unsupported Office document format\n`,
        exitCode: 1,
      };
    }

    if (resolved.size > MAX_OFFICE_BYTES) {
      return {
        stdout: '',
        stderr: `office2txt: ${parsed.file}: file exceeds maximum size limit (${MAX_OFFICE_BYTES} bytes)\n`,
        exitCode: 1,
      };
    }

    if (adapter.securityViolation) {
      return {
        stdout: '',
        stderr: `office2txt: ${parsed.file}: Permission denied\n`,
        exitCode: 1,
      };
    }

    if (!documentExtractor) {
      return {
        stdout: '',
        stderr: 'office2txt: document extractor is unavailable\n',
        exitCode: 1,
      };
    }

    if (ctx.signal?.aborted) {
      return { stdout: '', stderr: '', exitCode: 130 };
    }

    try {
      const text = await documentExtractor.extractOfficeText(resolved.canonicalPath, ctx.signal);
      if (ctx.signal?.aborted) {
        return { stdout: '', stderr: '', exitCode: 130 };
      }
      return {
        stdout: formatPipeText(text),
        stderr: '',
        exitCode: 0,
      };
    } catch (error) {
      if (ctx.signal?.aborted) {
        return { stdout: '', stderr: '', exitCode: 130 };
      }
      const detail = error instanceof Error ? error.message : String(error);
      return {
        stdout: '',
        stderr: `office2txt: ${parsed.file}: ${detail}\n`,
        exitCode: 1,
      };
    }
  });

  const pdf2txt = defineCommand('pdf2txt', async (args, ctx) => {
    const parsed = parsePdf2TxtArgs(args);
    if (!parsed.ok) return parsed.result;

    const resolved = await resolveWorkspaceRegularFile('pdf2txt', parsed.file, ctx.cwd, adapter);
    if (!resolved.ok) return resolved.result;

    if (officeExtension(resolved.canonicalPath) !== '.pdf') {
      return {
        stdout: '',
        stderr: `pdf2txt: ${parsed.file}: file must have a .pdf extension\n`,
        exitCode: 1,
      };
    }

    if (resolved.size > MAX_OFFICE_BYTES) {
      return {
        stdout: '',
        stderr: `pdf2txt: ${parsed.file}: file exceeds maximum size limit (${MAX_OFFICE_BYTES} bytes)\n`,
        exitCode: 1,
      };
    }

    if (adapter.securityViolation) {
      return {
        stdout: '',
        stderr: `pdf2txt: ${parsed.file}: Permission denied\n`,
        exitCode: 1,
      };
    }

    if (!documentExtractor) {
      return {
        stdout: '',
        stderr: 'pdf2txt: document extractor is unavailable\n',
        exitCode: 1,
      };
    }

    if (ctx.signal?.aborted) {
      return { stdout: '', stderr: '', exitCode: 130 };
    }

    try {
      const text = await documentExtractor.extractPdfText(resolved.canonicalPath, {
        ...(parsed.pageRange !== undefined ? { pageRange: parsed.pageRange } : {}),
        signal: ctx.signal,
      });
      if (ctx.signal?.aborted) {
        return { stdout: '', stderr: '', exitCode: 130 };
      }
      return {
        stdout: formatPipeText(text),
        stderr: '',
        exitCode: 0,
      };
    } catch (error) {
      if (ctx.signal?.aborted) {
        return { stdout: '', stderr: '', exitCode: 130 };
      }
      const detail = error instanceof Error ? error.message : String(error);
      return {
        stdout: '',
        stderr: `pdf2txt: ${parsed.file}: ${detail}\n`,
        exitCode: 1,
      };
    }
  });

  const emit = defineCommand('emit', async (args, ctx) => {
    const parsed = parseSingleFileArgs('emit', EMIT_USAGE, args);
    if (!parsed.ok) return parsed.result;

    const resolved = await resolveWorkspaceRegularFile('emit', parsed.file, ctx.cwd, adapter);
    if (!resolved.ok) return resolved.result;

    const rel = resolved.canonicalPath.slice(adapter.workspaceRoot.length + 1);
    if (
      isShellOutputsPath(resolved.canonicalPath)
      || isContextArchivePath(resolved.canonicalPath)
      || !isFolderRelativePath(rel)
      || rel.split('/').some((seg) => seg.startsWith('.'))
    ) {
      return {
        stdout: '',
        stderr: `emit: ${parsed.file}: internal or hidden workspace files cannot be emitted\n`,
        exitCode: 1,
      };
    }

    if (!isShellArtifactPath(resolved.canonicalPath)) {
      return {
        stdout: '',
        stderr: `emit: ${parsed.file}: unsupported artifact extension (supported: ${SUPPORTED_EMIT_EXTENSIONS})\n`,
        exitCode: 1,
      };
    }

    if (adapter.securityViolation) {
      return {
        stdout: '',
        stderr: `emit: ${parsed.file}: Permission denied\n`,
        exitCode: 1,
      };
    }

    onEmit?.(resolved.canonicalPath);
    return {
      stdout: '',
      stderr: '',
      exitCode: 0,
    };
  });

  return [office2txt, pdf2txt, emit];
}

export { CEBIAN_CUSTOM_SHELL_COMMANDS, createCebianCustomCommands };
