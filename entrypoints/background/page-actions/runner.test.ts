import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { languageName } from '@/lib/utils';
import { materializeHandoff, runPageActionStream } from './runner';

const mocks = vi.hoisted(() => ({
  stream: vi.fn(),
  streamSimple: vi.fn(),
  complete: vi.fn(),
  resolveModel: vi.fn(),
  resolveProviderApiKey: vi.fn(),
  createWithMessages: vi.fn(),
  loadSession: vi.fn(),
  appendMessage: vi.fn(),
  setPendingHandoff: vi.fn(),
  getProviderCredentials: vi.fn(),
  getCustomProviders: vi.fn(),
  getLastSelectedModel: vi.fn(),
  getPageActionsConfig: vi.fn(),
  getPageInteractionSettings: vi.fn(),
  search: vi.fn(),
}));

vi.mock('@earendil-works/pi-ai/compat', () => ({
  stream: mocks.stream, streamSimple: mocks.streamSimple, complete: mocks.complete,
}));

vi.mock('@/lib/i18n', () => ({
  t: (key: string, substitutions?: string[]) =>
    substitutions ? `${key}:${substitutions.join('|')}` : key,
  initI18n: async () => {},
  getUiLanguage: () => 'en-US',
}));

vi.mock('@/lib/providers/resolve-model', () => ({
  resolveModel: mocks.resolveModel,
}));

vi.mock('../providers/credentials', () => ({
  resolveProviderApiKey: mocks.resolveProviderApiKey,
}));

vi.mock('../chat/session-store', () => ({
  sessionStore: {
    createWithMessages: mocks.createWithMessages, load: mocks.loadSession, appendMessage: mocks.appendMessage,
  },
}));

vi.mock('./transform', () => ({ runTransform: vi.fn() }));
vi.mock('@/lib/tools/web-search', () => ({ createWebSearchTool: () => ({ execute: mocks.search }) }));
vi.mock('@/lib/search/engines', () => ({ enabledSearchEngines: () => [{}] }));

vi.mock('@/lib/persistence/storage', () => ({
  providerCredentials: { getValue: mocks.getProviderCredentials },
  customProviders: { getValue: mocks.getCustomProviders },
  lastSelectedModel: { getValue: mocks.getLastSelectedModel },
  pageActionsConfig: { getValue: mocks.getPageActionsConfig },
  pageInteractionSettings: { getValue: mocks.getPageInteractionSettings },
  pendingSidePanelHandoff: { setValue: mocks.setPendingHandoff },
  resolvePageActionsConfig: (value: unknown) => value,
  resolvePageInteractionSettings: (value: unknown) => value,
  searchEnginesConfig: { getValue: async () => ({}) },
  resolveSearchEnginesConfig: (value: unknown) => value,
}));

const IDENTITY = { provider: 'demo', modelId: 'demo-model' };
const MODEL = { api: 'openai-completions', provider: 'demo', id: 'demo-model' };
const SETTINGS = {
  showFloatingBall: true,
  showSelectionToolbar: true,
  ballPages: { include: [], exclude: [] },
  toolbarPages: { include: [], exclude: [] },
};
const ACTIONS = {
  builtin: {
    explain: {
      label: 'Explain',
      systemPrompt: 'Language={{ui_language}}; context={{context}}',
    },
  },
  custom: [],
};

describe('page-action runner prompt contract', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.clearAllMocks();
    mocks.getProviderCredentials.mockResolvedValue({});
    mocks.getCustomProviders.mockResolvedValue([]);
    mocks.getLastSelectedModel.mockResolvedValue(IDENTITY);
    mocks.getPageActionsConfig.mockResolvedValue(ACTIONS);
    mocks.getPageInteractionSettings.mockResolvedValue(SETTINGS);
    mocks.resolveModel.mockReturnValue(MODEL);
    mocks.resolveProviderApiKey.mockResolvedValue('api-key');
    mocks.createWithMessages.mockResolvedValue(undefined);
    mocks.setPendingHandoff.mockResolvedValue(undefined);
  });

  it('流式调用用环境变量渲染 system prompt，user turn 保持选中文本原文', async () => {
    mocks.stream.mockImplementation(async function* () {
      yield { type: 'text_delta', delta: 'answer' };
    });
    const onDelta = vi.fn();

    await runPageActionStream(
      {
        actionId: 'explain',
        text: 'selected text',
        params: { context: 'surrounding text' },
      },
      { onDelta, signal: new AbortController().signal },
    );

    expect(mocks.stream).toHaveBeenCalledWith(
      MODEL,
      {
        systemPrompt: `Language=${languageName('en-US')}; context=surrounding text`,
        messages: [
          expect.objectContaining({ role: 'user', content: 'selected text' }),
        ],
      },
      expect.objectContaining({ apiKey: 'api-key' }),
    );
    expect(onDelta).toHaveBeenCalledWith('answer');
  });

  it('persists selection chat turns in one history and sends that history with follow-ups', async () => {
    const answer = { role: 'assistant', content: [{ type: 'text', text: 'First answer' }], stopReason: 'stop' };
    mocks.streamSimple.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() { yield { type: 'text_delta', delta: 'First answer' }; },
      result: async () => answer,
    }));
    const sessionId = '12345678-1234-1234-1234-123456789012';
    const onDelta = vi.fn();
    const handlers = { signal: new AbortController().signal, onDelta };
    mocks.loadSession.mockResolvedValueOnce(undefined);
    await runPageActionStream({ actionId: 'chat', text: 'Source passage',
      params: { sessionId, instruction: 'Summarize it' } }, handlers);
    const [first] = mocks.createWithMessages.mock.calls[0][1];
    expect(first.content).toContain('Source passage');
    expect(mocks.createWithMessages).toHaveBeenCalledWith(
      expect.objectContaining({ id: sessionId, title: 'Summarize it' }), [first]);
    expect(mocks.appendMessage).toHaveBeenCalledWith(sessionId, answer);
    expect(onDelta).toHaveBeenCalledWith('First answer');

    mocks.loadSession.mockResolvedValueOnce({ messages: [first, answer] });
    await runPageActionStream({ actionId: 'chat', text: 'Source passage',
      params: { sessionId, instruction: 'Why?' } }, handlers);
    const followUp = expect.objectContaining({ role: 'user', content: 'Why?' });
    expect(mocks.streamSimple).toHaveBeenLastCalledWith(MODEL,
      expect.objectContaining({ messages: [first, answer, followUp] }), expect.any(Object));
    expect(mocks.createWithMessages).toHaveBeenCalledTimes(1);
    expect(mocks.appendMessage).toHaveBeenNthCalledWith(2, sessionId, followUp);
    expect(mocks.appendMessage).toHaveBeenNthCalledWith(3, sessionId, answer);
  });

  it('search uses the selected text and supplies the model with numbered evidence', async () => {
    const source = { title: 'Source', url: 'https://example.test/result', snippet: 'Relevant evidence' };
    mocks.search.mockResolvedValue({ details: { results: [source] } });
    mocks.stream.mockImplementation(async function* () {
      yield { type: 'text_delta', delta: 'Verified answer [1]' };
    });
    const onSources = vi.fn();
    const onDelta = vi.fn();
    const signal = new AbortController().signal;

    await runPageActionStream({ actionId: 'search', text: 'query text', params: {} }, { signal, onSources, onDelta });

    expect(mocks.search).toHaveBeenCalledWith(expect.any(String), { query: 'query text', maxResults: 6 }, signal);
    expect(mocks.stream).toHaveBeenCalledWith(MODEL, expect.objectContaining({
      systemPrompt: expect.stringContaining(source.snippet),
    }), expect.any(Object));
    expect(onSources).toHaveBeenCalledWith([{ title: source.title, url: source.url }]);
    expect(onDelta).toHaveBeenCalledWith('Verified answer [1]');
  });

  it('does not generate a search answer without usable evidence', async () => {
    mocks.search.mockResolvedValue({ details: {} });
    await expect(runPageActionStream({ actionId: 'search', text: 'query text', params: {} }, {
      signal: new AbortController().signal, onDelta: vi.fn(),
    })).rejects.toThrow('page-search-no-results');
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('searches with distilled terms but sends the full selection to the answer model', async () => {
    const text = 'A long selection about Kingsoft WPS office software and reports of file deletion in its cloud service.';
    const query = 'Kingsoft WPS file deletion official response';
    mocks.complete.mockResolvedValue({ stopReason: 'stop', content: [{ type: 'text', text: query }] });
    mocks.search.mockResolvedValue({ details: { results: [{ title: 'Source', url: 'https://example.test/' }] } });
    mocks.stream.mockImplementation(async function* () { yield { type: 'text_delta', delta: 'answer' }; });
    const signal = new AbortController().signal;
    await runPageActionStream({ actionId: 'search', text, params: {} }, { signal, onDelta: vi.fn() });
    expect(mocks.search).toHaveBeenCalledWith(expect.any(String), { query, maxResults: 6 }, signal);
    expect(mocks.stream).toHaveBeenCalledWith(MODEL, expect.objectContaining({
      messages: [expect.objectContaining({ content: text })],
    }), expect.any(Object));
  });

  it('distills a short Chinese sentence before searching', async () => {
    const text = '金山办公回应了WPS本地文件删除传闻，这是真的吗？';
    const query = '金山办公 WPS 本地文件 删除 官方回应';
    mocks.complete.mockResolvedValue({ stopReason: 'stop', content: [{ type: 'text', text: query }] });
    mocks.search.mockResolvedValue({ details: { results: [{ title: 'Source', url: 'https://example.test/' }] } });
    mocks.stream.mockImplementation(async function* () { yield { type: 'text_delta', delta: 'answer' }; });
    const signal = new AbortController().signal;
    await runPageActionStream({ actionId: 'search', text, params: {} }, { signal, onDelta: vi.fn() });
    expect(mocks.search).toHaveBeenCalledWith(expect.any(String), { query, maxResults: 6 }, signal);
  });

  it('在侧边栏继续时固化的 user 消息保持选中文本原文', async () => {
    await materializeHandoff(
      {
        actionId: 'explain',
        text: 'selected text',
        result: 'answer',
      },
      7,
    );

    expect(mocks.createWithMessages).toHaveBeenCalledWith(
      expect.objectContaining({ model: IDENTITY.modelId, provider: IDENTITY.provider }),
      [
        expect.objectContaining({ role: 'user', content: 'selected text' }),
        expect.objectContaining({ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }),
      ],
    );
    const sessionId = mocks.createWithMessages.mock.calls[0][0].id;
    expect(mocks.setPendingHandoff).toHaveBeenCalledWith({ sessionId, windowId: 7 });
  });
});
