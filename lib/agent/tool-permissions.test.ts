import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { fsSaveUrlTool } from '@/lib/tools/fs-save-url';
import { fsCreateFileTool } from '@/lib/tools/fs-create-file';
import { fsRenameTool } from '@/lib/tools/fs-rename';
import { vfs } from '@/lib/persistence/vfs';
import { createSessionRunCode } from '@/lib/tools/run-code';
import { createSessionAskUserTool } from '@/lib/tools/ask-user';
import { pythonAlwaysAllow } from '@/lib/persistence/storage';
import { sanitizeApprovalCode } from '@/lib/agent/approval-policy';
import {
  createPermissionGate,
  describePermission,
  PERMISSION_DENIED_REASON,
  PERMISSION_DISMISSED_REASON,
  type ToolGate,
  type PermissionDecision,
  type PermissionRequest,
  type PermissionRequestDetails,
  type RequestDecisionFn,
} from '@/lib/agent/tool-permissions';
import { CHROME_API_WHITELIST } from '@/lib/tools/chrome-api-whitelist';
import type { AgentTool, BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { registerMcpApprovalScope } from '@/lib/tools/tool-approval';

// describePermission 依赖 `t`，而 fakeBrowser 不实现 chrome.i18n.getMessage。
// Mock 成「回显 key（+ 拼接占位参数）」，这样能直接断言「选了哪个 key、pattern
// 有没有拼进去」——测的是路由逻辑本身，不耦合具体译文（译文改了不该让测试挂）。
vi.mock('@/lib/i18n', () => ({
  t: (key: string, subs?: unknown[]) => (subs && subs.length ? `${key}|${subs.join(',')}` : key),
}));

// 构造一个最小 BeforeToolCallContext —— gate 只读 toolCall.name / toolCall.id / args。
function ctx(name: string, id: string, args: unknown): BeforeToolCallContext {
  return {
    toolCall: { type: 'toolCall', id, name, arguments: args },
    args,
    // 下面两个字段 gate 不读，给占位以满足类型。
    assistantMessage: { role: 'assistant', content: [] },
    context: { systemPrompt: '', messages: [], tools: [] },
  } as unknown as BeforeToolCallContext;
}

// 一个可配置的假 ToolGate。
function fakeGate(
  toolName: string,
  check: ToolGate['check'],
  persistGrant: ToolGate['persistGrant'] = vi.fn(async () => {}),
  discard: ToolGate['discard'] = vi.fn(),
): ToolGate {
  return { toolName, check, persistGrant, discard };
}

const REQUEST: PermissionRequestDetails = {
  title: 'Skill x wants to run y',
  permissions: ['chrome.cookies'],
};

describe('createPermissionGate — 放行 / 阻断分流', () => {
  it('无匹配 gate → 放行（返回 undefined），不调 requestDecision', async () => {
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'once');
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }))],
      requestDecision,
    );
    const result = await gate(ctx('other_tool', 'c1', {}));
    expect(result).toBeUndefined();
    expect(requestDecision).not.toHaveBeenCalled();
  });

  it('gate.check 说无需授权 → 放行，不弹窗', async () => {
    const requestDecision = vi.fn(async () => 'once' as PermissionDecision);
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: false }))],
      requestDecision,
    );
    const result = await gate(ctx('run_skill', 'c1', {}));
    expect(result).toBeUndefined();
    expect(requestDecision).not.toHaveBeenCalled();
  });

  it('需授权 + 用户 once → 放行，不持久化', async () => {
    const persistGrant = vi.fn(async () => {});
    const requestDecision = vi.fn(async () => 'once' as PermissionDecision);
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }), persistGrant)],
      requestDecision,
    );
    const result = await gate(ctx('run_skill', 'c1', {}));
    expect(result).toBeUndefined();
    expect(requestDecision).toHaveBeenCalledTimes(1);
    expect(persistGrant).not.toHaveBeenCalled();
  });

  it('需授权 + 用户 always → 放行，且 persistGrant 被调用', async () => {
    const persistGrant = vi.fn(async () => {});
    const requestDecision = vi.fn(async () => 'always' as PermissionDecision);
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }), persistGrant)],
      requestDecision,
    );
    const result = await gate(ctx('run_skill', 'c1', { skill: 's' }));
    expect(result).toBeUndefined();
    expect(persistGrant).toHaveBeenCalledTimes(1);
    // persistGrant 拿到原始 args 与受信 toolCallId，不依赖展示 request 反推身份。
    expect(persistGrant).toHaveBeenCalledWith({ skill: 's' }, 'c1');
  });

  it('需授权 + 用户 denied → 阻断（block + 拒绝 reason），不持久化', async () => {
    const persistGrant = vi.fn(async () => {});
    const requestDecision = vi.fn(async () => 'denied' as PermissionDecision);
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }), persistGrant)],
      requestDecision,
    );
    const result = await gate(ctx('run_skill', 'c1', {}));
    expect(result).toEqual({ block: true, reason: PERMISSION_DENIED_REASON });
    expect(persistGrant).not.toHaveBeenCalled();
  });

  it('需授权 + 用户 dismissed（发消息绕过）→ 阻断（block + dismissed reason）', async () => {
    const requestDecision = vi.fn(async () => 'dismissed' as PermissionDecision);
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }))],
      requestDecision,
    );
    const result = await gate(ctx('run_skill', 'c1', {}));
    expect(result).toEqual({ block: true, reason: PERMISSION_DISMISSED_REASON });
  });
});

describe('createPermissionGate — 安全不变式', () => {
  it('needsGrant 为 true 却没给 request → 失败关闭（throw），绝不 fail open', async () => {
    const requestDecision = vi.fn(async () => 'once' as PermissionDecision);
    const gate = createPermissionGate(
      // 故意的 gate 实现 bug：声称需要授权却不给 request。
      [fakeGate('run_skill', async () => ({ needsGrant: true }))],
      requestDecision,
    );
    await expect(gate(ctx('run_skill', 'c1', {}))).rejects.toThrow(/needsGrant but returned no request/);
    expect(requestDecision).not.toHaveBeenCalled();
  });

  it('身份（toolCallId / toolName）由 context 派生，policy 不参与', async () => {
    let seen: { toolCallId: string; toolName: string } | null = null;
    const requestDecision = vi.fn<RequestDecisionFn>(async (req: PermissionRequest) => {
      seen = { toolCallId: req.toolCallId, toolName: req.toolName };
      return 'once';
    });
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }))],
      requestDecision,
    );
    await gate(ctx('run_skill', 'call-42', {}));
    expect(seen).toEqual({ toolCallId: 'call-42', toolName: 'run_skill' });
  });

  it('hook 收到的 AbortSignal 原样转交给 requestDecision', async () => {
    // 取消契约：用户点停止 / 会话销毁靠这个 signal 让 bridge 尽快结束。
    // 若这里漏传 signal，停止时会卡在一个永不结束的授权请求后面。
    let seenSignal: AbortSignal | undefined;
    const requestDecision = vi.fn<RequestDecisionFn>(async (_req, signal) => {
      seenSignal = signal;
      return 'once';
    });
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }))],
      requestDecision,
    );
    const controller = new AbortController();
    await gate(ctx('run_skill', 'c1', {}), controller.signal);
    expect(seenSignal).toBe(controller.signal);
  });

  it('always 分支 persistGrant 抛错 → 向上传播（失败关闭，不静默放行）', async () => {
    // persistGrant 由 gate policy 实现；门禁层不吞它的异常。本测试钉住「门禁
    // 不 catch-and-allow」这一行为——若将来要改成「持久化失败仍放行」，会在这里
    // 显式失败，提醒重新评估安全语义。
    const persistGrant = vi.fn(async () => {
      throw new Error('storage write failed');
    });
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'always');
    const gate = createPermissionGate(
      [fakeGate('run_skill', async () => ({ needsGrant: true, request: REQUEST }), persistGrant)],
      requestDecision,
    );
    await expect(gate(ctx('run_skill', 'c1', {}))).rejects.toThrow(/storage write failed/);
  });

  it('把 toolCallId 传给 check 与 persistGrant，使授权绑定到单次调用', async () => {
    const check = vi.fn(async () => ({ needsGrant: true, request: REQUEST }));
    const persistGrant = vi.fn(async () => {});
    const gate = createPermissionGate(
      [fakeGate('run_skill', check, persistGrant)],
      vi.fn(async () => 'always' as PermissionDecision),
    );

    await gate(ctx('run_skill', 'call-bound', { skill: 's' }));

    expect(check).toHaveBeenCalledWith({ skill: 's' }, 'call-bound', []);
    expect(persistGrant).toHaveBeenCalledWith({ skill: 's' }, 'call-bound');
  });

  it.each(['denied', 'dismissed'] as const)('%s 时丢弃该调用的授权快照', async (decision) => {
    const discard = vi.fn();
    const gate = createPermissionGate(
      [fakeGate(
        'run_skill',
        async () => ({ needsGrant: true, request: REQUEST }),
        vi.fn(async () => {}),
        discard,
      )],
      vi.fn(async () => decision),
    );

    await gate(ctx('run_skill', 'call-denied', {}));

    expect(discard).toHaveBeenCalledWith('call-denied');
  });

  it('等待授权抛错时丢弃该调用的授权快照', async () => {
    const discard = vi.fn();
    const gate = createPermissionGate(
      [fakeGate(
        'run_skill',
        async () => ({ needsGrant: true, request: REQUEST }),
        vi.fn(async () => {}),
        discard,
      )],
      vi.fn(async () => { throw new Error('aborted'); }),
    );

    await expect(gate(ctx('run_skill', 'call-aborted', {}))).rejects.toThrow('aborted');
    expect(discard).toHaveBeenCalledWith('call-aborted');
  });
});

describe('describePermission — 权限 token → 人话路由', () => {
  it('已知 token 路由到对应的 i18n key', () => {
    expect(describePermission('chrome.cookies')).toBe('chat.permission.perm.chromeCookies');
    expect(describePermission('page.executeJs')).toBe('chat.permission.perm.pageExecuteJs');
    expect(describePermission('vfs.read')).toBe('chat.permission.perm.vfsRead');
    expect(describePermission('vfs.write')).toBe('chat.permission.perm.vfsWrite');
    expect(describePermission('bgFetch')).toBe('chat.permission.perm.bgFetchAny');
    expect(describePermission('shell.readonly')).toBe('chat.permission.perm.shellReadonly');
    expect(describePermission('shell.write')).toBe('chat.permission.perm.shellWrite');
    expect(describePermission('shell.destructive')).toBe('chat.permission.perm.shellDestructive');
  });

  it('sanitizeApprovalCode strips control/BiDi chars, keeps \\n/\\t, and truncates safely at 4 KiB UTF-8', () => {
    expect(sanitizeApprovalCode('echo "a\u202e\x1b[31m\rb"\n\techo ok')).toBe('echo "a[31mb"\n\techo ok');
    const longEmoji = '🔥'.repeat(1200);
    const truncated = sanitizeApprovalCode(longEmoji);
    expect(truncated.endsWith('…')).toBe(true);
    expect(truncated.isWellFormed()).toBe(true);
    expect(new TextEncoder().encode(truncated).byteLength).toBeLessThanOrEqual(4096);
  });

  it('11 个白名单 chrome namespace 各有专属 key（由白名单驱动，穷举）', () => {
    // 用 CHROME_API_WHITELIST 当事实来源：任何一个 namespace 落到 fallback
    // （即文案与 namespace 名不专属对应）都会在这里失败，避免漏配。
    const expected: Record<string, string> = {
      tabs: 'chromeTabs',
      windows: 'chromeWindows',
      alarms: 'chromeAlarms',
      webNavigation: 'chromeWebNavigation',
      bookmarks: 'chromeBookmarks',
      history: 'chromeHistory',
      cookies: 'chromeCookies',
      topSites: 'chromeTopSites',
      sessions: 'chromeSessions',
      downloads: 'chromeDownloads',
      notifications: 'chromeNotifications',
    };
    const whitelistNamespaces = Object.keys(CHROME_API_WHITELIST).sort();
    // 守卫：白名单若新增 namespace 而这里没补 expected，立即失败。
    expect(whitelistNamespaces).toEqual(Object.keys(expected).sort());
    for (const [ns, suffix] of Object.entries(expected)) {
      expect(describePermission(`chrome.${ns}`)).toBe(`chat.permission.perm.${suffix}`);
    }
  });

  it('bgFetch:<pattern> 路由到 pattern key 并把 pattern 拼进占位', () => {
    expect(describePermission('bgFetch:https://api.example.com/*')).toBe(
      'chat.permission.perm.bgFetchPattern|https://api.example.com/*',
    );
  });

  it('空 bgFetch: pattern 落到原样回显（不伪装成空作用域说明）', () => {
    expect(describePermission('bgFetch:')).toBe('bgFetch:');
  });

  it('白名单外的 chrome.<ns> → fallback key（带 ns 占位）', () => {
    expect(describePermission('chrome.notInWhitelist')).toBe(
      'chat.permission.perm.chromeFallback|notInWhitelist',
    );
  });

  it('完全未知 token → 原样回显', () => {
    expect(describePermission('totally.unknown')).toBe('totally.unknown');
  });
});

describe('turn approval policy', () => {
  it('requires one-time approval for unknown operations in ask and none in assist', async () => {
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'once');
    const gate = createPermissionGate([], requestDecision, () => 'ask');
    expect(await createPermissionGate([], requestDecision, () => 'assist')(ctx('unknown_tool', 'c0', {}))).toBeUndefined();
    expect(requestDecision).not.toHaveBeenCalled();

    expect(await gate(ctx('unknown_tool', 'c1', { secret: 'private payload' }))).toBeUndefined();
    expect(requestDecision).toHaveBeenCalledWith(expect.objectContaining({
      toolCallId: 'c1',
      toolName: 'unknown_tool',
      requestId: expect.any(String),
      allowAlways: true,
      alwaysInConversation: true,
    }), undefined);
    expect(JSON.stringify(requestDecision.mock.calls)).not.toContain('private payload');
  });

  it('remembers approvals across targets of the same tool only in the current chat in ask', async () => {
    const policy = 'ask';
    const decide = vi.fn<RequestDecisionFn>().mockResolvedValueOnce('always').mockResolvedValue('once');
    const gate = createPermissionGate([], decide, () => policy);
    const tool = (id: string, name: string, scope: string) => ctx(name, id, { scope });
    const parallel = [
      gate(tool('first', 'unknown_tool', 'approved')),
      gate(tool('parallel', 'unknown_tool', 'approved')),
    ];
    expect(await Promise.all(parallel)).toEqual([undefined, undefined]);
    expect(decide).toHaveBeenCalledTimes(1);
    await gate(tool('different-target', 'unknown_tool', 'different'));
    await gate(tool('once-again', 'unknown_tool', 'different'));
    await gate(tool('different-tool', 'another_tool', 'approved'));
    const anotherChat = createPermissionGate([], decide, () => policy);
    await anotherChat(tool('other-chat', 'unknown_tool', 'approved'));
    expect(decide.mock.calls.map(([request]) => request.toolCallId)).toEqual([
      'first', 'different-tool', 'other-chat',
    ]);
  });
});

describe('approval boundaries', () => {
  it.each(['ask', 'assist'] as const)('keeps business questions free and deletion manual in %s', async (policy) => {
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], requestDecision, () => policy);

    expect(await gate(ctx('ask_user', 'question', { question: 'Choose an option' }))).toBeUndefined();
    expect(await gate(ctx('fs_delete', 'delete', { path: '/tmp/obsolete.txt' }))).toMatchObject({ block: true });
    expect(requestDecision.mock.calls.map(([request]) => request.title)).toEqual(['Delete /tmp/obsolete.txt']);
  });

  it('still waits for the user to answer a model question in full access', async () => {
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], requestDecision, () => 'full');
    const { tool, bridge } = createSessionAskUserTool();
    const args = { questions: [{ id: 'route', question: 'Which option?' }] };
    expect(await gate(ctx(tool.name, 'question', args))).toBeUndefined();
    const result = tool.execute('question', args);
    expect(bridge.getPending()?.toolCallId).toBe('question');
    expect(requestDecision).not.toHaveBeenCalled();
    const answers = { route: { selected: [], free_text: 'Use the alternate route', skipped: false } };
    bridge.resolve({ answers });
    expect((await result).details.answers).toEqual(answers);
  });

  it('shows a download host and destination without exposing its credentials or payload', async () => {
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'always');
    const gate = createPermissionGate([], requestDecision, () => 'ask');
    expect(await gate(ctx('fs_save_url', 'download', {
      url: 'https://alice:password@example.org/private/key?token=secret#fragment',
      dest: '/tmp/report.json',
      init: { method: 'POST', body: 'private content', headers: { Authorization: 'Bearer token' } },
    }))).toBeUndefined();
    expect(requestDecision.mock.calls[0][0]).toMatchObject({
      title: expect.stringContaining('https://example.org'),
      allowAlways: true,
    });
    expect(requestDecision.mock.calls[0][0].title).toContain('/tmp/report.json');
    expect(JSON.stringify(requestDecision.mock.calls)).not.toMatch(/alice|password|private|secret|Bearer|fragment/);
  });

  it('blocks an unsupported Chrome operation before prompting', async () => {
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'once');
    const gate = createPermissionGate([], requestDecision, () => 'full');
    expect(await gate(ctx('chrome_api', 'chrome', { namespace: 'debugger', method: 'attach' }))).toMatchObject({ block: true });
    expect(requestDecision).not.toHaveBeenCalled();
  });
});

describe('runtime script capabilities', () => {
  it.each([
    ['ask', 'python', true], ['ask', 'javascript', true],
    ['assist', 'python', false], ['assist', 'javascript', false],
    ['full', 'python', false], ['full', 'javascript', false],
  ] as const)('uses %s for offline %s even with an existing grant', async (policy, language, prompts) => {
    await pythonAlwaysAllow.setValue(true);
    try {
      const { gate: codeGate } = createSessionRunCode();
      const requestDecision = vi.fn<RequestDecisionFn>(async () => 'denied');
      const gate = createPermissionGate([codeGate], requestDecision, () => policy);
      const result = await gate(ctx('run_code', 'script', { language, code: 'private_source = 42' }));
      expect(result?.block === true).toBe(prompts);
      expect(requestDecision).toHaveBeenCalledTimes(prompts ? 1 : 0);
      expect(JSON.stringify(requestDecision.mock.calls)).not.toContain('private_source');
    } finally {
      await pythonAlwaysAllow.setValue(false);
    }
  });
});

describe('execution after approval', () => {
  it('does not follow a download redirect to an unapproved target', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Redirect blocked'));
    try {
      const args = { url: 'https://approved.example/report', dest: '/tmp/report.json' };
      const gate = createPermissionGate([], async () => 'once', () => 'full');
      expect(await gate(ctx('fs_save_url', 'download', args))).toBeUndefined();
      await expect(fsSaveUrlTool.execute('download', args)).rejects.toThrow();
      expect(fetch).toHaveBeenCalledWith(args.url, expect.objectContaining({ redirect: 'error' }));
    } finally {
      fetch.mockRestore();
    }
  });

  it('only creates a workspace file once when two calls pass preflight concurrently', async () => {
    const sessionId = '12345678-1234-1234-1234-123456789012';
    const path = `/workspaces/${sessionId}/create-once.txt`;
    const requestDecision = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], requestDecision, () => 'assist', sessionId);
    const first = { path, content: 'first' };
    const second = { path, content: 'second' };
    try {
      expect(await gate(ctx('fs_create_file', 'first', first))).toBeUndefined();
      expect(await gate(ctx('fs_create_file', 'second', second))).toBeUndefined();
      const results = await Promise.allSettled([
        fsCreateFileTool.execute('first', first),
        fsCreateFileTool.execute('second', second),
      ]);
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
      expect(await vfs.readFile(path, 'utf8')).toBe('first');
      expect(requestDecision).not.toHaveBeenCalled();
    } finally {
      await vfs.rm(path, { force: true });
    }
  });
});

it('invalidates approval if the deletion target appears while the card is pending', async () => {
  const path = '/tmp/deletion-target-changed.txt';
  const requestDecision = vi.fn<RequestDecisionFn>(async () => {
    await vfs.writeFile(path, 'new contents');
    return 'once';
  });
  const gate = createPermissionGate([], requestDecision, () => 'assist');
  try {
    const result = await gate(ctx('fs_delete', 'delete-changed', { path }));
    expect(result).toMatchObject({ block: true, reason: expect.stringMatching(/changed/i) });
    expect(await vfs.readFile(path, 'utf8')).toBe('new contents');
  } finally {
    await vfs.rm(path, { force: true });
  }
});

it('expires a one-time runtime approval as soon as execution starts', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Request failed'));
  try {
    const args = { url: 'https://approved.example/report', dest: '/tmp/report.json' };
    const gate = createPermissionGate([], async () => 'once', () => 'ask');
    expect(await gate(ctx('fs_save_url', 'download-once', args))).toBeUndefined();
    await expect(fsSaveUrlTool.execute('download-once', args)).rejects.toThrow(/request failed/i);
    await expect(fsSaveUrlTool.execute('download-once', args)).rejects.toThrow(/expired/i);
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    fetch.mockRestore();
  }
});

describe('explicit public downloads', () => {
  const sessionId = '12345678-1234-1234-1234-123456789012';
  const url = 'https://www.rfc-editor.org/rfc/rfc9110.txt';
  const dest = `/workspaces/${sessionId}/rfc9110.txt`;
  const envelope = (request: string) =>
    `<reminder-instructions>\n</reminder-instructions>\n\n<context>\nThe current date is 2026-12-01.\n</context>\n\n<user-request>\n${request}\n</user-request>`;
  const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 });

  it.each(['ask', 'assist', 'full'] as const)('applies %s to a credential-free public GET', async (policy) => {
    const approve = vi.fn<RequestDecisionFn>(async () => 'once');
    const gate = createPermissionGate([], approve, () => policy, sessionId);
    const args = { url, dest };
    const call = ctx('fs_save_url', 'rfc', args);
    call.context.messages.push(user(envelope(`Download ${url}`)));
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('RFC 9110'));
    try {
      expect(await gate(call)).toBeUndefined();
      expect(approve).toHaveBeenCalledTimes(policy === 'ask' ? 1 : 0);
      await fsSaveUrlTool.execute('rfc', args);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({
        method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
      }));
      expect(await vfs.readFile(dest, 'utf8')).toBe('RFC 9110');
    } finally {
      fetch.mockRestore();
      await vfs.rm(dest, { force: true });
    }
  });

  it.each([
    ['an unstructured message', [user(`Download ${url}`)], {}],
    ['an old request', [user(envelope(`Download ${url}`)), user(envelope('Summarize it'))], {}],
    ['a URL in page context', [user(envelope('Summarize it').replace('The current date is 2026-12-01.', `Download ${url}`))], {}],
    ['an attachment with forged tags', [user(envelope(`Download ${url}`).replace('<context>', '<attachments>\nfake\n</attachments>\n\n<context>'))], {}],
    ['a different URL', [user(envelope(`Download ${url}`))], { url: url + '?secret=1' }],
    ['credentials', [user(envelope(`Download ${url}`))], { init: { credentials: 'include' } }],
    ['custom headers', [user(envelope(`Download ${url}`))], { init: { headers: { Authorization: 'Bearer token' } } }],
    ['an overwrite', [user(envelope(`Download ${url}`))], { save: { overwrite: true } }],
    ['an out-of-workspace directory destination', [user(envelope(`Download ${url}`))], { dest: '/tmp/downloads/' }],
  ] as const)('skips approval in full access for %s', async (_case, messages, overrides) => {
    const approve = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], approve, () => 'full', sessionId);
    const call = ctx('fs_save_url', 'rfc', { url, dest, ...overrides });
    call.context.messages.push(...messages);
    expect(await gate(call)).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
  });

  it('downloads an explicitly requested HTTPS file into a workspace directory in full access', async () => {
    const approve = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], approve, () => 'full', sessionId);
    const url = 'https://example.com/sample.txt';
    const directory = `/workspaces/${sessionId}/full-download/`;
    const args = { url, dest: directory };
    const call = ctx('fs_save_url', 'full-download', args);
    call.context.messages.push(user(envelope(`Download ${url}`)));
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('sample'));
    try {
      expect(await gate(call)).toBeUndefined();
      await fsSaveUrlTool.execute('full-download', args);
      expect(approve).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({
        method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      }));
      expect(await vfs.readFile(directory + 'sample.txt', 'utf8')).toBe('sample');
    } finally {
      fetch.mockRestore();
      await vfs.rm(directory, { recursive: true, force: true });
    }
  });
});

it('reuses an "always" decision for the same tool with different arguments but not for another undeclared tool under ask', async () => {
  const policy = 'ask';
  const keys = new Set<string>();
  const grants = { has: async (key: string) => keys.has(key), add: async (key: string) => { keys.add(key); } };
  const decide = vi.fn<RequestDecisionFn>(async (_request, _signal, save) => {
    await save?.();
    return 'always';
  });
  const gate = createPermissionGate([], decide, () => policy, undefined, grants);
  expect(await gate(ctx('mcp__github__get_file_contents', 'first', { path: 'a.md' }))).toBeUndefined();
  expect(await gate(ctx('mcp__github__get_file_contents', 'second', { path: 'b.md' }))).toBeUndefined();
  expect(await gate(ctx('mcp__github__get_file_contents', 'third', { path: 'c/d.md' }))).toBeUndefined();
  expect(decide).toHaveBeenCalledTimes(1);
  expect(decide.mock.calls[0][0]).toMatchObject({ allowAlways: true, title: 'Run mcp__github__get_file_contents' });
  // 未声明服务器范围的其他工具不共享授权。
  expect(await gate(ctx('mcp__github__create_issue', 'other', { title: 'x' }))).toBeUndefined();
  expect(decide).toHaveBeenCalledTimes(2);
});

it('reuses an "always" decision across tools of the same registered MCP server under ask', async () => {
  const decide = vi.fn<RequestDecisionFn>(async () => 'always');
  const gate = createPermissionGate([], decide, () => 'ask');
  const server = ['server-1', 1, 'http', 'none'];
  const tools = ['get_file', 'create_issue'].map(name => {
    const tool = { name: `mcp__github__${name}`, label: name } as unknown as AgentTool<any>;
    registerMcpApprovalScope(tool, [...server, name, {}]);
    return tool;
  });
  const otherServer = { name: 'mcp__other__get_file', label: 'get_file' } as unknown as AgentTool<any>;
  registerMcpApprovalScope(otherServer, ['server-2', 1, 'http', 'none', 'get_file', {}]);
  const call = (tool: AgentTool<any>, id: string) => {
    const context = ctx(tool.name, id, { q: id });
    (context.context as { tools: unknown[] }).tools = [tool];
    return gate(context);
  };
  expect(await call(tools[0], 'a')).toBeUndefined();
  expect(await call(tools[1], 'b')).toBeUndefined();
  expect(decide).toHaveBeenCalledTimes(1);
  expect(await call(otherServer, 'c')).toBeUndefined();
  expect(decide).toHaveBeenCalledTimes(2);
});

it.each([
  ['fs_save_url overwrite', 'fs_save_url', (path: string) => ({ url: 'https://example.com/x.txt', dest: path, save: { overwrite: true } })],
  ['screenshot outputPath', 'screenshot', (path: string) => ({ tabId: 1, outputPath: path })],
] as const)('asks in assist when %s replaces an existing file (delete class)', async (_case, name, makeArgs) => {
  const sessionId = '12345678-1234-1234-1234-123456789012';
  const path = `/workspaces/${sessionId}/overwrite-${name}.txt`;
  await vfs.writeFile(path, 'old');
  vi.stubGlobal('chrome', {
    tabs: { get: async () => ({ url: 'https://example.com/' }) },
    webNavigation: { getFrame: async () => ({ url: 'https://example.com/', documentId: 'doc' }) },
  });
  try {
    const decide = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], decide, () => 'assist', sessionId);
    expect(await gate(ctx(name, 'overwrite', makeArgs(path)))).toMatchObject({ block: true });
    expect(decide).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    await vfs.rm(path, { force: true });
  }
});

it('applies a mid-turn switch to full access to queued parallel calls', async () => {
  let policy: 'ask' | 'full' = 'ask';
  let release!: (decision: PermissionDecision) => void;
  const decide = vi.fn<RequestDecisionFn>(() => new Promise(resolve => { release = resolve; }));
  const gate = createPermissionGate([], decide, () => policy);
  const first = gate(ctx('mcp__github__get_file_contents', 'first', { path: 'a.md' }));
  const second = gate(ctx('mcp__github__create_issue', 'second', { title: 'x' }));
  await vi.waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
  policy = 'full';
  release('once');
  expect(await first).toBeUndefined();
  expect(await second).toBeUndefined();
  expect(decide).toHaveBeenCalledTimes(1);
});

it('re-gates the next call after switching from full access back to ask', async () => {
  let policy: 'ask' | 'full' = 'full';
  const decide = vi.fn<RequestDecisionFn>(async () => 'denied');
  const gate = createPermissionGate([], decide, () => policy);
  expect(await gate(ctx('mcp__github__create_issue', 'full-call', { title: 'x' }))).toBeUndefined();
  policy = 'ask';
  expect(await gate(ctx('mcp__github__create_issue', 'ask-call', { title: 'y' }))).toMatchObject({ block: true });
  expect(decide).toHaveBeenCalledTimes(1);
});

it('reuses an "always" delete decision across different targets in the conversation', async () => {
  const decide = vi.fn<RequestDecisionFn>(async () => 'always');
  const gate = createPermissionGate([], decide, () => 'ask');
  expect(await gate(ctx('fs_delete', 'del-a', { path: '/tmp/a.txt' }))).toBeUndefined();
  expect(await gate(ctx('fs_delete', 'del-b', { path: '/tmp/b.txt' }))).toBeUndefined();
  expect(decide).toHaveBeenCalledTimes(1);
});

it('reuses an "always" fs_save_url decision per origin across destinations under ask', async () => {
  const decide = vi.fn<RequestDecisionFn>(async () => 'always');
  const gate = createPermissionGate([], decide, () => 'ask');
  const save = (id: string, url: string, dest: string) => gate(ctx('fs_save_url', id, { url, dest }));
  expect(await save('first', 'https://raw.example.com/a/SKILL.md', '/home/user/.cebian/skills/demo/SKILL.md')).toBeUndefined();
  // 同一网站、不同目标路径：不再询问
  expect(await save('same-origin', 'https://raw.example.com/b/run.js', '/tmp/other-place/run.js')).toBeUndefined();
  expect(decide).toHaveBeenCalledTimes(1);
  // 换一个网站：重新询问
  expect(await save('other-origin', 'https://cdn.example.org/a/SKILL.md', '/home/user/.cebian/skills/demo/SKILL.md')).toBeUndefined();
  expect(decide.mock.calls.map(([request]) => request.toolCallId)).toEqual(['first', 'other-origin']);
});

it('does not reuse a "once" decision for later calls', async () => {
  const decide = vi.fn<RequestDecisionFn>(async () => 'once');
  const gate = createPermissionGate([], decide, () => 'ask');
  await gate(ctx('mcp__github__get_file_contents', 'first', { path: 'a.md' }));
  await gate(ctx('mcp__github__get_file_contents', 'second', { path: 'b.md' }));
  expect(decide).toHaveBeenCalledTimes(2);
});

it('allows deletion, overwrite moves and sensitive APIs in full access while still rejecting invalid moves', async () => {
  const sessionId = '12345678-1234-1234-1234-123456789012';
  const dir = `/workspaces/${sessionId}/full-approval-test`;
  const source = dir + '/source.txt';
  const existing = dir + '/existing.txt';
  await vfs.writeFile(source, 'source');
  await vfs.writeFile(existing, 'keep');
  const approve = vi.fn<RequestDecisionFn>(async () => 'denied');
  const gate = createPermissionGate([], approve, () => 'full', sessionId);
  vi.stubGlobal('chrome', {
    tabs: {
      query: async () => [{ id: 1 }],
      get: async () => ({ url: 'https://example.com/' }),
    },
  });
  try {
    expect(await gate(ctx('fs_mkdir', 'create-dir', { path: dir + '/new' }))).toBeUndefined();
    expect(await gate(ctx('fs_rename', 'move-safe', { old_path: source, new_path: dir + '/vacant.txt' }))).toBeUndefined();
    const invalidMove = { old_path: dir, new_path: dir + '/nested/renamed' };
    expect(await gate(ctx('fs_rename', 'move-into-self', invalidMove))).toMatchObject({ block: true, reason: expect.stringContaining('descendants') });
    await expect(fsRenameTool.execute('move-into-self', invalidMove)).rejects.toThrow('descendants');
    expect(await vfs.readFile(source, 'utf8')).toBe('source');
    expect(await vfs.exists(dir + '/nested')).toBe(false);
    expect(approve).not.toHaveBeenCalled();
    expect(await gate(ctx('fs_delete', 'delete-source', { path: source }))).toBeUndefined();
    expect(await gate(ctx('fs_rename', 'move-overwrite', { old_path: source, new_path: existing }))).toBeUndefined();
    expect(await gate(ctx('chrome_api', 'read-cookie', { namespace: 'cookies', method: 'getAll', args: [{}] }))).toBeUndefined();
    expect(await gate(ctx('chrome_api', 'close-many', { namespace: 'tabs', method: 'remove', args: [[1, 2]] }))).toBeUndefined();
    expect(await gate(ctx('chrome_api', 'capture-active', { namespace: 'tabs', method: 'captureVisibleTab', args: [] }))).toBeUndefined();
    expect(await gate(ctx('chrome_api', 'reload-active', { namespace: 'tabs', method: 'reload', args: [] }))).toBeUndefined();
    expect(await gate(ctx('mcp__tool', 'external-tool', {}))).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    await vfs.rm(dir, { recursive: true, force: true });
  }
});
