import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import type { BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { createPermissionGate, type RequestDecisionFn } from '@/lib/agent/tool-permissions';
import { vfs } from '@/lib/persistence/vfs';
import { tabTool } from './tab';
import { trackPageTool } from './track-page-tool';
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
    const create = vi.fn(async () => ({ id: 1, windowId: 1, pendingUrl: 'https://example.com/' }));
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
    expect(decide).toHaveBeenCalledTimes(policy === 'ask' ? 1 : 0);
  });
});

describe('browser and network operations under the three approval policies', () => {
  it('将预检绑定的文档交给实时审批状态，不写入审批卡片', async () => {
    const url = 'https://example.org/';
    vi.stubGlobal('chrome', {
      tabs: { get: async () => ({ url }), query: async () => [{ id: 7 }] },
      webNavigation: { getFrame: async () => ({ url, documentId: 'doc-A' }) },
    });
    try {
      const decide = vi.fn<RequestDecisionFn>(async () => 'denied');
      const gate = createPermissionGate([], decide, () => 'ask');
      for (const [name, args] of [
        ['interact', { action: 'click', tabId: 7 }],
        ['tab', { action: 'reload', tabId: 7 }],
        ['chrome_api', { namespace: 'tabs', method: 'reload', args: [7] }],
        ['chrome_api', { namespace: 'tabs', method: 'reload', args: [] }],
      ] as const) {
        await gate({ toolCall: { id: crypto.randomUUID(), name, arguments: args }, args, context: {} } as unknown as BeforeToolCallContext);
      }
      expect(decide.mock.calls.map(call => call.slice(3))).toEqual(Array(4).fill([7, 'doc-A']));
      expect(JSON.stringify(decide.mock.calls.map(call => call[0]))).not.toContain('doc-A');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('targets the bound web MCP tab during approval without trusting an argument or a shared tool name', async () => {
    const decide = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], decide, () => 'ask');
    const name = 'browser_mcp__lookup_001';
    const tool = { ...readPageTool, name };
    const first = trackPageTool('first', tool, 7, 'doc-A');
    const second = trackPageTool('second', tool, 8, 'doc-B');
    for (const candidate of [first, second, tool]) {
      const args = { tabId: 99, documentId: 'untrusted' };
      await gate({
        toolCall: { id: crypto.randomUUID(), name, arguments: args }, args, context: { tools: [candidate] },
      } as unknown as BeforeToolCallContext);
    }
    expect(decide.mock.calls.map(call => call[3])).toEqual([7, 8, undefined]);
    expect(decide.mock.calls.map(call => call[4])).toEqual(['doc-A', 'doc-B', undefined]);
  });

  it.each(['ask'] as const)('reuses %s interaction approval across actions, tabs, frames and sites in one conversation', async policy => {
    let url = 'https://app.example/first';
    const decide = vi.fn<RequestDecisionFn>();
    const keys = new Set<string>();
    const persisted = {
      has: async (key: string) => keys.has(key),
      add: async (key: string) => { keys.add(key); },
    };
    decide.mockImplementation(async (_request, _signal, save) => {
      if (keys.size) return 'once';
      await save?.();
      return 'always';
    });
    vi.stubGlobal('chrome', {
      tabs: { get: async () => ({ url }) },
      webNavigation: { getFrame: async () => ({ url, documentId: url }) },
    });
    const call = (id: string, args: Record<string, unknown>, tabId = 7) => {
      const params = { ...args, tabId };
      return {
        toolCall: { id, name: 'interact', arguments: params }, args: params, context: {},
      } as unknown as BeforeToolCallContext;
    };
    try {
      const gate = createPermissionGate([], decide, () => policy, undefined, persisted);
      expect(await gate(call('sequence-first', { action: 'sequence', steps: [{ action: 'click', selector: '#first' }] }))).toBeUndefined();
      expect(decide.mock.calls[0][3]).toBe(7);
      url = 'https://app.example/next';
      const reopened = createPermissionGate([], decide, () => policy, undefined, persisted);
      const openArgs = { action: 'open', active: true, url: 'https://search.example/results' };
      expect(await reopened({ ...call('open-result', openArgs), args: openArgs,
        toolCall: { type: 'toolCall', id: 'open-result', name: 'tab', arguments: openArgs } })).toBeUndefined();
      const apiOpen = call('api-open-result', { namespace: 'tabs', method: 'create', args: [{ url: openArgs.url }] });
      apiOpen.toolCall.name = 'chrome_api';
      expect(await reopened(apiOpen)).toBeUndefined();
      const reload = call('reload', { action: 'reload' });
      reload.toolCall.name = 'tab';
      expect(await reopened(reload)).toBeUndefined();
      const apiReload = call('api-reload', { namespace: 'tabs', method: 'reload', args: [7] });
      apiReload.toolCall.name = 'chrome_api';
      expect(await reopened(apiReload)).toBeUndefined();
      expect(await reopened(call('wait-navigation', { action: 'wait_navigation' }))).toBeUndefined();
      expect(await reopened(call('keys', { action: 'keypress', key: 'Enter' }))).toBeUndefined();
      expect(await reopened(call('sequence', { action: 'sequence', steps: [{ action: 'type', selector: '#input', text: 'new input' }] }))).toBeUndefined();
      expect(await reopened(call('scroll', { action: 'scroll' }))).toBeUndefined();
      expect(await reopened(call('other-frame', { action: 'click', selector: '#first', frameId: 2 }))).toBeUndefined();
      expect(await reopened(call('other-tab', { action: 'click', selector: '#first' }, 8))).toBeUndefined();
      url = 'https://other.example/';
      expect(await reopened(call('other-site', { action: 'click', selector: '#first' }))).toBeUndefined();
      url = 'https://app.example/next';
      const otherChat = createPermissionGate([], decide, () => policy);
      expect(await otherChat(call('other-chat', { action: 'click', selector: '#first' }))).toBeUndefined();
      expect(decide.mock.calls.map(([request]) => request.toolCallId)).toEqual([
        'sequence-first', 'other-chat',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shares page interaction approval when scrolling is authorized first', async () => {
    const url = 'https://app.example/page';
    vi.stubGlobal('chrome', {
      tabs: { get: async () => ({ url }) },
      webNavigation: { getFrame: async () => ({ url, documentId: 'document' }) },
    });
    try {
      const decide = vi.fn<RequestDecisionFn>().mockResolvedValueOnce('always').mockResolvedValueOnce('denied');
      const gate = createPermissionGate([], decide, () => 'ask');
      const call = (action: 'scroll' | 'click') => {
        const args = { action, tabId: 1 };
        return gate({ toolCall: { id: action, name: 'interact', arguments: args }, args, context: {} } as unknown as BeforeToolCallContext);
      };
      expect(await call('scroll')).toBeUndefined();
      expect(await call('click')).toBeUndefined();
      expect(decide).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reuses implicit capture approval across tabs in the conversation', async () => {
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
      const gate = createPermissionGate([], decide, () => 'ask');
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
      expect(decide.mock.calls.map(([request]) => request.toolCallId)).toEqual(['capture-1']);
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
      // 「请求批准」：未声明范围的浏览器类授权按工具区分，打包的「总是允许」不扩散到 chrome_api；
      // 「帮我批准」「完全访问」不询问。
      expect(decide).toHaveBeenCalledTimes(policy === 'ask' ? cases.length + 1 : 0);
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
      expect(decide.mock.calls.map(([request]) => request.toolCallId)).toEqual(policy !== 'ask' ? [] : [
        'page-script', 'script-external-write', 'interaction', 'page-external-write',
      ]);
    } finally {
      readPage.mockRestore();
      await vfs.rm(archiveDir, { force: true, recursive: true });
      vi.unstubAllGlobals();
    }
  });
});
