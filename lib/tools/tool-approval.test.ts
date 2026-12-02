import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import type { BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { createPermissionGate, type RequestDecisionFn } from '@/lib/agent/tool-permissions';
import { vfs } from '@/lib/persistence/vfs';
import { tabTool } from './tab';
import { chromeApiTool } from './chrome-api-tool';
import { createPackageBrowserTabsTool } from './package-browser-tabs';
import { readPageTool } from './read-page';
import { sessionSkillRoot } from './vfs-whitelist';
import { bindToolApproval, consumeToolApproval, manual } from './tool-approval';

describe('the consumed approval check at the VFS mutation lock', () => {
  it.each(['queued', 'revalidating'] as const)('prevents a write after cancellation while %s', async (phase) => {
    const path = `/tmp/approved-output-${phase}.txt`;
    const holder = `/tmp/approval-lock-holder-${phase}.txt`;
    const args = { path };
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let checks = 0;
    bindToolApproval('output', args, async () => {}, {
      action: manual('Save output'),
      revalidate: async () => {
        if (++checks === 2 && phase === 'revalidating') {
          entered.resolve();
          await release.promise;
        }
      },
    }, controller.signal);
    const approval = await consumeToolApproval('output', args);
    const preceding = phase === 'queued' ? vfs.writeFile(holder, 'holder', 'utf8', async () => {
      entered.resolve();
      await release.promise;
    }) : undefined;
    const write = vfs.writeFile(path, 'output', 'utf8', approval?.check);
    const rejected = expect(write).rejects.toThrow('cancelled before mutation');
    try {
      await entered.promise;
      controller.abort(new Error('cancelled before mutation'));
      release.resolve();
      await rejected;
      await preceding;
      expect(await vfs.exists(path)).toBe(false);
    } finally {
      release.resolve();
      await vfs.rm(holder, { force: true });
      await vfs.rm(path, { force: true });
    }
  });
});

describe('approval for opening web tabs', () => {
  function tabCall(args: { action: 'open'; url: string; active?: boolean }): BeforeToolCallContext {
    return {
      toolCall: { type: 'toolCall', id: 'tab-open', name: tabTool.name, arguments: args },
      args,
      context: { systemPrompt: '', messages: [], tools: [tabTool] },
    } as unknown as BeforeToolCallContext;
  }

  it.each(['ask', 'assist', 'full'] as const)('%s opens HTTP(S) tabs in the background without asking', async (policy) => {
    const decide = vi.fn<RequestDecisionFn>(async () => 'once');
    const create = vi.fn(async () => ({ id: 1, windowId: 1 }));
    vi.stubGlobal('chrome', { tabs: { create } });
    try {
      const gate = createPermissionGate([], decide, () => policy);
      const args = { action: 'open', url: 'https://example.com/' } as const;

      expect(await gate(tabCall(args))).toBeUndefined();
      await tabTool.execute('tab-open', args);

      expect(decide).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledExactlyOnceWith({ url: args.url, active: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['ask', 'assist', 'full'] as const)('%s applies its foreground policy and blocks non-web URLs', async (policy) => {
    const decide = vi.fn<RequestDecisionFn>(async () => 'once');
    const gate = createPermissionGate([], decide, () => policy);

    expect(await gate(tabCall({ action: 'open', url: 'https://example.com/', active: true }))).toBeUndefined();
    expect(await gate(tabCall({ action: 'open', url: 'file:///tmp/example' }))).toMatchObject({ block: true });
    expect(decide).toHaveBeenCalledTimes(policy === 'full' ? 0 : 1);
  });
});

describe('browser and network operations under the three approval policies', () => {
  it('remembers implicit capture approval for the active tab only', async () => {
    let activeTab = 1;
    const captureVisibleTab = vi.fn(async () => 'data:image/png;base64,example');
    vi.stubGlobal('chrome', {
      tabs: {
        query: async () => [{ id: activeTab, windowId: 10 }],
        get: async (id: number) => ({ url: `https://example.com/${id}` }),
        captureVisibleTab,
      },
    });
    try {
      const decide = vi.fn<RequestDecisionFn>(async () => 'always');
      const gate = createPermissionGate([], decide, () => 'full');
      const capture = async (id: string) => {
        const args = { namespace: 'tabs', method: 'captureVisibleTab', args: [] };
        expect(await gate({
          toolCall: { id, name: 'chrome_api', arguments: args }, args, context: {},
        } as unknown as BeforeToolCallContext)).toBeUndefined();
        return chromeApiTool.execute(id, args);
      };
      await capture('capture-1');
      await capture('capture-2');
      activeTab = 2;
      await capture('capture-3');
      expect(decide.mock.calls.map(([request]) => request.toolCallId)).toEqual(['capture-1', 'capture-3']);
      expect(captureVisibleTab.mock.calls).toEqual([[10], [10], [10]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['ask', 'assist', 'full'] as const)('%s applies consistently to browser and network actions', async (policy) => {
    const decide = vi.fn<RequestDecisionFn>(async request => request.toolName === 'package_browser_tabs' ? 'always' : 'once');
    const sessionId = '12345678-1234-1234-1234-123456789012';
    const gate = createPermissionGate([], decide, () => policy, sessionId);
    const archiveDir = sessionSkillRoot(sessionId, 'browser-python-demo');
    const readPage = vi.spyOn(readPageTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'Example page content' }], details: {},
    });
    vi.stubGlobal('chrome', {
      tabs: { get: vi.fn(async () => ({ url: 'https://example.com/' })) },
      webNavigation: { getFrame: vi.fn(async () => ({ url: 'https://example.com/', documentId: 'doc' })) },
      offscreen: { hasDocument: async () => true },
      runtime: { sendMessage: async () => ({ bytes: [0x50, 0x4b, 0x05, 0x06] }) },
    });
    const packageArgs = { tabIds: [1], name: 'browser-test' };
    const cases = [
      ['tab', { action: 'switch', tabId: 1 }],
      ['tab', { action: 'close', tabId: 1 }],
      ['tab', { action: 'reload', tabId: 1 }],
      ['read_page', { tabId: 1, outputPath: `/workspaces/${sessionId}/browser-approval-page.md` }],
      ['pdf', { tabId: 1, action: 'info' }],
      ['pdf', { tabId: 1, action: 'read' }],
      ['pdf', { tabId: 1, action: 'search' }],
      ['screenshot', { tabId: 1 }],
      ['interact', { tabId: 1, action: 'sequence', steps: [{ action: 'scroll' }, { action: 'wait' }] }],
      ['package_browser_tabs', packageArgs],
      ['chrome_api', { namespace: 'tabs', method: 'create', args: [{ url: 'https://example.com/' }] }],
      ['chrome_api', { namespace: 'tabs', method: 'create', args: [{ url: 'about:blank' }] }],
      ['chrome_api', { namespace: 'tabs', method: 'update', args: [1, { active: true }] }],
      ['chrome_api', { namespace: 'tabs', method: 'remove', args: [1] }],
      ['chrome_api', { namespace: 'bookmarks', method: 'getTree', args: [] }],
    ] as const;
    try {
      for (const [name, args] of cases) {
        const call = {
          toolCall: { id: name, name, arguments: args },
          args,
          context: {},
        } as unknown as BeforeToolCallContext;
        expect(await gate(call)).toBeUndefined();
        if (name === 'package_browser_tabs') {
          await createPackageBrowserTabsTool(sessionId).execute(name, packageArgs);
          expect(await vfs.readdir(archiveDir)).toEqual([expect.stringMatching(/^browser-test-.*\.zip$/)]);
        }
      }
      expect(decide).toHaveBeenCalledTimes(policy === 'full' ? 0 : cases.length + 1);
      decide.mockClear();
      const repeat = {
        toolCall: { id: 'package-repeat', name: 'package_browser_tabs', arguments: packageArgs },
        args: packageArgs,
        context: {},
      } as unknown as BeforeToolCallContext;
      expect(await gate(repeat)).toBeUndefined();
      await createPackageBrowserTabsTool(sessionId).execute('package-repeat', packageArgs);
      expect(await vfs.readdir(archiveDir)).toHaveLength(2);
      expect(decide).not.toHaveBeenCalled();
      for (const [id, name, args] of [
        ['page-script', 'execute_js', { tabId: 1, code: 'document.title' }],
        ['script-external-write', 'execute_js', { tabId: 1, code: 'document.title', outputPath: '/tmp/outside-workspace.md' }],
        ['interaction', 'interact', { tabId: 1, action: 'sequence', steps: [{ action: 'wait' }, { action: 'click' }] }],
        ['page-external-write', 'read_page', { tabId: 1, outputPath: '/tmp/outside-workspace.md' }],
      ] as const) {
        const call = { toolCall: { id, name, arguments: args }, args, context: {} } as unknown as BeforeToolCallContext;
        expect(await gate(call)).toBeUndefined();
      }
      expect(decide.mock.calls.map(([request]) => request.toolCallId)).toEqual([
        'script-external-write', 'interaction', 'page-external-write',
      ]);
    } finally {
      readPage.mockRestore();
      await vfs.rm(archiveDir, { force: true, recursive: true });
      vi.unstubAllGlobals();
    }
  });
});
