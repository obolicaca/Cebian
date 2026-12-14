import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { selectionSettings } from '@/lib/page-actions/selection-translation';
import { languageName } from '@/lib/utils';
import {
  customProviders, lastSelectedModel, pageActionsConfig, pageInteractionSettings,
  providerCredentials, resolvePageInteractionSettings,
} from '@/lib/persistence/storage';
import { materializeHandoff, runPageActionStream } from './runner';

const mocks = vi.hoisted(() => ({
  machine: vi.fn(),
  stream: vi.fn(),
  selectionTurn: vi.fn(),
  complete: vi.fn(),
  resolveModel: vi.fn(),
  resolveProviderApiKey: vi.fn(),
  createWithMessages: vi.fn(),
  loadSession: vi.fn(),
  search: vi.fn(),
}));

vi.mock('@earendil-works/pi-ai/compat', () => ({
  stream: mocks.stream, complete: mocks.complete,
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
    createWithMessages: mocks.createWithMessages, loadMeta: mocks.loadSession,
  },
}));

vi.mock('../chat/session-manager', () => ({ sessionManager: { runSelectionTurn: mocks.selectionTurn } }));

vi.mock('./translate', () => ({ machine: mocks.machine }));
vi.mock('./transform', () => ({ runTransform: vi.fn() }));
vi.mock('@/lib/tools/web-search', () => ({ createWebSearchTool: () => ({ execute: mocks.search }) }));
vi.mock('@/lib/search/engines', () => ({ enabledSearchEngines: () => [{}] }));

const IDENTITY = { provider: 'custom:demo', modelId: 'demo-model' };
const MODEL = { api: 'openai-completions', provider: 'custom:demo', id: 'demo-model' };
const CUSTOM_PROVIDER = {
  id: 'demo', name: 'Demo', baseUrl: 'http://127.0.0.1:3425/v1',
  models: [{ modelId: 'demo-model', name: 'Demo model', reasoning: false, image: false }],
};
const SETTINGS = resolvePageInteractionSettings(undefined);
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
  beforeEach(async () => {
    fakeBrowser.reset();
    vi.clearAllMocks();
    await Promise.all([
      providerCredentials.setValue({}),
      customProviders.setValue([CUSTOM_PROVIDER]),
      lastSelectedModel.setValue(IDENTITY),
      pageActionsConfig.setValue(ACTIONS),
      pageInteractionSettings.setValue(SETTINGS),
    ]);
    mocks.resolveModel.mockReturnValue(MODEL);
    mocks.resolveProviderApiKey.mockResolvedValue('api-key');
    mocks.createWithMessages.mockResolvedValue(undefined);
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

  it('uses the chosen service without AI and keeps overrides local to a request', async () => {
    const translation = selectionSettings({ mode: 'service', service: 'google', direction: 'smart' });
    await pageActionsConfig.setValue({ builtin: { translate: { translation } }, custom: [] });
    await lastSelectedModel.removeValue();
    mocks.machine.mockResolvedValue('result');
    const handlers = { onDelta: vi.fn(), signal: new AbortController().signal };
    const request = { actionId: 'translate', text: 'Hello', params: {} } as const;
    await runPageActionStream({ ...request, translationSource: 'microsoft' }, handlers);
    await runPageActionStream({ ...request, text: '你好' }, handlers);
    expect(mocks.machine).toHaveBeenNthCalledWith(1, expect.objectContaining({ service: 'microsoft', sourceLanguage: 'en' }), 'Hello', 'zh-CN', handlers.signal);
    expect(mocks.machine).toHaveBeenNthCalledWith(2, expect.objectContaining({ service: 'google', sourceLanguage: 'zh-CN' }), '你好', 'en', handlers.signal);
    expect(handlers.onDelta).toHaveBeenCalledWith('result');
    expect(mocks.resolveModel).not.toHaveBeenCalled();
  });

  it('renders the web target independently of the UI language and honors a missing dedicated model', async () => {
    mocks.stream.mockReturnValue([]);
    await pageInteractionSettings.setValue({ ...SETTINGS, ball: { ...SETTINGS.ball, language: 'ja' } });
    const handlers = { onDelta: vi.fn(), signal: new AbortController().signal };
    const request = { actionId: 'translate', text: 'Hello', params: {} } as const;
    await runPageActionStream(request, handlers);
    expect(mocks.stream.mock.calls[0][1].systemPrompt).toContain('translate:Japanese');
    await pageActionsConfig.setValue({ builtin: { translate: { systemPrompt: 'Translate to {{ui_language}}' } }, custom: [] });
    const onTranslationModel = vi.fn();
    await runPageActionStream(request, { ...handlers, onTranslationModel });
    expect(mocks.stream.mock.calls[1][1].systemPrompt).toBe('Translate to Japanese');
    expect(onTranslationModel).toHaveBeenCalledWith(MODEL.id);
    const translation = selectionSettings({ model: 'model' });
    await pageActionsConfig.setValue({ builtin: { translate: { translation } }, custom: [] });
    await expect(runPageActionStream(request, handlers)).rejects.toThrow();
    expect(mocks.stream).toHaveBeenCalledTimes(2);
  });

  it('delegates popup turns to the shared session manager and binds them to the sender', async () => {
    const sessionId = '12345678-1234-1234-1234-123456789012';
    const onDelta = vi.fn();
    const signal = new AbortController().signal;
    const sender = {
      id: chrome.runtime.id, url: 'https://example.test/article', documentId: 'article',
      tab: { id: 1, index: 0, windowId: 1, active: true, pinned: false, incognito: false,
        highlighted: true, selected: true, discarded: false, autoDiscardable: true, groupId: -1,
        frozen: false, lastAccessed: 0 },
    };
    const request = { actionId: 'chat' as const, text: 'Source passage',
      params: { sessionId, instruction: 'Summarize it', modelId: 'spoofed', provider: 'spoofed' } };

    mocks.loadSession.mockResolvedValueOnce(undefined);
    await runPageActionStream(request, { signal, onDelta, sender });
    expect(mocks.selectionTurn).toHaveBeenLastCalledWith(sessionId, 'Source passage', 'Summarize it',
      false, IDENTITY, expect.any(String), signal, onDelta);
    expect(mocks.stream).not.toHaveBeenCalled();

    mocks.loadSession.mockResolvedValue({ id: sessionId, provider: IDENTITY.provider, model: IDENTITY.modelId });
    await runPageActionStream({ ...request, params: { ...request.params, retry: true } }, { signal, onDelta, sender });
    expect(mocks.selectionTurn).toHaveBeenLastCalledWith(sessionId, 'Source passage', 'Summarize it',
      true, undefined, expect.any(String), signal, onDelta);

    await expect(runPageActionStream(request, { signal, onDelta, sender: { ...sender, documentId: 'other' } }))
      .rejects.toThrow('Invalid selection chat session');
    expect(mocks.selectionTurn).toHaveBeenCalledTimes(2);

    mocks.loadSession.mockResolvedValue({ id: sessionId, provider: 'openai', model: 'gpt-4o' });
    await runPageActionStream({ ...request, params: { ...request.params, retry: true } }, { signal, onDelta, sender });
    expect(mocks.selectionTurn).toHaveBeenLastCalledWith(sessionId, 'Source passage', 'Summarize it',
      true, IDENTITY, expect.any(String), signal, onDelta);
  });

  it('falls back to the chat model when the toolbar model has lost its credentials', async () => {
    const toolbarModel = { provider: 'openai', modelId: 'gpt-4o' };
    await pageInteractionSettings.setValue({ ...SETTINGS, toolbarModel });
    mocks.resolveModel.mockImplementation((identity) => identity.provider === toolbarModel.provider
      ? { api: 'openai-responses', provider: 'openai', id: 'gpt-4o' } : MODEL);
    mocks.stream.mockImplementation(async function* () { yield { type: 'text_delta', delta: 'answer' }; });
    const onDelta = vi.fn();

    await runPageActionStream({ actionId: 'explain', text: 'selected text', params: {} }, {
      signal: new AbortController().signal, onDelta,
    });

    expect(mocks.resolveProviderApiKey).toHaveBeenCalledWith(IDENTITY.provider);
    expect(onDelta).toHaveBeenCalledWith('answer');
  });

  it('reports a model selection error before connecting when there is no usable selection', async () => {
    await lastSelectedModel.setValue(null);
    await expect(runPageActionStream({ actionId: 'explain', text: 'selected text', params: {} }, {
      signal: new AbortController().signal, onDelta: vi.fn(),
    })).rejects.toThrow('page-action-no-model');
    expect(mocks.stream).not.toHaveBeenCalled();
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
    const sessionId = await materializeHandoff(
      {
        actionId: 'explain',
        text: 'selected text',
        result: 'answer',
      },
    );

    expect(mocks.createWithMessages).toHaveBeenCalledWith(
      expect.objectContaining({ model: IDENTITY.modelId, provider: IDENTITY.provider }),
      [
        expect.objectContaining({ role: 'user', content: 'selected text' }),
        expect.objectContaining({ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }),
      ],
    );
    expect(sessionId).toBe(mocks.createWithMessages.mock.calls[0][0].id);
  });
});
