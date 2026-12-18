// Offscreen document: provides DOM APIs (DOMParser, document) for
// HTML→markdown conversion that can't run in the background service worker.

import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { parseOfficeDocument } from '@/lib/content/parse-office-document';
import { readDocumentRange, type DocumentReadRange } from '@/lib/content/office-read-range';
import { MAX_OFFICE_BYTES } from '@/lib/content/office-formats';
import { vfs } from '@/lib/persistence/vfs';
import { extractWorkspaceDocumentDirect } from '@/lib/shell/extractors-direct';
import { runScriptHookInFreshSandbox, type ScriptHook } from './transform-sandbox';
import { cancelPythonSkill, packageSkillInPython, runPythonSkill } from './python-skill';
import { MAX_PYTHON_SOURCE_LENGTH } from '@/lib/tools/python-skill-protocol';
import { cancelCodeProject, deliverProjectSkillResponse, runCodeProject } from './code-project';
import type { CodeCancelRequest, CodeRunRequest } from '@/lib/tools/code-project-protocol';
import type { PythonSkillCancelRequest, PythonSkillPackageRequest, PythonSkillRunRequest } from '@/lib/tools/python-skill-protocol';
import {
  handlePdfInfo,
  handlePdfText,
  handlePdfSearch,
  type PdfInfo,
  type PdfTextResult,
  type PdfSearchResult,
} from './pdf';

// ─── Message types ───

export type OffscreenRequest =
  | CodeRunRequest
  | CodeCancelRequest
  | PythonSkillPackageRequest
  | PythonSkillRunRequest
  | PythonSkillCancelRequest
  | { type: 'html-to-markdown'; html: string; readability?: { url: string } }
  | { type: 'crop-image'; imageData: string; crop: { x: number; y: number; width: number; height: number } }
  | { type: 'office-read'; id: string; path: string; range: DocumentReadRange; maxChars: number }
  | { type: 'office-cancel'; id: string }
  | { type: 'shell-extract-document'; id: string; kind: 'office' | 'pdf'; path: string; pageRange?: string; maxChars: number }
  | { type: 'shell-extract-cancel'; id: string }
  | { type: 'pdf-info'; url: string; approvedTargetOnly?: boolean }
  | { type: 'pdf-text'; url: string; approvedTargetOnly?: boolean; pageRange?: string; maxChars?: number }
  | {
      type: 'transform:run';
      /** 用户脚本原文（包装与校验在宿主侧做，见 transform-sandbox.ts）。 */
      script: string;
      hook: ScriptHook;
      args: Record<string, unknown>;
    }
  | {
      type: 'pdf-search';
      url: string;
      approvedTargetOnly?: boolean;
      query: string;
      pageRange?: string;
      regex?: boolean;
      caseInsensitive?: boolean;
      maxHits?: number;
    };

/** Response shape for the original handlers (html-to-markdown, crop-image)
 *  whose `result` is always a string. New PDF handlers use the typed
 *  variants below to keep their structured payloads strongly typed at the
 *  call site without breaking existing callers. */
export interface OffscreenResponse {
  result?: string;
  error?: string;
}

export interface OffscreenPdfInfoResponse {
  result?: PdfInfo;
  error?: string;
}
export interface OffscreenPdfTextResponse {
  result?: PdfTextResult;
  error?: string;
}
export interface OffscreenPdfSearchResponse {
  result?: PdfSearchResult;
  error?: string;
}

// ─── PDF error normalization ───
// pdf.js v5 doesn't export `PasswordException` as a public symbol but
// still throws errors whose `name` is `'PasswordException'`. Detect by
// name so users get a useful message instead of pdf.js's internal text.
function formatPdfError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'PasswordException') {
      return 'PDF is password-protected (unsupported).';
    }
    if (err.name === 'InvalidPDFException') {
      return `Invalid PDF: ${err.message}`;
    }
    return err.message || String(err);
  }
  return String(err);
}

// ─── Processing functions ───

function parseWithReadability(html: string, url: string): string | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = doc.createElement('base');
  base.href = url;
  doc.head.prepend(base);
  const article = new Readability(doc).parse();
  return article?.content ?? null;
}

function htmlToMarkdown(html: string): string {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  turndown.use(gfm);
  turndown.remove(['style', 'script', 'noscript']);
  return turndown.turndown(html);
}

// ─── Image cropping ───

async function cropImage(
  base64: string,
  crop: { x: number; y: number; width: number; height: number },
): Promise<string> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Failed to load image for cropping'));
    img.src = `data:image/jpeg;base64,${base64}`;
  });

  const clampedX = Math.max(0, Math.min(crop.x, img.width));
  const clampedY = Math.max(0, Math.min(crop.y, img.height));
  const clampedW = Math.min(crop.width, img.width - clampedX);
  const clampedH = Math.min(crop.height, img.height - clampedY);

  if (clampedW <= 0 || clampedH <= 0) {
    throw new Error('Crop region is outside image bounds or has zero dimensions');
  }

  const canvas = document.createElement('canvas');
  canvas.width = clampedW;
  canvas.height = clampedH;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, clampedX, clampedY, clampedW, clampedH, 0, 0, clampedW, clampedH);

  const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
  return dataUrl.replace(/^data:image\/jpeg;base64,/, '');
}

// ─── Message listener ───

const officeReads = new Map<string, AbortController>();
const shellExtracts = new Map<string, AbortController>();

function isValidShellExtractId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 128;
}

function handleShellExtractRequest(
  req: { type: 'shell-extract-document' | 'shell-extract-cancel'; id?: unknown; kind?: unknown; path?: unknown; pageRange?: unknown; maxChars?: unknown },
  sendResponse: (response: OffscreenResponse) => void,
): boolean {
  if (!isValidShellExtractId(req.id)) {
    return false;
  }
  if (req.type === 'shell-extract-cancel') {
    shellExtracts.get(req.id)?.abort();
    return false;
  }
  if (
    (req.kind !== 'office' && req.kind !== 'pdf')
    || typeof req.path !== 'string'
    || typeof req.maxChars !== 'number'
    || !Number.isFinite(req.maxChars)
    || req.maxChars < 1
    || (req.pageRange !== undefined && typeof req.pageRange !== 'string')
  ) {
    sendResponse({ error: 'Invalid shell document extraction request.' } satisfies OffscreenResponse);
    return false;
  }
  const requestId = req.id;
  shellExtracts.get(requestId)?.abort();
  const controller = new AbortController();
  shellExtracts.set(requestId, controller);
  void extractWorkspaceDocumentDirect({
    kind: req.kind,
    path: req.path,
    pageRange: req.pageRange,
    maxChars: req.maxChars,
    signal: controller.signal,
  }).then((result) => {
    sendResponse({ result } satisfies OffscreenResponse);
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Document extraction failed.';
    sendResponse({ error: message } satisfies OffscreenResponse);
  }).finally(() => {
    if (shellExtracts.get(requestId) === controller) {
      shellExtracts.delete(requestId);
    }
  });
  return true;
}

chrome.runtime.onMessage.addListener(
  (message: OffscreenRequest | SandboxRelayMessage, sender, sendResponse) => {
    // ─── Sandbox relay: forward messages to/from sandbox iframe ───
    if ('type' in message && typeof message.type === 'string' && message.type.startsWith('sandbox:')) {
      const sandboxMsg = message as SandboxRelayMessage;
      if (sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('background.js') &&
        deliverProjectSkillResponse(sandboxMsg)) return false;

      // Messages TO sandbox (run, chrome_result, page_exec_result, vfs_result, bg_fetch_result)
      if (sandboxMsg.type === 'sandbox:run' ||
          sandboxMsg.type === 'sandbox:chrome_result' ||
          sandboxMsg.type === 'sandbox:page_exec_result' ||
          sandboxMsg.type === 'sandbox:vfs_result' ||
          sandboxMsg.type === 'sandbox:bg_fetch_result') {
        ensureSandboxFrame();
        if (sandboxReady) {
          sandboxFrame!.contentWindow?.postMessage(sandboxMsg, '*');
        } else {
          pendingSandboxMessages.push(sandboxMsg);
        }
        sendResponse({ ok: true });
        return false;
      }

      return false;
    }

    // ─── Original offscreen handlers ───
    const req = message as OffscreenRequest;
    if (req.type === 'office-read' || req.type === 'office-cancel') {
      if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('background.js') || sender.tab) return false;
      if (req.type === 'office-cancel') {
        officeReads.get(req.id)?.abort();
        return false;
      }
      const controller = new AbortController();
      officeReads.set(req.id, controller);
      const readBlob = async () => {
        const stat = await vfs.stat(req.path);
        if (!stat.isFile() || stat.size > MAX_OFFICE_BYTES) throw new Error('Office file exceeds the size limit or is unavailable.');
        controller.signal.throwIfAborted();
        const bytes = await vfs.readFile(req.path) as Uint8Array<ArrayBuffer>;
        return new Blob([bytes]);
      };
      void parseOfficeDocument(req.path, readBlob, controller.signal).then(text => {
        sendResponse({ result: readDocumentRange(text, req.range, req.maxChars) });
      }).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : 'Could not read the office file';
        sendResponse({ error: reason === 'needsOcr' ? 'This PDF needs OCR before its text can be read.'
          : reason === 'encrypted' ? 'The file is encrypted.' : reason });
      }).finally(() => officeReads.delete(req.id));
      return true;
    }
    if (req.type === 'shell-extract-document' || req.type === 'shell-extract-cancel') {
      if (
        sender.id !== chrome.runtime.id
        || sender.url !== chrome.runtime.getURL('background.js')
        || sender.tab
      ) {
        return false;
      }
      return handleShellExtractRequest(req, sendResponse);
    }
    if (req.type === 'code:run' || req.type === 'code:cancel') {
      if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('background.js') ||
        sender.tab || typeof req.id !== 'string') return false;
      if (req.type === 'code:cancel') {
        cancelCodeProject(req.id);
        return false;
      }
      void runCodeProject(req).then(sendResponse);
      return true;
    }
    if (req.type === 'python-skill:run' || req.type === 'python-skill:cancel') {
      if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('background.js') ||
          sender.tab || typeof req.id !== 'string') return false;
      if (req.type === 'python-skill:cancel') {
        cancelPythonSkill(req.id);
        return false;
      }
      if (typeof req.code !== 'string' || req.code.length > MAX_PYTHON_SOURCE_LENGTH ||
        typeof req.argsJson !== 'string' || req.argsJson.length > 65536) {
        sendResponse({ error: 'Invalid Python request' });
        return false;
      }
      void runPythonSkill(req).then(sendResponse);
      return true;
    }
    if (req.type === 'python-skill:package') {
      void packageSkillInPython(req).then(sendResponse);
      return true;
    }
    if (req.type === 'transform:run') {
      void runScriptHookInFreshSandbox(req.script, req.hook, req.args).then(sendResponse);
      return true;
    }
    if (req.type === 'crop-image') {
      cropImage(req.imageData, req.crop)
        .then(result => sendResponse({ result } satisfies OffscreenResponse))
        .catch(err => sendResponse({ error: (err as Error).message } satisfies OffscreenResponse));
      return true;
    }

    // ─── PDF handlers ───
    // 通用收尾：把 PDF handler 抛出的 Error 收成 `OffscreenResponse.error`。
    // password-protected 等场景在 pdf.js 里抛 PasswordException，我们把它
    // 标识化一下让上层 UI 文案能识别。
    if (req.type === 'pdf-info') {
      handlePdfInfo(req.url, req.approvedTargetOnly)
        .then(result => sendResponse({ result } satisfies OffscreenPdfInfoResponse))
        .catch(err => sendResponse({ error: formatPdfError(err) } satisfies OffscreenPdfInfoResponse));
      return true;
    }
    if (req.type === 'pdf-text') {
      handlePdfText(req.url, req.pageRange, req.maxChars, req.approvedTargetOnly)
        .then(result => sendResponse({ result } satisfies OffscreenPdfTextResponse))
        .catch(err => sendResponse({ error: formatPdfError(err) } satisfies OffscreenPdfTextResponse));
      return true;
    }
    if (req.type === 'pdf-search') {
      handlePdfSearch(req.url, req.query, req.pageRange, {
        regex: req.regex,
        caseInsensitive: req.caseInsensitive,
        maxHits: req.maxHits,
        approvedTargetOnly: req.approvedTargetOnly,
      })
        .then(result => sendResponse({ result } satisfies OffscreenPdfSearchResponse))
        .catch(err => sendResponse({ error: formatPdfError(err) } satisfies OffscreenPdfSearchResponse));
      return true;
    }

    if (req.type !== 'html-to-markdown') return;

    try {
      let html = req.html;

      // Optionally run Readability first
      if (req.readability) {
        const articleHtml = parseWithReadability(html, req.readability.url);
        if (!articleHtml) {
          sendResponse({ error: 'readability-failed' } satisfies OffscreenResponse);
          return true;
        }
        html = articleHtml;
      }

      const markdown = htmlToMarkdown(html);
      sendResponse({ result: markdown } satisfies OffscreenResponse);
    } catch (err: any) {
      sendResponse({ error: err.message ?? String(err) } satisfies OffscreenResponse);
    }

    return true; // keep sendResponse channel open
  },
);

// ─── Sandbox iframe host ───
// The sandbox page cannot be embedded directly by the background SW.
// Offscreen document acts as host: embeds sandbox iframe and relays
// messages between background (chrome.runtime.onMessage) and sandbox (postMessage).

type SandboxRelayMessage = { type: string; [key: string]: unknown };

let sandboxFrame: HTMLIFrameElement | null = null;
let sandboxReady = false;
const pendingSandboxMessages: SandboxRelayMessage[] = [];

function ensureSandboxFrame(): void {
  if (sandboxFrame) return;
  sandboxFrame = document.createElement('iframe');
  sandboxFrame.src = chrome.runtime.getURL('/sandbox.html');
  sandboxFrame.style.display = 'none';
  document.body.appendChild(sandboxFrame);
}

// Relay messages from sandbox iframe → background, plus Firefox MV2 parent-frame shell extraction
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg.type !== 'string') return;

  // Firefox MV2 后台页内嵌同源 offscreen.html iframe 时的文档提取通道（Chrome MV3 下 window.parent === window，此分支永不触发）
  if (
    window.parent !== window
    && window.location.origin !== 'null'
    && event.origin === window.location.origin
    && event.source === window.parent
    && (msg.type === 'shell-extract-document' || msg.type === 'shell-extract-cancel')
  ) {
    if (msg.type === 'shell-extract-cancel') {
      handleShellExtractRequest(msg, () => {});
      return;
    }
    const replyPort = event.ports[0];
    if (!replyPort) return;
    if (!isValidShellExtractId(msg.id)) {
      try {
        replyPort.postMessage({ error: 'Invalid shell document extraction request.' } satisfies OffscreenResponse);
      } finally {
        replyPort.close();
      }
      return;
    }
    handleShellExtractRequest(msg, (response) => {
      try {
        replyPort.postMessage(response);
      } finally {
        replyPort.close();
      }
    });
    return;
  }

  // 只中继共享 skill 沙箱那一个实例的消息：用白名单而不是「排除一次性沙箱」，否则
  // 它的后代 iframe、弹出窗口或销毁后迟到的消息都会漏进来，被按 run id 转发给
  // background 并撞进别人的 pendingRuns 授权。
  if (event.source !== sandboxFrame?.contentWindow) return;

  if (msg.type === 'sandbox:ready') {
    sandboxReady = true;
    // Flush any messages that arrived before sandbox was ready
    for (const queued of pendingSandboxMessages) {
      sandboxFrame?.contentWindow?.postMessage(queued, '*');
    }
    pendingSandboxMessages.length = 0;
    return;
  }

  // Forward sandbox responses to background (chrome_call, page_exec, run_result)
  if (msg.type.startsWith('sandbox:')) {
    chrome.runtime.sendMessage(msg).catch(() => {});
  }
});

// Firefox MV2 后台页将 offscreen.html 作为隐藏同源 iframe 挂载时，通知父窗口宿主已就绪。
if (window.parent !== window && window.location.origin !== 'null') {
  window.parent.postMessage({ type: 'shell-extract-host-ready' }, window.location.origin);
}
