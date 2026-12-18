import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Agent, AgentEvent, AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  getSupportedThinkingLevels,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { getBuiltinModels, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import { Type } from 'typebox';
import { createCompactionSummaryMessage } from '@/lib/agent/compaction-summary';
import { toModel } from '@/lib/providers/custom-models';
import { resolveModel } from '@/lib/providers/resolve-model';
import { clampChatThinkingLevel, getChatThinkingLevels } from '@/lib/providers/thinking-levels';
import { readMagpieThinking } from '@/lib/providers/magpie-thinking';
import { createCebianAgent, type AgentPreamble } from './factory';
import { DEFAULT_SYSTEM_PROMPT, NO_TOOLS_NOTE, RUN_CODE_NOTE, RUN_SHELL_NOTE } from './system-prompt';

const model: Model<Api> = {
  id: 'test-model',
  name: 'Test',
  api: 'openai-completions',
  provider: 'openai',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function echoTool(name: string, onExecute?: () => void): AgentTool<any> {
  return {
    name,
    label: name,
    description: `${name} tool`,
    parameters: Type.Object({}),
    execute: async () => {
      onExecute?.();
      return { content: [{ type: 'text', text: `${name} ok` }], details: {} };
    },
  };
}

function assistant(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    timestamp: Date.now(),
  };
}

/** 按顺序回放预设回复的假 provider，并记录每次请求收到的 transcript。 */
function scriptedStream(replies: AssistantMessage[]) {
  const requests: Message[][] = [];
  const streamFn = (_model: Model<Api>, context: TranscriptContext) => {
    requests.push([...context.messages]);
    const message = replies[requests.length - 1] ?? assistant([{ type: 'text', text: 'done' }], 'stop');
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
    });
    return stream;
  };
  return { requests, streamFn };
}

function userMessage(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
}

function toolNames(message: Message | undefined): string[] {
  return message?.role === 'system' ? (message.toolsAdded ?? []).map((tool) => tool.name) : [];
}

it('uses the popup preamble and text-only history for a selection turn on the same agent', async () => {
  let selectionPrompt: string | undefined = 'Answer about the selection';
  const agent = createCebianAgent({
    model,
    thinkingLevel: 'off',
    preamble: { systemPrompt: 'Sidebar instructions', tools: [echoTool('sidebar_tool')] },
    getSelectionPrompt: () => selectionPrompt,
    messages: [
      userMessage('<memories>private context</memories>\n<user-request>Earlier question</user-request>'),
      assistant([{ type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text: 'Earlier answer' }], 'stop'),
    ],
  });
  const { requests, streamFn } = scriptedStream([]);
  agent.streamFunction = streamFn;

  await agent.prompt('Popup question');
  expect(toolNames(requests[0][0])).toEqual([]);
  expect(JSON.stringify(requests[0])).toContain('Answer about the selection');
  expect(JSON.stringify(requests[0])).toContain('Earlier question');
  expect(JSON.stringify(requests[0])).not.toMatch(/private context|private reasoning|Sidebar instructions/);

  selectionPrompt = undefined;
  await agent.prompt('Sidebar question');
  expect(toolNames(requests[1][0])).toEqual(['sidebar_tool']);
  expect(JSON.stringify(requests[1])).toContain('Sidebar instructions');
});

/** 经 pi-ai 真实的 streamSimple 发出一次请求：onPayload 抓请求体，fetch 处抓请求头后抛错保持离线。 */
async function captureRequest(agent: Agent, text: string): Promise<{ payload: unknown; headers: Headers }> {
  const payloads: unknown[] = [];
  const headers: Headers[] = [];
  const originalStream = agent.streamFunction;
  agent.streamFunction = (m, context, options) =>
    originalStream(m, context, {
      ...options,
      apiKey: 'test-key',
      onPayload: (payload) => {
        payloads.push(payload);
        return undefined;
      },
      fetch: async (_url, init) => {
        headers.push(new Headers(init?.headers));
        throw new Error('offline');
      },
    });
  try {
    await agent.prompt(text);
  } finally {
    agent.streamFunction = originalStream;
  }
  expect(headers).toHaveLength(1);
  return { payload: payloads[0], headers: headers[0] };
}

it.each(['openai-completions', 'openai-responses'] as const)('sends Ultra and Max separately over %s', async magpieProtocol => {
  const definition = { modelId: 'vendor/new-model', name: 'New Model', reasoning: false };
  const provider = { id: 'magpie', name: 'Magpie', baseUrl: 'http://127.0.0.1:3425/v1', magpieProtocol, models: [definition] };
  const magpie = resolveModel({ provider: 'custom:magpie', modelId: definition.modelId }, {}, [provider], {
    fetchedAt: 1,
    models: readMagpieThinking([{ id: definition.modelId, reasoning_levels: ['low', 'max', 'ultra'] }]),
  })!;
  expect(getChatThinkingLevels(magpie)).toEqual(['low', 'max', 'ultra']);
  expect(clampChatThinkingLevel(model, 'ultra')).toEqual('off');
  let useUltra = true;
  const agent = createCebianAgent({
    model: magpie, thinkingLevel: 'max', useUltraThinking: () => useUltra,
    preamble: { systemPrompt: 'You are Cebian.', tools: [] },
  });
  const reasoningPayload = (effort: string) => magpieProtocol === 'openai-completions'
    ? { reasoning_effort: effort } : { reasoning: { effort } };
  expect((await captureRequest(agent, 'Ultra turn')).payload).toMatchObject(reasoningPayload('ultra'));
  expect(agent.state.model.thinkingLevelMap?.max).toBe('max');
  useUltra = false;
  expect((await captureRequest(agent, 'Max turn')).payload).toMatchObject(reasoningPayload('max'));
});

it('restores Max for the tool continuation after leaving Ultra in the same run', async () => {
  const thinkingLevelMap = { max: 'max', ultra: 'ultra' };
  const reasoningModel = { ...model, reasoning: true, thinkingLevelMap };
  let useUltra = true;
  const agent = createCebianAgent({
    model: reasoningModel,
    preamble: { systemPrompt: 'You are Cebian.', tools: [echoTool('echo', () => { useUltra = false; })] },
    thinkingLevel: 'max',
    useUltraThinking: () => useUltra,
  });
  const efforts: string[] = [];
  const stream = agent.streamFunction;
  agent.streamFunction = (m, context, options) => stream(m, context, {
    ...options,
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      efforts.push(JSON.parse(String(init?.body)).reasoning_effort);
      const delta = efforts.length === 1 ? {
        tool_calls: [{ index: 0, id: 'call_echo', type: 'function', function: { name: 'echo', arguments: '{}' } }],
      } : { content: 'Done' };
      const finishReason = efforts.length === 1 ? 'tool_calls' : 'stop';
      const chunk = { id: 'test', choices: [{ index: 0, delta, finish_reason: finishReason }] };
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  await agent.prompt('Run the echo tool.');
  expect(efforts).toEqual(['ultra', 'max']);
});

describe('createCebianAgent · GLM-5.3 Prime', () => {
  it.each([
    ['off', 'low'],
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'high'],
    ['high', 'high'],
    ['xhigh', 'max'],
    ['max', 'max'],
  ] as const)('maps %s to the accepted reasoning_effort %s', async (savedLevel, expected) => {
    const glm = toModel({ id: 'acme', name: 'Acme', baseUrl: 'https://example.invalid/v1', models: [] }, {
      modelId: 'glm-5.3-prime', name: 'GLM-5.3 Prime', reasoning: true, image: false,
    });
    const agent = createCebianAgent({
      model: glm,
      preamble: { systemPrompt: 'You are Cebian.', tools: [] },
      thinkingLevel: clampThinkingLevel(glm, savedLevel),
    });
    const { payload } = await captureRequest(agent, 'hello');
    expect(payload).toMatchObject({ model: 'glm-5.3-prime', reasoning_effort: expected });
    expect(getSupportedThinkingLevels(glm)).toEqual(['low', 'high', 'max']);
  });
});

describe('createCebianAgent · DashScope GLM thinking', () => {
  const dashscope = { id: 'dashscope', name: 'DashScope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: [] };
  const standard = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
  it.each([
    ['glm-5.3', ['low', 'high', 'max']],
    ['glm-5.3-prime', ['low', 'high', 'max']],
    ['ZHIPU/GLM-5.3', ['low', 'high', 'max']],
    ['glm-5.2', [...standard, 'max']],
    ['glm-5.2-fast-preview', [...standard, 'max']],
    ['glm-5.1', standard],
    ['glm-5', standard],
  ] as const)('sends only supported settings for %s, including previously imported models', async (id, levels) => {
    const glm = toModel(dashscope, { modelId: id, name: id, reasoning: false, image: false });
    expect(getSupportedThinkingLevels(glm)).toEqual(levels);
    for (const savedLevel of [...standard, 'max'] as const) {
      const thinkingLevel = clampThinkingLevel(glm, savedLevel);
      const expectedLevel = levels.length === 3
        ? ({ off: 'low', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' } as const)[savedLevel]
        : savedLevel === 'max' && levels.length === 6 ? 'xhigh' : savedLevel;
      expect(thinkingLevel).toBe(expectedLevel);
      const agent = createCebianAgent({
        model: glm,
        preamble: { systemPrompt: 'You are Cebian.', tools: [] },
        thinkingLevel,
      });
      const { payload } = await captureRequest(agent, 'hello');
      expect(payload).toMatchObject({ model: id, enable_thinking: expectedLevel !== 'off' });
      if (expectedLevel === 'off') expect(payload).not.toHaveProperty('reasoning_effort');
      else expect(payload).toHaveProperty('reasoning_effort', expectedLevel);
    }
  });
});

describe('createCebianAgent · DashScope model families', () => {
  it.each([
    ['deepseek-v4.1-flash', 'off', { enable_thinking: false }],
    ['deepseek-v4.1-flash', 'max', { enable_thinking: true, reasoning_effort: 'max' }],
    ['kimi-k3.1-pro', 'medium', { enable_thinking: true, reasoning_effort: 'medium' }],
    ['MiniMax-M2.5', 'minimal', { enable_thinking: true, reasoning_effort: 'minimum' }],
    ['minimax/minimax-m3', 'off', { thinking: { type: 'disabled' }, reasoning_split: true }],
    ['minimax/minimax-m3.1-flash', 'max', { thinking: { type: 'adaptive' }, reasoning_split: true, reasoning_effort: 'max' }],
    ['mindlab/macaron-v1.1-venti', 'xhigh', { enable_thinking: true, reasoning_effort: 'xhigh' }],
    ['qwen4-max', 'xhigh', { enable_thinking: true, reasoning_effort: 'xhigh' }],
    ['qwen3.8-max', 'medium', { enable_thinking: true, reasoning_effort: 'medium' }],
    ['qwen-plus', 'high', { enable_thinking: true, thinking_budget: expect.any(Number) }],
    ['qwen3-coder-flash', 'off', {}],
  ] as const)('serializes %s at %s', async (id, level, fields) => {
    const model = toModel({
      id: 'dashscope', name: 'DashScope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: [],
    }, { modelId: id, name: id, reasoning: false, image: false });
    expect(getSupportedThinkingLevels(model)).toContain(level);
    const agent = createCebianAgent({
      model,
      preamble: { systemPrompt: 'You are Cebian.', tools: [] },
      thinkingLevel: level,
    });
    const { payload } = await captureRequest(agent, 'hello');
    expect(payload).toMatchObject({ model: id, ...fields });
    for (const field of ['thinking', 'enable_thinking', 'thinking_budget', 'reasoning_effort', 'reasoning_split']) {
      if (!(field in fields)) expect(payload).not.toHaveProperty(field);
    }
  });
});

describe('createCebianAgent · system 头', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('每次请求以 system 头开头，且 system 消息从不进入 state 或事件流', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'You are Cebian.', tools: [echoTool('echo')] };
    const agent = createCebianAgent({ model, preamble, thinkingLevel: 'off' });
    const { requests, streamFn } = scriptedStream([
      assistant([{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: {} }], 'toolUse'),
    ]);
    agent.streamFunction = streamFn;
    const roles: string[] = [];
    agent.subscribe((event: AgentEvent) => {
      if (event.type === 'message_end') roles.push(event.message.role);
    });

    await agent.prompt('hi');

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request[0]).toMatchObject({ role: 'system', content: 'You are Cebian.' });
      expect(toolNames(request[0])).toEqual(['echo']);
      expect(request.filter((m) => m.role === 'system')).toHaveLength(1);
    }
    expect(roles).not.toContain('system');
    expect(agent.state.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
  });

  it('run 中途改写 preamble，下一次请求即生效，工具也按新集合执行', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'v1', tools: [] };
    let laterRan = false;
    preamble.tools = [
      echoTool('first', () => {
        preamble.systemPrompt = 'v2';
        preamble.tools = [echoTool('later', () => { laterRan = true; })];
      }),
    ];
    const agent = createCebianAgent({ model, preamble, thinkingLevel: 'off' });
    const { requests, streamFn } = scriptedStream([
      assistant([{ type: 'toolCall', id: 'call-1', name: 'first', arguments: {} }], 'toolUse'),
      assistant([{ type: 'toolCall', id: 'call-2', name: 'later', arguments: {} }], 'toolUse'),
    ]);
    agent.streamFunction = streamFn;

    await agent.prompt('hi');

    expect(requests[0][0]).toMatchObject({ role: 'system', content: 'v1' });
    expect(toolNames(requests[0][0])).toEqual(['first']);
    expect(requests[1][0]).toMatchObject({ role: 'system', content: 'v2' });
    expect(toolNames(requests[1][0])).toEqual(['later']);
    expect(laterRan).toBe(true);
    expect(agent.state.messages.some((m) => m.role === 'system')).toBe(false);
  });

  it('continue()（重试路径）与 steering 消息同样带头，且不往 state 写 system', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [] };
    let agent: ReturnType<typeof createCebianAgent>;
    preamble.tools = [echoTool('echo', () => agent.steer(userMessage('steered')))];
    agent = createCebianAgent({
      model,
      preamble,
      thinkingLevel: 'off',
      messages: [userMessage('retry me')],
    });
    const { requests, streamFn } = scriptedStream([
      assistant([{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: {} }], 'toolUse'),
    ]);
    agent.streamFunction = streamFn;

    await agent.continue();

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request[0]).toMatchObject({ role: 'system', content: 'base' });
      expect(request.filter((m) => m.role === 'system')).toHaveLength(1);
    }
    expect(JSON.stringify(requests[1])).toContain('steered');
    expect(agent.state.messages.some((m) => m.role === 'system')).toBe(false);
  });

  it('同名工具只声明并执行先出现的那个，且不会往 state 插 system 消息', async () => {
    let executed = '';
    const first = { ...echoTool('dup', () => { executed = 'first'; }), description: 'first' };
    const second = { ...echoTool('dup', () => { executed = 'second'; }), description: 'second' };
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [first, second] };
    const agent = createCebianAgent({ model, preamble, thinkingLevel: 'off' });
    const { requests, streamFn } = scriptedStream([
      assistant([{ type: 'toolCall', id: 'call-1', name: 'dup', arguments: {} }], 'toolUse'),
    ]);
    agent.streamFunction = streamFn;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await agent.prompt('hi');

    expect(executed).toBe('first');
    for (const request of requests) {
      const head = request[0];
      expect(head.role === 'system' && head.toolsAdded?.map((tool) => tool.description)).toEqual(['first']);
    }
    expect(agent.state.messages.some((m) => m.role === 'system')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('有压缩摘要时，system 头仍在摘要之前', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [] };
    const summary = createCompactionSummaryMessage('earlier work', 1234, []);
    const agent = createCebianAgent({
      model,
      preamble,
      thinkingLevel: 'off',
      messages: [userMessage('old'), summary],
    });
    const { requests, streamFn } = scriptedStream([]);
    agent.streamFunction = streamFn;

    await agent.prompt('next');

    const [request] = requests;
    expect(request[0]).toMatchObject({ role: 'system', content: 'base' });
    // 摘要降级成 user 消息紧跟在头之后，被折叠掉的 'old' 不再发送
    expect(request.map((m) => m.role)).toEqual(['system', 'user', 'user']);
    expect(JSON.stringify(request)).not.toContain('"old"');
  });

  it('prepareNextTurnWithContext 交回与工具集不一致的 context 时，不会往 state 插 system 消息', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [echoTool('echo')] };
    const agent = createCebianAgent({
      model,
      preamble,
      thinkingLevel: 'off',
      // 模拟调用方按纯对话流重建 context：去掉了 system 头、却沿用了工具集。不经工厂
      // 归一的话，pi 会把「工具变更」当成一条 system 消息插进 transcript。
      prepareNextTurnWithContext: (turn) => ({
        context: {
          ...turn.context,
          messages: [...turn.context.messages.filter((m) => m.role !== 'system'), userMessage('injected')],
        },
      }),
    });
    const { requests, streamFn } = scriptedStream([
      assistant([{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: {} }], 'toolUse'),
    ]);
    agent.streamFunction = streamFn;

    await agent.prompt('hi');

    expect(requests).toHaveLength(2);
    expect(requests[1].filter((m) => m.role === 'system')).toHaveLength(1);
    expect(requests[1][0]).toMatchObject({ role: 'system', content: 'base' });
    expect(agent.state.messages.some((m) => m.role === 'system')).toBe(false);
  });

  it('describes multi-file Python support only when run_code is available to the model', async () => {
    const unrelated = echoTool('echo');
    const preamble: AgentPreamble = { systemPrompt: DEFAULT_SYSTEM_PROMPT, tools: [unrelated, echoTool('run_code')] };
    const agent = createCebianAgent({ model, preamble, thinkingLevel: 'off' });
    const { requests, streamFn } = scriptedStream([
      assistant([{ type: 'text', text: '当前支持多文件 Python 项目。' }], 'stop'),
    ]);
    agent.streamFunction = streamFn;

    await agent.prompt('这个工具目前支持运行整个 Python 项目代码吗？');
    expect(toolNames(requests[0][0])).toEqual(['echo', 'run_code']);
    expect(requests[0][0]).toMatchObject({
      role: 'system',
      content: expect.stringContaining('multi-file Python and JavaScript projects'),
    });
    expect(requests[0][0]).toMatchObject({
      content: expect.stringContaining('project: { type: "vfs", path: "that-directory" }'),
    });

    preamble.tools = [unrelated];
    await agent.prompt('现在还能运行整个 Python 项目吗？');
    expect(toolNames(requests[1][0])).toEqual(['echo']);
    expect(requests[1][0]).toMatchObject({ role: 'system', content: DEFAULT_SYSTEM_PROMPT });
    expect(DEFAULT_SYSTEM_PROMPT).toContain('If run_code is absent');
  });
});

describe('createCebianAgent · 不支持工具调用的模型 (#83)', () => {
  // 自定义模型关掉「工具调用」后，toModel 会在 Model 上挂这个标记
  const chatOnly: Model<Api> = Object.assign({ ...model }, { toolCalling: false });

  /** 一段先调过工具的历史：user → assistant(toolCall) → toolResult → assistant。 */
  function toolHistory(): AgentMessage[] {
    return [
      userMessage('list files'),
      assistant([{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: { path: '/' } }], 'toolUse'),
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'echo',
        content: [{ type: 'text', text: 'echo ok' }],
        isError: false,
        timestamp: Date.now(),
      },
      assistant([{ type: 'text', text: 'done listing' }], 'stop'),
    ];
  }

  function hasToolTraffic(request: Message[]): boolean {
    return request.some(
      (m) => m.role === 'toolResult' || (m.role === 'assistant' && m.content.some((b) => b.type === 'toolCall')),
    );
  }

  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('不声明工具、工具历史改写成文本、提示词追加说明，state 不变', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [echoTool('echo'), echoTool('run_code')] };
    const history = toolHistory();
    const agent = createCebianAgent({ model: chatOnly, preamble, thinkingLevel: 'off', messages: history });
    const { requests, streamFn } = scriptedStream([]);
    agent.streamFunction = streamFn;

    await agent.prompt('next');

    const [request] = requests;
    expect(request[0]).toMatchObject({ role: 'system', content: `base\n\n${NO_TOOLS_NOTE}` });
    expect(toolNames(request[0])).toEqual([]);
    expect(hasToolTraffic(request)).toBe(false);
    const text = JSON.stringify(request);
    expect(text).toContain('[Tool call: echo({\\"path\\":\\"/\\"})]');
    expect(text).toContain('[Tool result: echo]');
    // 只改请求视图：原始工具消息仍在 state 里
    expect(agent.state.messages.slice(0, history.length)).toEqual(history);
  });

  it('压缩摘要保留区里的工具调用同样被改写', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [echoTool('echo')] };
    const summary = createCompactionSummaryMessage('earlier work', 1234, toolHistory().slice(1));
    const agent = createCebianAgent({
      model: chatOnly,
      preamble,
      thinkingLevel: 'off',
      messages: [userMessage('old'), summary],
    });
    const { requests, streamFn } = scriptedStream([]);
    agent.streamFunction = streamFn;

    await agent.prompt('next');

    expect(hasToolTraffic(requests[0])).toBe(false);
    expect(JSON.stringify(requests[0])).toContain('[Tool result: echo]');
  });

  it('工具调用后的回复被中断再继续：请求里 user / assistant 严格交替', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [echoTool('echo')] };
    const history = [...toolHistory().slice(0, 3), assistant([{ type: 'text', text: 'partial' }], 'aborted')];
    const agent = createCebianAgent({ model: chatOnly, preamble, thinkingLevel: 'off', messages: history });
    const { requests, streamFn } = scriptedStream([]);
    agent.streamFunction = streamFn;

    await agent.prompt('next');

    const roles = requests[0].map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    expect(hasToolTraffic(requests[0])).toBe(false);
  });

  const custom = toModel(
    { id: 'p', name: 'P', baseUrl: 'https://example.invalid/v1', models: [] },
    { modelId: 'chat-only', name: 'chat-only', reasoning: true, toolCalling: false },
  );
  const own = (message: AssistantMessage): AssistantMessage => ({ ...message, provider: custom.provider, model: custom.id });

  async function requestBody(history: AgentMessage[]): Promise<{ tools?: unknown; messages: { role: string }[] }> {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [echoTool('echo')] };
    const agent = createCebianAgent({ model: custom, preamble, thinkingLevel: 'off', messages: history });
    const { payload } = await captureRequest(agent, 'next');
    return payload as { tools?: unknown; messages: { role: string }[] };
  }

  function expectPlainAlternating(body: { tools?: unknown; messages: { role: string }[] }): void {
    expect(body.tools).toBeUndefined();
    const roles = body.messages.map((m) => m.role).filter((role) => role !== 'system');
    expect(roles).not.toContain('tool');
    expect(roles[0]).toBe('user');
    expect(roles.every((role, i) => i === 0 || role !== roles[i - 1])).toBe(true);
  }

  it('真实请求体：工具轮、只有思考的截断回复、空回复之后，无工具协议且严格交替', async () => {
    expectPlainAlternating(
      await requestBody([
        userMessage('list files'),
        own(assistant([{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: {} }], 'toolUse')),
        toolHistory()[2],
        own(assistant([{ type: 'thinking', thinking: 'still thinking' }], 'length')),
        userMessage('again'),
        own(assistant([], 'stop')),
      ]),
    );
  });

  it('真实请求体：空字符串 user 合并、正文只剩未配对代理字符的回复之后仍严格交替', async () => {
    const stringUser = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp: Date.now() });
    expectPlainAlternating(
      await requestBody([
        stringUser(''),
        own(assistant([{ type: 'text', text: 'partial' }], 'aborted')),
        stringUser(''),
        own(assistant([{ type: 'text', text: 'answer' }], 'stop')),
      ]),
    );
    expectPlainAlternating(
      await requestBody([userMessage('first'), own(assistant([{ type: 'text', text: '\uD800' }], 'stop'))]),
    );
  });

  it('真实请求体：历史里有空 user 消息时仍以 user 开头、严格交替', async () => {
    const emptyUser = (): AgentMessage => ({ role: 'user', content: [], timestamp: Date.now() });
    expectPlainAlternating(
      await requestBody([emptyUser(), own(assistant([{ type: 'text', text: 'hi' }], 'stop'))]),
    );
    expectPlainAlternating(
      await requestBody([
        userMessage('first'),
        own(assistant([{ type: 'text', text: 'one' }], 'stop')),
        emptyUser(),
        own(assistant([{ type: 'text', text: 'two' }], 'stop')),
      ]),
    );
  });

  it('同一会话切回支持工具的模型后，工具声明与工具消息恢复原样', async () => {
    const preamble: AgentPreamble = { systemPrompt: 'base', tools: [echoTool('echo')] };
    const agent = createCebianAgent({ model: chatOnly, preamble, thinkingLevel: 'off', messages: toolHistory() });
    const { requests, streamFn } = scriptedStream([]);
    agent.streamFunction = streamFn;

    await agent.prompt('chat only');
    agent.state.model = model;
    await agent.prompt('with tools');

    expect(hasToolTraffic(requests[0])).toBe(false);
    expect(requests[1][0]).toMatchObject({ role: 'system', content: 'base' });
    expect(toolNames(requests[1][0])).toEqual(['echo']);
    expect(hasToolTraffic(requests[1])).toBe(true);
  });
});

describe('createCebianAgent · 请求归因', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  // 模型经 resolveModel 解析，与运行时一致（OpenRouter 的 Cebian 归因头由它写进 model.headers）
  async function requestHeaders(provider: string): Promise<Headers> {
    const modelId = getBuiltinModels(provider as BuiltinProvider)[0].id;
    const target = resolveModel({ provider, modelId }, {}, []);
    if (!target) throw new Error(`unresolved ${provider}/${modelId}`);
    const agent = createCebianAgent({ model: target, preamble: { systemPrompt: 'base', tools: [] }, thinkingLevel: 'off' });
    return (await captureRequest(agent, 'hi')).headers;
  }

  it('OpenRouter 请求不带 pi 的归因头，Cebian 归因原样保留', async () => {
    const headers = await requestHeaders('openrouter');
    expect(headers.get('X-OpenRouter-Title')).toBeNull();
    expect(headers.get('X-OpenRouter-Categories')).toBeNull();
    expect(headers.get('HTTP-Referer')).toBe('https://cebian.catcat.work');
    expect(headers.get('X-Title')).toBe('Cebian');
  });

  it('NVIDIA NIM 请求不带 pi 的计费来源头', async () => {
    const headers = await requestHeaders('nvidia');
    expect(headers.get('X-BILLING-INVOKE-ORIGIN')).toBeNull();
  });
});

it('advertises draft_task on the provider wire and executes its returned call in an ordinary chat', async () => {
  const { createSessionTools } = await import('@/lib/tools');
  const database = await import('@/lib/persistence/db');
  const mcp = await import('@/lib/mcp/manager');
  const row = { provider: model.provider, model: model.id };
  const session = vi.spyOn(database, 'getSession').mockResolvedValue(row as Awaited<ReturnType<typeof database.getSession>>);
  const translate = vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation(key => key);
  const discover = vi.spyOn(mcp.getMCPManager(), 'getAllTools').mockResolvedValue([]);
  try {
    const { tools } = await createSessionTools('ordinary-chat');
    const { createPermissionGate } = await import('@/lib/agent/tool-permissions');
    const agent = createCebianAgent({
      model, thinkingLevel: 'off', preamble: { tools, systemPrompt: DEFAULT_SYSTEM_PROMPT },
      beforeToolCall: createPermissionGate([], async () => 'denied', () => 'ask', 'ordinary-chat'),
    });
    const bodies: { tools: { function: { name: string } }[]; messages: { role: string; content: string }[] }[] = [];
    const stream = agent.streamFunction;
    agent.streamFunction = (m, context, options) => stream(m, context, {
      ...options, apiKey: 'offline',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const first = bodies.length === 1;
        const delta = first ? { tool_calls: [0, 1].map(index => ({
          index, id: 'call_draft_' + index, type: 'function',
          function: { name: 'draft_task', arguments: JSON.stringify({ name: 'News', instruction: 'Summarize the news', frequency: 'daily', rule: '0 9 * * *', zone: 'local', page: 'none' }) },
        })) } : { content: 'Review the draft.' };
        const chunk = { id: 'test', choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] };
        return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    await agent.prompt('Schedule a news summary');
    expect(bodies[0].tools.map(t => t.function.name)).toContain('draft_task');
    expect(bodies).toHaveLength(1);
    expect(session).toHaveBeenCalledWith('ordinary-chat');
    expect(agent.state.messages.find(m => m.role === 'toolResult')).toMatchObject({
      toolCallId: 'call_draft_0', isError: false,
      details: { input: { instruction: 'Summarize the news', model: { provider: model.provider, modelId: model.id } }, confirmationId: expect.any(String) },
    });
    expect(agent.state.messages.filter(m => m.role === 'toolResult')[1]).toMatchObject({
      toolCallId: 'call_draft_1', isError: false,
    });
    expect(agent.state.messages.filter(m => m.role === 'toolResult' && m.details)).toHaveLength(1);
  } finally {
    session.mockRestore();
    discover.mockRestore();
    translate.mockRestore();
  }
});

it('excludes ask_user from automatic task tools on creation and refresh, while keeping it in ordinary chat', async () => {
  const { buildSessionToolArray, createSessionTools } = await import('@/lib/tools');
  const { taskDb } = await import('@/lib/persistence/task-db');
  const { getMCPManager } = await import('@/lib/mcp/manager');
  const { TOOL_ASK_USER } = await import('@/lib/tools/names');
  const translate = vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation(key => key);
  const discover = vi.spyOn(getMCPManager(), 'getAllTools').mockResolvedValue([]);
  const runId = 'automatic-run';
  try {
    await taskDb.runs.add({
      id: runId, taskId: 'task', sessionId: 'task-session', name: 'Task',
      startedAt: 1, status: 'running', trigger: 'schedule', approvalPolicy: 'ask',
      model: { provider: 'openai', modelId: model.id },
    });
    const automatic = await createSessionTools('task-session');
    const ordinary = await createSessionTools('chat-session');
    expect(automatic.tools.map(tool => tool.name)).not.toContain(TOOL_ASK_USER);
    expect((await buildSessionToolArray(automatic.ctx)).map(tool => tool.name)).not.toContain(TOOL_ASK_USER);
    expect(ordinary.tools.map(tool => tool.name)).toContain(TOOL_ASK_USER);
  } finally {
    discover.mockRestore();
    translate.mockRestore();
    await taskDb.runs.delete(runId);
  }
});

describe('createCebianAgent & buildSessionToolArray · virtual shell toggle & <shell-execution> sync', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('toggles run_shell declaration and <shell-execution> prompt in lockstep across Chrome and Firefox tool sets', async () => {
    const { buildSessionToolArray, createSessionTools } = await import('@/lib/tools');
    const { getMCPManager } = await import('@/lib/mcp/manager');
    const { virtualShellSettings } = await import('@/lib/persistence/storage');
    const { TOOL_RUN_CODE, TOOL_RUN_SHELL } = await import('@/lib/tools/names');
    const translate = vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation(key => key);
    const discover = vi.spyOn(getMCPManager(), 'getAllTools').mockResolvedValue([]);

    try {
      // 1. 默认启用（Chrome 视图：同时声明 run_shell 与 run_code，并同步注入两段系统提示词）
      const chromeSession = await createSessionTools('00000000-0000-4000-8000-000000000101');
      try {
        expect(chromeSession.tools.map(t => t.name)).toContain(TOOL_RUN_SHELL);
        expect(chromeSession.tools.map(t => t.name)).toContain(TOOL_RUN_CODE);

        const chromePreamble: AgentPreamble = {
          systemPrompt: DEFAULT_SYSTEM_PROMPT,
          tools: chromeSession.tools,
        };
        const chromeAgent = createCebianAgent({ model, preamble: chromePreamble, thinkingLevel: 'off' });
        const { requests: chromeReqs, streamFn: chromeStream } = scriptedStream([]);
        chromeAgent.streamFunction = chromeStream;

        await chromeAgent.prompt('Analyze logs');
        expect(toolNames(chromeReqs[0][0])).toContain(TOOL_RUN_SHELL);
        expect(chromeReqs[0][0]).toMatchObject({
          role: 'system',
          content: expect.stringContaining(RUN_SHELL_NOTE),
        });
        expect(chromeReqs[0][0]).toMatchObject({
          content: expect.stringContaining(RUN_CODE_NOTE),
        });

        // 2. 关闭虚拟 Shell 开关 → buildSessionToolArray 与 <shell-execution> 同步消失
        await virtualShellSettings.setValue({ enabled: false, strictReadOnly: false });
        const disabledTools = await buildSessionToolArray(chromeSession.ctx);
        expect(disabledTools.map(t => t.name)).not.toContain(TOOL_RUN_SHELL);
        chromePreamble.tools = disabledTools;

        await chromeAgent.prompt('Analyze logs after disabling');
        expect(toolNames(chromeReqs[1][0])).not.toContain(TOOL_RUN_SHELL);
        expect((chromeReqs[1][0] as { content: string }).content).not.toContain('<shell-execution>');

        // 3. 重新开启并启用严格只读（strictReadOnly=true），同时在 Firefox 等价上下文（runCode=undefined）下验证：
        //    strictReadOnly 下 run_shell 与 <shell-execution> 仍保持声明与注入；无 run_code 与 <code-execution>
        await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
        const firefoxCtx = Object.assign(
          Object.create(Object.getPrototypeOf(chromeSession.ctx)),
          chromeSession.ctx,
          { runCode: undefined },
        );
        const firefoxTools = await buildSessionToolArray(firefoxCtx);
        expect(firefoxTools.map(t => t.name)).toContain(TOOL_RUN_SHELL);
        expect(firefoxTools.map(t => t.name)).not.toContain(TOOL_RUN_CODE);

        const firefoxAgent = createCebianAgent({
          model,
          preamble: { systemPrompt: DEFAULT_SYSTEM_PROMPT, tools: firefoxTools },
          thinkingLevel: 'off',
        });
        const { requests: ffReqs, streamFn: ffStream } = scriptedStream([]);
        firefoxAgent.streamFunction = ffStream;

        await firefoxAgent.prompt('Run grep on Firefox');
        expect(toolNames(ffReqs[0][0])).toContain(TOOL_RUN_SHELL);
        expect(toolNames(ffReqs[0][0])).not.toContain(TOOL_RUN_CODE);
        const ffSystem = (ffReqs[0][0] as { content: string }).content;
        expect(ffSystem).toContain(RUN_SHELL_NOTE);
        expect(ffSystem).not.toContain('<code-execution>');

        // 4. 不支持工具调用的模型绝不注入 <shell-execution>
        const chatOnlyModel: Model<Api> = Object.assign({ ...model }, { toolCalling: false });
        const chatOnlyAgent = createCebianAgent({
          model: chatOnlyModel,
          preamble: { systemPrompt: DEFAULT_SYSTEM_PROMPT, tools: firefoxTools },
          thinkingLevel: 'off',
        });
        const { requests: plainReqs, streamFn: plainStream } = scriptedStream([]);
        chatOnlyAgent.streamFunction = plainStream;
        await chatOnlyAgent.prompt('Plain chat');
        expect(toolNames(plainReqs[0][0])).toEqual([]);
        const plainSystem = (plainReqs[0][0] as { content: string }).content;
        expect(plainSystem).toContain(NO_TOOLS_NOTE);
        expect(plainSystem).not.toContain('<shell-execution>');
      } finally {
        chromeSession.ctx.dispose();
      }
    } finally {
      discover.mockRestore();
      translate.mockRestore();
    }
  });
});
