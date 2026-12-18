import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OFFICE_BYTES } from '@/lib/content/office-formats';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_HOME, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import {
  createDefaultShellDocumentExtractor,
  resetHiddenFrameHost,
} from '@/lib/shell/extractors';
import {
  clipExtractedText,
  extractWorkspaceDocumentDirect,
} from '@/lib/shell/extractors-direct';
import { resetOffscreenIfMissing } from '@/lib/tools/offscreen';

const SID = '55555555-5555-4555-8555-555555555551';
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

describe('lib/shell/extractors & extractors-direct', () => {
  beforeEach(async () => {
    await vfs.writeFile(`${ROOT}/report.xlsx`, new Uint8Array([1, 2, 3]));
    await vfs.writeFile(`${ROOT}/paper.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    await vfs.writeFile(`${ROOT}/plain.txt`, 'hello');
  });

  afterEach(async () => {
    resetHiddenFrameHost();
    vi.restoreAllMocks();
    await removeTreeSafely(ROOT);
    await removeTreeSafely(`${CEBIAN_HOME}/memories/ext-test.pdf`);
  });

  it('clips text safely without splitting surrogate pairs', () => {
    expect(clipExtractedText('hello', 10)).toBe('hello');
    expect(clipExtractedText('hello world', 5)).toBe('hello');
    // 'A' (1 code unit) + '😀' (2 code units: high + low surrogate)
    expect(clipExtractedText('A😀B', 2)).toBe('A');
    expect(clipExtractedText('A😀B', 3)).toBe('A😀');
  });

  it('rejects unsafe, non-canonical, symlinked, protected, oversized, and wrong-extension paths in direct extraction', async () => {
    await vfs.writeFile(`${CEBIAN_HOME}/memories/ext-test.pdf`, new Uint8Array([1, 2]));
    await vfs.symlink(`${CEBIAN_HOME}/memories/ext-test.pdf`, `${ROOT}/escape.pdf`);

    for (const badPath of [
      `${CEBIAN_HOME}/memories/ext-test.pdf`,
      `${ROOT}/../${SID}/paper.pdf`,
      `${ROOT}/__proto__/paper.pdf`,
      `${ROOT}/paper.pdf\0`,
      '/workspaces/not-a-uuid/paper.pdf',
      '/tmp/paper.pdf',
      `${ROOT}/escape.pdf`,
      `${ROOT}/plain.txt`,
    ]) {
      await expect(
        extractWorkspaceDocumentDirect({ kind: 'pdf', path: badPath }),
        badPath,
      ).rejects.toThrow();
    }

    await expect(
      extractWorkspaceDocumentDirect({ kind: 'office', path: `${ROOT}/plain.txt` }),
    ).rejects.toThrow(/unsupported office/i);

    await expect(
      extractWorkspaceDocumentDirect({ kind: 'pdf', path: `${ROOT}/paper.pdf`, pageRange: 'invalid' }),
    ).rejects.toThrow(/Invalid page range/i);

    // 校验读取后的字节数上限，防止 stat/read 不一致或 TOCTOU 绕过（先验 byteLength 再拷贝，不分配 300MB 内存）
    const oversizedBytes = new Uint8Array(1);
    Object.defineProperty(oversizedBytes, 'byteLength', { value: MAX_OFFICE_BYTES + 1 });
    const readSpy = vi.spyOn(vfs, 'readFile').mockResolvedValueOnce(oversizedBytes);
    await expect(
      extractWorkspaceDocumentDirect({ kind: 'pdf', path: `${ROOT}/paper.pdf` }),
    ).rejects.toThrow(/maximum size limit/i);
    readSpy.mockRestore();
  });

  it('runs direct extraction cleanly with pageRange, maxChars clipping, and error normalization', async () => {
    const parseOfficeMock = vi.fn(async (path: string) => {
      if (path.endsWith('empty.xlsx')) throw new Error('officeEmpty');
      if (path.endsWith('corrupt.xlsx')) throw new Error('officeParse');
      if (path.endsWith('slow.xlsx')) throw new Error('officeTimeout');
      if (path.endsWith('bad.xlsx')) throw new Error('invalidOfficeFile');
      return 'office-body-1234567890';
    });
    const readLocalPdfMock = vi.fn(async (_blob: Blob, _signal: AbortSignal, pageRange?: string) => {
      if (pageRange === '99') throw new Error('needsOcr');
      if (pageRange === '88') throw new Error('encrypted');
      return `pdf-pages(${pageRange ?? 'all'})-abcdef`;
    });

    await vfs.writeFile(`${ROOT}/empty.xlsx`, new Uint8Array([1]));
    await vfs.writeFile(`${ROOT}/corrupt.xlsx`, new Uint8Array([1]));
    await vfs.writeFile(`${ROOT}/slow.xlsx`, new Uint8Array([1]));
    await vfs.writeFile(`${ROOT}/bad.xlsx`, new Uint8Array([1]));

    vi.doMock('@/lib/content/parse-office-document', () => ({
      parseOfficeDocument: parseOfficeMock,
    }));
    vi.doMock('@/lib/content/read-local-pdf', () => ({
      readLocalPdf: readLocalPdfMock,
    }));

    try {
      const office = await extractWorkspaceDocumentDirect({
        kind: 'office',
        path: `${ROOT}/report.xlsx`,
        maxChars: 15,
      });
      expect(office).toBe('office-body-123');
      expect(parseOfficeMock).toHaveBeenCalledTimes(1);

      await expect(
        extractWorkspaceDocumentDirect({ kind: 'office', path: `${ROOT}/empty.xlsx` }),
      ).rejects.toThrow('The Office document contains no extractable text.');
      await expect(
        extractWorkspaceDocumentDirect({ kind: 'office', path: `${ROOT}/corrupt.xlsx` }),
      ).rejects.toThrow('Failed to parse the Office document.');
      await expect(
        extractWorkspaceDocumentDirect({ kind: 'office', path: `${ROOT}/slow.xlsx` }),
      ).rejects.toThrow('Document parsing timed out.');
      await expect(
        extractWorkspaceDocumentDirect({ kind: 'office', path: `${ROOT}/bad.xlsx` }),
      ).rejects.toThrow('Office file exceeds the size limit or is unavailable.');

      const pdf = await extractWorkspaceDocumentDirect({
        kind: 'pdf',
        path: `${ROOT}/paper.pdf`,
        pageRange: '1-2',
        maxChars: 15,
      });
      expect(pdf).toBe('pdf-pages(1-2)-');
      expect(readLocalPdfMock).toHaveBeenCalledWith(expect.any(Blob), expect.any(AbortSignal), '1-2');

      await expect(
        extractWorkspaceDocumentDirect({ kind: 'pdf', path: `${ROOT}/paper.pdf`, pageRange: '99' }),
      ).rejects.toThrow(/needs OCR/i);
      await expect(
        extractWorkspaceDocumentDirect({ kind: 'pdf', path: `${ROOT}/paper.pdf`, pageRange: '88' }),
      ).rejects.toThrow(/encrypted/i);
    } finally {
      vi.doUnmock('@/lib/content/parse-office-document');
      vi.doUnmock('@/lib/content/read-local-pdf');
    }
  });

  it('routes through chrome.offscreen on Chrome MV3 and immediately rejects + forwards shell-extract-cancel on abort even if sendMessage hangs', async () => {
    const hasDocument = vi.fn(async () => true);
    const sendMessage = vi.fn();
    const originalChrome = globalThis.chrome;
    vi.stubGlobal('chrome', {
      offscreen: { hasDocument, createDocument: vi.fn() },
      runtime: { sendMessage, getURL: (p: string) => `chrome-extension://test/${p}` },
    });

    try {
      sendMessage.mockResolvedValueOnce({ result: 'Sheet1\ncol1\tcol2' });
      const extractor = createDefaultShellDocumentExtractor({ maxChars: 1234 });
      const officeText = await extractor.extractOfficeText(`${ROOT}/report.xlsx`);
      expect(officeText).toBe('Sheet1\ncol1\tcol2');
      expect(hasDocument).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'shell-extract-document',
        kind: 'office',
        path: `${ROOT}/report.xlsx`,
        maxChars: 1234,
      }));

      // 模拟 Offscreen sendMessage 永不返回时触发 AbortSignal：必须立刻拒绝且发出 shell-extract-cancel
      sendMessage.mockImplementationOnce(() => new Promise(() => {}));
      sendMessage.mockResolvedValueOnce(undefined);

      const controller = new AbortController();
      const pending = extractor.extractPdfText(`${ROOT}/paper.pdf`, {
        pageRange: '1-2',
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
      const pdfReq = sendMessage.mock.calls[1][0] as { id: string; pageRange?: string; kind: string };
      expect(pdfReq.kind).toBe('pdf');
      expect(pdfReq.pageRange).toBe('1-2');

      controller.abort(new Error('user-cancelled'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'user-cancelled' });
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'shell-extract-cancel',
        id: pdfReq.id,
      });
    } finally {
      hasDocument.mockResolvedValue(false);
      await resetOffscreenIfMissing().catch(() => {});
      vi.stubGlobal('chrome', originalChrome);
    }
  });

  it('recovers from a closed MV3 offscreen document on rejection/undefined, avoids retrying when present, and races ensureOffscreen with AbortSignal', async () => {
    let docPresent = true;
    const hasDocument = vi.fn(async () => docPresent);
    const createDocument = vi.fn(async () => {
      docPresent = true;
    });
    const sendMessage = vi.fn();
    const originalChrome = globalThis.chrome;
    vi.stubGlobal('chrome', {
      offscreen: { hasDocument, createDocument },
      runtime: { sendMessage, getURL: (p: string) => `chrome-extension://test/${p}` },
    });

    try {
      const extractor = createDefaultShellDocumentExtractor({ maxChars: 1024 });

      // 先让 ensureOffscreen 缓存一个已就绪状态
      sendMessage.mockResolvedValueOnce({ result: 'warm' });
      expect(await extractor.extractOfficeText(`${ROOT}/report.xlsx`)).toBe('warm');

      // 1. 模拟 Chrome 回收了 Offscreen 文档导致 sendMessage 抛错：重置缓存、重建并重试一次成功
      docPresent = false;
      sendMessage.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'));
      sendMessage.mockResolvedValueOnce({ result: 'recovered-after-reject' });
      expect(await extractor.extractOfficeText(`${ROOT}/report.xlsx`)).toBe('recovered-after-reject');
      expect(createDocument).toHaveBeenCalledTimes(1);

      // 2. 模拟 Offscreen 被回收后 sendMessage 返回 undefined：重置缓存、重建并重试一次成功
      docPresent = false;
      sendMessage.mockResolvedValueOnce(undefined);
      sendMessage.mockResolvedValueOnce({ result: 'recovered-after-undefined' });
      expect(await extractor.extractPdfText(`${ROOT}/paper.pdf`)).toBe('recovered-after-undefined');
      expect(createDocument).toHaveBeenCalledTimes(2);

      // 3. 若 Offscreen 文档仍然存活，sendMessage 失败时不盲目重试也不重建文档
      docPresent = true;
      sendMessage.mockRejectedValueOnce(new Error('transient transport failure'));
      await expect(extractor.extractOfficeText(`${ROOT}/report.xlsx`)).rejects.toThrow('transient transport failure');
      expect(createDocument).toHaveBeenCalledTimes(2);

      // 4. ensureOffscreen() 挂起时 AbortSignal 必须立即竞速拒绝
      docPresent = false;
      await resetOffscreenIfMissing();
      hasDocument.mockImplementationOnce(() => new Promise<boolean>(() => {}));
      const controller = new AbortController();
      const pending = extractor.extractOfficeText(`${ROOT}/report.xlsx`, controller.signal);
      await vi.waitFor(() => expect(hasDocument).toHaveBeenCalled());
      controller.abort(new Error('aborted-during-ensure'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'aborted-during-ensure' });
    } finally {
      docPresent = false;
      hasDocument.mockImplementation(async () => false);
      await resetOffscreenIfMissing().catch(() => {});
      vi.stubGlobal('chrome', originalChrome);
    }
  });

  it('routes through a hidden same-origin offscreen.html iframe + MessageChannel on Firefox MV2 with immediate abort forwarding', async () => {
    const origin = 'moz-extension://test-firefox-id';
    const messageListeners = new Set<(event: MessageEvent) => void>();
    const cancelledIds: string[] = [];
    let hangNextRequest = false;
    let shouldFailFrameLoad = false;

    const frameWindow = {
      postMessage: vi.fn((data: Record<string, unknown>, targetOrigin: string, transfer?: Transferable[]) => {
        expect(targetOrigin).toBe(origin);
        if (data.type === 'shell-extract-cancel') {
          cancelledIds.push(String(data.id));
          return;
        }
        if (data.type === 'shell-extract-document') {
          const port = transfer?.[0] as MessagePort | undefined;
          expect(port).toBeDefined();
          if (hangNextRequest) return;
          const payload = data.kind === 'office'
            ? { result: `fx-office:${String(data.path)}` }
            : { result: `fx-pdf:${String(data.path)}:${String(data.pageRange ?? 'all')}` };
          port!.postMessage(payload);
          port!.close();
        }
      }),
    };

    const mockBody = {
      appendChild: vi.fn((iframe: {
        isConnected: boolean;
        contentWindow: typeof frameWindow;
        errorHandlers: Array<() => void>;
      }) => {
        iframe.isConnected = true;
        queueMicrotask(() => {
          if (shouldFailFrameLoad) {
            for (const fn of iframe.errorHandlers) fn();
            return;
          }
          for (const listener of [...messageListeners]) {
            listener({
              origin,
              source: frameWindow,
              data: { type: 'shell-extract-host-ready' },
            } as unknown as MessageEvent);
          }
        });
      }),
    };

    const fakeDocument = {
      body: mockBody,
      createElement: vi.fn((tag: string) => {
        expect(tag).toBe('iframe');
        const iframe = {
          style: {} as Record<string, string>,
          src: '',
          isConnected: false,
          contentWindow: frameWindow,
          errorHandlers: [] as Array<() => void>,
          addEventListener(type: string, cb: () => void) {
            if (type === 'error') this.errorHandlers.push(cb);
          },
          removeEventListener(type: string, cb: () => void) {
            if (type === 'error') {
              this.errorHandlers = this.errorHandlers.filter((fn) => fn !== cb);
            }
          },
          remove() {
            this.isConnected = false;
          },
        };
        return iframe;
      }),
    };

    const fakeWindow = {
      location: { origin },
      addEventListener(type: string, cb: (event: MessageEvent) => void) {
        if (type === 'message') messageListeners.add(cb);
      },
      removeEventListener(type: string, cb: (event: MessageEvent) => void) {
        if (type === 'message') messageListeners.delete(cb);
      },
    };

    const originalChrome = globalThis.chrome;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    vi.stubGlobal('chrome', {
      runtime: { getURL: (p: string) => `${origin}/${p}` },
    });
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', fakeDocument);

    try {
      const extractor = createDefaultShellDocumentExtractor({ maxChars: 2048 });

      // 1. 首次加载失败时不缓存坏 promise，后续调用可恢复重试
      shouldFailFrameLoad = true;
      await expect(extractor.extractOfficeText(`${ROOT}/report.xlsx`)).rejects.toThrow(/Failed to load/i);

      // 2. 正常挂载并复用单个隐藏 iframe 完成 Office & PDF 提取
      shouldFailFrameLoad = false;
      const office = await extractor.extractOfficeText(`${ROOT}/report.xlsx`);
      expect(office).toBe(`fx-office:${ROOT}/report.xlsx`);
      const pdf = await extractor.extractPdfText(`${ROOT}/paper.pdf`, { pageRange: '1-3' });
      expect(pdf).toBe(`fx-pdf:${ROOT}/paper.pdf:1-3`);
      expect(fakeDocument.createElement).toHaveBeenCalledTimes(2); // 1 次失败 + 1 次成功复用

      // 3. 挂起请求时中止立即拒绝并向 iframe 转发 shell-extract-cancel
      hangNextRequest = true;
      const controller = new AbortController();
      const pending = extractor.extractPdfText(`${ROOT}/paper.pdf`, {
        pageRange: '2',
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(frameWindow.postMessage).toHaveBeenCalledTimes(3));
      const hungId = String((frameWindow.postMessage.mock.calls[2][0] as { id: string }).id);
      controller.abort(new Error('fx-cancelled'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'fx-cancelled' });
      expect(cancelledIds).toEqual([hungId]);
    } finally {
      resetHiddenFrameHost();
      vi.stubGlobal('chrome', originalChrome);
      vi.stubGlobal('window', originalWindow);
      vi.stubGlobal('document', originalDocument);
    }
  });

  it('prevents concurrent dead-frame clobbering, synchronously cancels in-flight iframe loads on reset, and closes untransferred MessagePort port2', async () => {
    const origin = 'moz-extension://test-firefox-concurrency';
    const messageListeners = new Set<(event: MessageEvent) => void>();
    const createdIframes: Array<{
      isConnected: boolean;
      removedCount: number;
      contentWindow: { postMessage: ReturnType<typeof vi.fn> };
      errorHandlers: Array<() => void>;
    }> = [];
    let holdFrameReady = false;
    let throwOnNextPostMessage = false;
    const cancelledIds: string[] = [];

    const makeFrameWindow = () => ({
      postMessage: vi.fn((data: Record<string, unknown>, targetOrigin: string, transfer?: Transferable[]) => {
        expect(targetOrigin).toBe(origin);
        if (data.type === 'shell-extract-cancel') {
          cancelledIds.push(String(data.id));
          return;
        }
        if (throwOnNextPostMessage) {
          throwOnNextPostMessage = false;
          throw new Error('postMessage failed before transfer');
        }
        if (data.type === 'shell-extract-document') {
          const port = transfer?.[0] as MessagePort;
          port.postMessage({ result: `ok:${String(data.path)}` });
          port.close();
        }
      }),
    });

    const fakeDocument = {
      body: {
        appendChild: vi.fn((iframe: (typeof createdIframes)[number]) => {
          iframe.isConnected = true;
          if (!holdFrameReady) {
            queueMicrotask(() => {
              if (!iframe.isConnected) return;
              for (const listener of [...messageListeners]) {
                listener({
                  origin,
                  source: iframe.contentWindow,
                  data: { type: 'shell-extract-host-ready' },
                } as unknown as MessageEvent);
              }
            });
          }
        }),
      },
      createElement: vi.fn(() => {
        const iframe = {
          style: {} as Record<string, string>,
          src: '',
          isConnected: false,
          removedCount: 0,
          contentWindow: makeFrameWindow(),
          errorHandlers: [] as Array<() => void>,
          addEventListener(type: string, cb: () => void) {
            if (type === 'error') this.errorHandlers.push(cb);
          },
          removeEventListener(type: string, cb: () => void) {
            if (type === 'error') {
              this.errorHandlers = this.errorHandlers.filter((fn) => fn !== cb);
            }
          },
          remove() {
            this.isConnected = false;
            this.removedCount += 1;
          },
        };
        createdIframes.push(iframe);
        return iframe;
      }),
    };

    const fakeWindow = {
      location: { origin },
      addEventListener(type: string, cb: (event: MessageEvent) => void) {
        if (type === 'message') messageListeners.add(cb);
      },
      removeEventListener(type: string, cb: (event: MessageEvent) => void) {
        if (type === 'message') messageListeners.delete(cb);
      },
    };

    const originalChrome = globalThis.chrome;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const originalMessageChannel = globalThis.MessageChannel;
    const port2CloseSpies: Array<ReturnType<typeof vi.fn>> = [];

    class SpyMessageChannel extends originalMessageChannel {
      constructor() {
        super();
        const origClose = this.port2.close.bind(this.port2);
        const spy = vi.fn(() => origClose());
        this.port2.close = spy;
        port2CloseSpies.push(spy);
      }
    }

    vi.stubGlobal('chrome', {
      runtime: { getURL: (p: string) => `${origin}/${p}` },
    });
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', fakeDocument);
    vi.stubGlobal('MessageChannel', SpyMessageChannel);

    try {
      const extractor = createDefaultShellDocumentExtractor();

      // 1. 首次建立宿主，随后模拟该 iframe 意外断开连接，再由两个并发调用方同时触发恢复：
      //    只能创建一个新 iframe，且第二个调用方不得 clobber 第一个刚创建好的新宿主。
      expect(await extractor.extractOfficeText(`${ROOT}/report.xlsx`)).toBe(`ok:${ROOT}/report.xlsx`);
      expect(createdIframes).toHaveLength(1);
      createdIframes[0].isConnected = false;

      const [r1, r2] = await Promise.all([
        extractor.extractOfficeText(`${ROOT}/report.xlsx`),
        extractor.extractPdfText(`${ROOT}/paper.pdf`),
      ]);
      expect(r1).toBe(`ok:${ROOT}/report.xlsx`);
      expect(r2).toBe(`ok:${ROOT}/paper.pdf`);
      expect(createdIframes).toHaveLength(2);
      expect(createdIframes[1].isConnected).toBe(true);

      // 2. postMessage 抛错（port2 未成功移交）时必须关闭 port2 且不得投递 shell-extract-cancel
      const spiesBeforeThrow = port2CloseSpies.length;
      throwOnNextPostMessage = true;
      await expect(extractor.extractOfficeText(`${ROOT}/report.xlsx`)).rejects.toThrow('postMessage failed before transfer');
      expect(port2CloseSpies.length).toBe(spiesBeforeThrow + 1);
      expect(port2CloseSpies[spiesBeforeThrow]).toHaveBeenCalledTimes(1);
      expect(cancelledIds).toEqual([]);

      // 3. iframe 加载挂起期间调用 resetHiddenFrameHost()：同步清理定时器、移除 message 监听、卸载 iframe 并拒绝等待者
      holdFrameReady = true;
      const inFlight = extractor.extractOfficeText(`${ROOT}/report.xlsx`);
      expect(messageListeners.size).toBe(1);
      const loadingIframe = createdIframes[createdIframes.length - 1];
      expect(loadingIframe.isConnected).toBe(true);

      resetHiddenFrameHost();
      expect(messageListeners.size).toBe(0);
      expect(loadingIframe.isConnected).toBe(false);
      await expect(inFlight).rejects.toThrow(/was reset/i);

      // 4. 初始化阶段同步抛错（如 chrome.runtime.getURL 抛错）：不得泄漏 message 监听，且不得永久缓存坏 promise
      holdFrameReady = false;
      const getUrlMock = vi.fn((p: string) => `${origin}/${p}`);
      getUrlMock.mockImplementationOnce(() => {
        throw new Error('extension context invalidated');
      });
      vi.stubGlobal('chrome', {
        runtime: { getURL: getUrlMock },
      });
      await expect(extractor.extractOfficeText(`${ROOT}/report.xlsx`)).rejects.toThrow('extension context invalidated');
      expect(messageListeners.size).toBe(0);
      // 下一次调用立即恢复正常，无残留坏缓存
      expect(await extractor.extractOfficeText(`${ROOT}/report.xlsx`)).toBe(`ok:${ROOT}/report.xlsx`);

      // 5. ready 消息刚 resolve 后、调用方微任务恢复前被 resetHiddenFrameHost() 卸载时，
      //    不得向已卸载 iframe 投递 MessagePort 造成永久挂起，必须明确拒绝并可恢复
      resetHiddenFrameHost();
      holdFrameReady = true;
      const racePromise = extractor.extractOfficeText(`${ROOT}/report.xlsx`);
      const raceIframe = createdIframes[createdIframes.length - 1];
      for (const listener of [...messageListeners]) {
        listener({
          origin,
          source: raceIframe.contentWindow,
          data: { type: 'shell-extract-host-ready' },
        } as unknown as MessageEvent);
      }
      // 在 racePromise 恢复前同步调用 resetHiddenFrameHost()
      resetHiddenFrameHost();
      await expect(racePromise).rejects.toThrow(/was reset/i);
      expect(raceIframe.contentWindow.postMessage).not.toHaveBeenCalled();

      holdFrameReady = false;
      expect(await extractor.extractOfficeText(`${ROOT}/report.xlsx`)).toBe(`ok:${ROOT}/report.xlsx`);
    } finally {
      resetHiddenFrameHost();
      vi.stubGlobal('MessageChannel', originalMessageChannel);
      vi.stubGlobal('chrome', originalChrome);
      vi.stubGlobal('window', originalWindow);
      vi.stubGlobal('document', originalDocument);
    }
  });
});
