import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

describe('policy-managed executeInPage RPC', () => {
  it.each(['same document', 'navigation during approval', 'navigation before injection', 'missing document ID', 'document appears later'] as const)(
    'enforces document binding with %s', async (scenario) => {
      let documentId = scenario === 'missing document ID' || scenario === 'document appears later' ? undefined : 'approved-document';
      const url = 'https://example.com/page';
      const executeScript = vi.fn(async () => [{ result: 'approved page' }]);
      const attach = vi.fn();
      const addListener = vi.fn<(listener: (message: unknown, sender: chrome.runtime.MessageSender) => boolean) => void>();
      const response = Promise.withResolvers<{ result?: string; error?: string }>();
      const runtime = {
        id: 'test-extension',
        getURL: (path: string) => 'chrome-extension://test-extension/' + path,
        onMessage: { addListener },
        sendMessage: vi.fn(async (msg: { result?: string; error?: string }) => response.resolve(msg)),
      };
      vi.stubGlobal('chrome', {
        runtime,
        scripting: { executeScript },
        debugger: { attach },
        tabs: { get: async () => ({ url }) },
        webNavigation: { getFrame: async () => ({ url, documentId }) },
      });
      vi.resetModules();
      const { openProjectSkillCapabilities } = await import('./sandbox-rpc');
      const authorize = vi.fn(async () => {
        if (scenario === 'navigation during approval') documentId = 'replacement-document';
      });
      const { identifySkillPageDocument } = await import('./tool-approval');
      const pageDocumentId = await identifySkillPageDocument(7, ['page.executeJs']);
      const run = openProjectSkillCapabilities(
        'run', 'test-skill', '12345678-1234-1234-1234-123456789012', ['page.executeJs'], 7, authorize, pageDocumentId,
      );
      if (scenario === 'navigation before injection' || scenario === 'document appears later') documentId = 'replacement-document';
      try {
        const message = { type: 'sandbox:page_exec', id: 'run', callId: 'page', code: 'return document.title', tabId: 99 };
        const sender = { id: runtime.id, url: runtime.getURL('offscreen.html') };
        for (const [listener] of addListener.mock.calls) listener(message, sender);
        const reply = await response.promise;
        if (scenario === 'same document') {
          expect(reply.result).toBe('approved page');
          expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ kind: 'browserNetwork', permissions: ['page.executeJs'] }), expect.any(AbortSignal));
          expect(executeScript).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            target: { tabId: 7, documentIds: ['approved-document'] },
          }));
        } else {
          expect(reply.error).toMatch(/changed|cannot be bound/);
          expect(executeScript).not.toHaveBeenCalled();
        }
        expect(attach).not.toHaveBeenCalled();
      } finally {
        run.dispose();
      }
    },
  );
});

it('lets a Skill create and update files in its workspace while checking deletion and preventing traversal', async () => {
  const addListener = vi.fn<(listener: (message: unknown, sender: chrome.runtime.MessageSender) => boolean) => void>();
  type Reply = { type: string; error?: string };
  const sendMessage = vi.fn<(message: Reply) => Promise<void>>();
  const runtime = {
    id: 'test-extension',
    getURL: (path: string) => 'chrome-extension://test-extension/' + path,
    onMessage: { addListener },
    sendMessage,
  };
  vi.stubGlobal('chrome', { runtime });
  vi.resetModules();
  const { openProjectSkillCapabilities } = await import('./sandbox-rpc');
  const { vfs } = await import('@/lib/persistence/vfs');
  const authorize = vi.fn(async () => { throw new Error('Deletion denied'); });
  expect(() => openProjectSkillCapabilities(
    'reserved-workspace', 'uploads', '12345678-1234-1234-1234-123456789012', ['vfs.write'], undefined, authorize,
  )).toThrow(/reserved for attachments/);
  const run = openProjectSkillCapabilities(
    'workspace-run', 'work-test', '12345678-1234-1234-1234-123456789012', ['vfs.write'], undefined, authorize,
  );
  const root = run.configuration.vfsRoot!;
  const sender = { id: runtime.id, url: runtime.getURL('offscreen.html') };
  const call = (method: string, ...args: unknown[]) => {
    const reply = Promise.withResolvers<Reply>();
    sendMessage.mockImplementation(async message => {
      if (message.type === 'sandbox:vfs_result') reply.resolve(message);
    });
    for (const [listener] of addListener.mock.calls) {
      listener({ type: 'sandbox:vfs_call', id: 'workspace-run', callId: method, method, args }, sender);
    }
    return reply.promise;
  };
  try {
    expect((await call('writeFile', '.', 'invalid')).error).toMatch(/inside the Skill workspace/);
    expect((await call('mkdir', 'backup')).error).toBeUndefined();
    expect((await call('writeFile', 'backup/status.json', 'first')).error).toBeUndefined();
    expect((await call('writeFile', 'backup/status.json', 'second')).error).toBeUndefined();
    expect(await vfs.readFile(root + '/backup/status.json', 'utf8')).toBe('second');
    expect((await call('writeFile', '../outside.json', 'invalid')).error).toBeTruthy();
    expect(authorize).not.toHaveBeenCalled();
    expect((await call('unlink', 'backup/status.json')).error).toBe('Deletion denied');
    expect(authorize).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'delete', permissions: ['vfs.write'] }),
      expect.any(AbortSignal),
      expect.any(Array),
    );
    expect(await vfs.readFile(root + '/backup/status.json', 'utf8')).toBe('second');
  } finally {
    run.dispose();
    await vfs.rm(root, { recursive: true, force: true });
  }
});
