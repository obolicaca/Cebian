// 虚拟 Shell 工作区文档直解析实现（仅运行在具备 DOM / Worker 的 Offscreen 文档上下文）。
//
// 注意：本模块动态引用 `parse-office-document`（含 `anydoc-wasm` Worker）与 `read-local-pdf`
// （含 `pdfjs-dist` + `pdf.worker.mjs`），**严禁**被 `entrypoints/background/` 或 `lib/shell/runner.ts`
// 导入——WXT 的 background 单文件库构建会内联所有 `?url` 资源导致包体暴涨并触发 Firefox CSP 拦截。
// 后台侧统一经 `lib/shell/extractors.ts` 将请求路由至 `entrypoints/offscreen/main.ts` 执行。

import { isOfficeDocument, MAX_OFFICE_BYTES, officeExtension } from '@/lib/content/office-formats';
import { validatePageRangeSpec } from '@/lib/content/pdf-page-range';
import { vfs } from '@/lib/persistence/vfs';
import {
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isWorkspacePathForSession,
  normalizePath,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';
import type { ShellExtractKind } from './types';

interface ShellDirectExtractRequest {
  kind: ShellExtractKind;
  path: string;
  pageRange?: string;
  maxChars?: number;
  signal?: AbortSignal;
}

const DEFAULT_MAX_SHELL_EXTRACT_CHARS = 2_000_000;
const MAX_SHELL_EXTRACT_CHARS = 4_000_000;
const WORKSPACE_FILE_RE = /^\/workspaces\/([^/]+)\/(.+)$/;

function clampMaxChars(maxChars: number | undefined): number {
  if (maxChars === undefined) return DEFAULT_MAX_SHELL_EXTRACT_CHARS;
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars < 1) {
    throw new Error('Invalid maxChars for shell document extraction.');
  }
  return Math.min(Math.floor(maxChars), MAX_SHELL_EXTRACT_CHARS);
}

/** 按字符上限截断提取文本，永不撕裂末尾 UTF-16 高位代理字符。 */
function clipExtractedText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function normalizeExtractionError(error: unknown, kind: ShellExtractKind): Error {
  const reason = error instanceof Error
    ? error.message
    : (kind === 'pdf' ? 'Could not read the PDF file.' : 'Could not read the office file.');
  if (reason === 'needsOcr') {
    return new Error('This PDF needs OCR before its text can be read.');
  }
  if (reason === 'encrypted') {
    return new Error('The file is encrypted.');
  }
  if (reason === 'officeTimeout') {
    return new Error('Document parsing timed out.');
  }
  if (reason === 'invalidOfficeFile') {
    return new Error('Office file exceeds the size limit or is unavailable.');
  }
  if (reason === 'officeEmpty') {
    return new Error('The Office document contains no extractable text.');
  }
  if (reason === 'officeParse') {
    return new Error('Failed to parse the Office document.');
  }
  return error instanceof Error ? error : new Error(reason);
}

/**
 * 校验并验证目标路径是合法会话工作区内的规范真实普通文件（逐级 `lstat` 拒绝任何符号链接与越界路径）。
 */
async function assertCanonicalWorkspaceFile(path: string, kind: ShellExtractKind): Promise<void> {
  if (typeof path !== 'string' || path.length === 0 || !path.isWellFormed() || path.includes('\0')) {
    throw new Error('Invalid document path.');
  }
  if (hasForbiddenPathSegment(path)) {
    throw new Error('Document path contains a forbidden segment.');
  }
  const normalized = normalizePath(path);
  if (normalized !== path) {
    throw new Error('Document path must be canonical.');
  }
  const match = WORKSPACE_FILE_RE.exec(path);
  if (!match) {
    throw new Error('Document path must be inside a session workspace.');
  }
  const sessionId = match[1];
  const relPath = match[2];
  if (!isValidSessionId(sessionId) || !isWorkspacePathForSession(path, sessionId)) {
    throw new Error('Document path must be inside a valid session workspace.');
  }
  const workspaceRoot = workspaceRootForSession(sessionId);
  if (escapesRootViaDotDot(path, workspaceRoot, 0)) {
    throw new Error('Document path escapes the session workspace.');
  }

  if (kind === 'office' && !isOfficeDocument(path)) {
    throw new Error('Unsupported Office document format.');
  }
  if (kind === 'pdf' && officeExtension(path) !== '.pdf') {
    throw new Error('File must have a .pdf extension.');
  }

  const rootStat = await vfs.lstat(workspaceRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Session workspace root is not a real directory.');
  }

  const segments = relPath.split('/');
  let current = workspaceRoot;
  for (let i = 0; i < segments.length; i++) {
    current = `${current}/${segments[i]}`;
    const st = await vfs.lstat(current);
    if (st.isSymbolicLink()) {
      throw new Error('Symbolic links are not permitted for document extraction.');
    }
    const isLast = i === segments.length - 1;
    if (isLast) {
      if (!st.isFile()) {
        throw new Error('Target document path is not a regular file.');
      }
      if (st.size > MAX_OFFICE_BYTES) {
        throw new Error('Document exceeds the maximum size limit.');
      }
    } else if (!st.isDirectory()) {
      throw new Error('Parent path is not a directory.');
    }
  }
}

/**
 * 直接在具备 DOM/Worker 的当前上下文（Offscreen 文档）提取工作区文档纯文本。
 */
async function extractWorkspaceDocumentDirect(request: ShellDirectExtractRequest): Promise<string> {
  const { kind, path, pageRange, signal } = request;
  if (kind !== 'office' && kind !== 'pdf') {
    throw new Error(`Unsupported shell document extraction kind: ${String(kind)}`);
  }
  const maxChars = clampMaxChars(request.maxChars);
  const effectiveSignal = signal ?? new AbortController().signal;
  effectiveSignal.throwIfAborted();

  const normalizedRange = pageRange?.trim() || undefined;
  if (normalizedRange !== undefined) {
    if (kind !== 'pdf') {
      throw new Error('Page range is only supported for PDF documents.');
    }
    validatePageRangeSpec(normalizedRange);
  }

  await assertCanonicalWorkspaceFile(path, kind);
  effectiveSignal.throwIfAborted();

  const readBlob = async (): Promise<Blob> => {
    effectiveSignal.throwIfAborted();
    // 解析队列等待后再次逐级校验，防范等待期间目录或目标被替换为符号链接/超限文件（TOCTOU）
    await assertCanonicalWorkspaceFile(path, kind);
    effectiveSignal.throwIfAborted();
    const raw = await vfs.readFile(path);
    effectiveSignal.throwIfAborted();
    if (raw instanceof Uint8Array && raw.byteLength > MAX_OFFICE_BYTES) {
      throw new Error('Document exceeds the maximum size limit.');
    }
    const bytes = raw instanceof Uint8Array
      ? new Uint8Array(raw)
      : new TextEncoder().encode(String(raw));
    if (bytes.byteLength > MAX_OFFICE_BYTES) {
      throw new Error('Document exceeds the maximum size limit.');
    }
    return new Blob([bytes]);
  };

  try {
    let text: string;
    if (kind === 'office') {
      const { parseOfficeDocument } = await import('@/lib/content/parse-office-document');
      text = await parseOfficeDocument(path, readBlob, effectiveSignal);
    } else {
      const { readLocalPdf } = await import('@/lib/content/read-local-pdf');
      const blob = await readBlob();
      text = await readLocalPdf(blob, effectiveSignal, normalizedRange);
    }
    effectiveSignal.throwIfAborted();
    return clipExtractedText(text, maxChars);
  } catch (error) {
    if (effectiveSignal.aborted) {
      effectiveSignal.throwIfAborted();
    }
    throw normalizeExtractionError(error, kind);
  }
}

export {
  clipExtractedText,
  extractWorkspaceDocumentDirect,
};
