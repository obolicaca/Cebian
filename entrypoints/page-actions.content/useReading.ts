import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { getUiLanguage } from '@/lib/i18n';
import { resolveLearning, translationLanguages, type Learned } from '@/lib/page-actions/learning';
import { matchesAnyPagePattern } from '@/lib/page-actions/match';
import { Reader, type Progress } from '@/lib/page-actions/reader';
import { TranslationQueue, type Cached } from '@/lib/page-actions/translation-queue';
import { isFreeService, type BallOptions, type Reading, type Service } from '@/lib/page-actions/ball';
import type { ModelIdentity } from '@/lib/persistence/storage';

function destinationKey(service: Service, model?: ModelIdentity) {
  return JSON.stringify([service, service === 'model' && model?.provider, service === 'model' && model?.modelId]);
}
export const call = async (data: Record<string, unknown>) =>
  chrome.runtime.sendMessage({ kind: 'ball', id: 'translate', ...data });
type TranslatorAPI = {
  create: (opts: {
    sourceLanguage: string;
    targetLanguage: string;
  }) => Promise<{ translate: (text: string) => Promise<string>; destroy: () => void }>;
};
function startChat() {
  let pending: Promise<string | undefined> | null = null;
  let pinned = false;
  const get = (): Promise<string | undefined> => {
    if (pending) return pending;
    const req = call({ op: 'pinChat' })
      .then((r) => {
        const id = typeof r?.id === 'string' && r.id ? r.id : undefined;
        if (id) pinned = true;
        else if (pending === req) pending = null;
        return id;
      })
      .catch(() => {
        if (pending === req) pending = null;
        return undefined;
      });
    pending = req;
    return req;
  };
  return {
    get session() {
      return get();
    },
    get pinned() {
      return pinned;
    },
  };
}

function requestBatch(service: string, sourceLanguage: string, target: string, texts: string[], signal: AbortSignal, cached: Cached, session?: string) {
  return new Promise<(string | null)[]>((resolve, reject) => {
    signal.throwIfAborted();
    const port = chrome.runtime.connect({ name: 'ball-translate' });
    const cancel = () => {
      port.disconnect();
      reject(Error('cancelled'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    port.onDisconnect.addListener(() => {
      signal.removeEventListener('abort', cancel);
      reject(Error('failed'));
    });
    port.onMessage.addListener((response) => {
      if (Array.isArray(response?.cached)) return cached(response.cached);
      signal.removeEventListener('abort', cancel);
      port.disconnect();
      if (!Array.isArray(response?.value)) reject(Error(response?.error ?? 'failed'));
      else resolve(response.value);
    });
    const sensitive = !!document.querySelector('input[type=password],input[autocomplete^=cc-]');
    port.postMessage({ service, sourceLanguage, texts, target, sensitive, session });
  });
}

export function useReading(b: BallOptions, url: string, enabled: boolean) {
  const { wordLearning: on } = b;
  const reader = useRef<Reader | null>(null);
  const cache = useRef(new Map<string, Promise<string>>());
  const [mode, setMode] = useState<Reading | null>(null);
  const [progress, report] = useState<Progress>();
  const target = b.language || getUiLanguage();
  const path = url.split('#')[0];
  const [detected, setDetected] = useState<{ path: string; lang: string }>();
  useEffect(() => {
    if (!enabled || !on || b.sourceLanguage) return;
    let revision = 0;
    let attempts = 0;
    let timer: number;
    const isTranslationOnly = (nodes: NodeList) =>
      nodes.length > 0 && [...nodes].every((n) => n instanceof Element && n.hasAttribute('data-cebian-translation'));
    const observer = new MutationObserver((changes) => {
      if (changes.every((c) => c.type === 'childList' && !c.removedNodes.length && isTranslationOnly(c.addedNodes)))
        return;
      clearTimeout(timer);
      timer = window.setTimeout(detect, 300);
    });
    async function detect() {
      observer.disconnect();
      const token = ++revision;
      const sample = () => {
        const main = document.querySelector<HTMLElement>('main')?.innerText.trim().slice(0, 8192) ?? '';
        if (main.length >= 80) return main;
        return document.body?.innerText.trim().slice(0, 8192) ?? main;
      };
      const text = reader.current ? reader.current.withoutTranslations(sample) : sample();
      // An SPA can mount its article after the content script has started.
      if (text.length < 80 && ++attempts < 6) {
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      }
      const declared = document.documentElement.lang;
      const result = await Promise.resolve()
        .then(() => (chrome.runtime?.id ? chrome.i18n.detectLanguage(text) : undefined))
        .catch(() => undefined);
      if (token !== revision) return;
      const best = result?.languages[0]?.language;
      const code = best && best !== 'und' && (result?.isReliable || !declared) ? best : declared;
      const base = code.toLowerCase().split(/[-_]/)[0];
      const lang = translationLanguages.some(value => value.split('-')[0] === base) ? base : '';
      setDetected((prev) => (prev?.path === path && prev.lang === lang ? prev : { path, lang }));
    }
    void detect();
    return () => {
      revision++;
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [enabled, on, path, b.sourceLanguage]);
  const source = b.sourceLanguage || (detected?.path === path ? detected.lang : undefined);
  const options = resolveLearning(b.learning, source);
  const needsBase = options.model !== 'follow' && !(options.model === 'chat' && b.service === 'chat');
  const blocked = options.density === 100 || options.density === 0 ? '' :
    source === '' ? 'unknown' : source && target.split('-')[0] === options.lang
      ? 'same'
      : (
            options.model === 'follow'
              ? !['model', 'chat'].includes(b.service) || (b.service === 'model' && !b.translationModel)
              : !options.authorized || (options.model === 'model' && !options.independent)
          )
        ? 'model'
        : '';
  const local = useRef<ReturnType<TranslatorAPI['create']> | null>(null);
  const chat = useRef<ReturnType<typeof startChat> | null>(null);
  const [revision, setRevision] = useState(0);
  const pinChat = b.service === 'chat' || (b.learning.authorized && b.learning.model === 'chat');
  const onDemand = ['chat', 'model', 'azure', 'googleApi'].includes(b.service)
    ? !b.paidFullPage
    : b.learning.authorized ? 'learning' : false;
  const signature = JSON.stringify([
    b.sourceLanguage, target,
    b.service,
    b.service === 'model' && b.translationModel,
    b.whole,
    b.cache,
    b.region,
    b.days,
    onDemand,
    pinChat,
  ]);
  const learned = useRef(new Map<string, Promise<Learned>>());
  function stop() {
    reader.current?.stop();
    if (chat.current) {
      chat.current = null;
      cache.current = new Map();
      learned.current.clear();
    }
    reader.current = null;
    void local.current?.then(
      (t) => t.destroy(),
      () => {},
    );
    local.current = null;
    setMode(null);
    report(undefined);
  }
  async function request(text: string, valid: () => boolean, queue?: TranslationQueue) {
    const key = signature + text;
    const pageCache = cache.current;
    const hit = pageCache.get(key);
    if (hit) return hit;
    const work = async () => {
      if (b.service === 'unavailable') throw Error('unsupported');
      if (queue) return queue.translate(text, valid);
      const data = {
        op: 'translate',
        sourceLanguage: b.sourceLanguage,
        service: b.service,
        text,
        target,
        sensitive: !!document.querySelector('input[type=password],input[autocomplete^=cc-]'),
      };
      if (b.service === 'local') {
        if (b.cache !== 'page') {
          const cached = await call(data);
          if (!valid()) throw Error('cancelled');
          if (cached?.value?.trim()) return String(cached.value);
        }
        const api = (window as Window & { Translator?: TranslatorAPI }).Translator;
        if (!api) throw Error('unsupported');
        try {
          if (!valid()) throw Error('cancelled');
          const sourceLanguage =
            b.sourceLanguage || document.documentElement.lang || (/[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en');
          local.current ??= api.create({ sourceLanguage, targetLanguage: target });
          const instance = await local.current;
          if (!valid()) throw Error('cancelled');
          const localValue = await instance.translate(text);
          if (!valid()) throw Error('cancelled');
          if (localValue.trim() && b.cache !== 'page') void call({ ...data, localValue }).catch(() => {});
          return localValue;
        } catch (err) {
          if (err instanceof Error && err.message === 'cancelled') throw err;
          const prev = local.current;
          local.current = null;
          void prev?.then((t) => t.destroy(), () => {});
          throw Error('unsupported');
        }
      }
      const r = await call(data);
      if (!r?.value) throw Error(r?.error ?? 'failed');
      return String(r.value);
    };
    const task = work().then((value) => {
      if (!value.trim()) throw Error('failed');
      return value;
    });
    if (!queue) pageCache.set(key, task);
    try {
      const value = await task;
      if (queue && valid() && b.cache === 'page') pageCache.set(key, task);
      return value;
    } catch (e) {
      if (pageCache.get(key) === task) pageCache.delete(key);
      throw e;
    } finally {
      if (b.cache !== 'page' && pageCache.get(key) === task) pageCache.delete(key);
    }
  }
  const seq = useRef(0);
  const pending = useRef<{ destination: string; mode: Reading; url: string } | null>(null);
  async function choose(service: Service, model?: ModelIdentity, add = false) {
    const next = destinationKey(service, model);
    if (next === destination && !add) return;
    const intent = mode && !progress?.paused && next !== destination ? { destination: next, mode, url } : null;
    pending.current = intent;
    try {
      const result = await call({ op: 'chooseTranslation', service, model, add });
      if (!result?.saved) throw Error('failed');
    } catch (error) {
      if (pending.current === intent) pending.current = null;
      throw error;
    }
  }
  const learning = on && !blocked && (source || options.density === 100) ? options : undefined;
  const configKey = JSON.stringify([learning, b.translationStyle, b.translationColor, revision]);
  function configure(instance: Reader) {
    instance.configure(
      b.translationStyle,
      learning,
      async (sources, base): Promise<Learned> => {
        const { lang, level, strategy, main, extra, types, domain, model, independent } = options;
        const key = JSON.stringify([
          signature,
          revision,
          sources,
          lang,
          level,
          strategy,
          main,
          extra,
          types,
          domain,
          model,
          independent,
        ]);
        const pageCache = learned.current;
        const existing = pageCache.get(key);
        if (existing) {
          const result = await existing;
          if (!base || result.parts.every((part, i) => part === base[i])) return result;
        }
        const pending = call({
          op: 'learn',
          sourceLanguage: b.sourceLanguage,
          session: await chat.current?.session,
          sources,
          base,
          target,
          learning,
          sensitive: !!document.querySelector('input[type=password],input[autocomplete^=cc-]'),
        }).then((response): Learned => {
          if (!response?.value) throw Error(response?.error ?? 'failed');
          return response.value;
        });
        if (b.cache === 'page') pageCache.set(key, pending);
        try {
          const result = await pending;
          if (pageCache.get(key) === pending && !base)
            cache.current.set(signature + sources.join('\n'), Promise.resolve(result.parts.join('\n')));
          return result;
        } catch (error) {
          if (pageCache.get(key) === pending) pageCache.delete(key);
          throw error;
        }
      },
      needsBase,
      revision,
      b.translationColor,
    );
  }
  useEffect(() => {
    if (reader.current) configure(reader.current);
  }, [configKey]);
  function show(next: Reading | null, persist = true, paused = false) {
    pending.current = null;
    seq.current++;
    if (!next) stop();
    else {
      if (!reader.current) {
        const session = pinChat ? startChat() : null;
        chat.current = session;
        const queue = isFreeService(b.service) || b.service === 'chat' || b.service === 'model'
          ? new TranslationQueue(b.service, async (texts, signal, cached) => {
              const id = b.service === 'chat' && await session?.session;
              if (b.service === 'chat' && !id) throw Error('unsupported');
              return requestBatch(b.service, b.sourceLanguage, target, texts, signal, cached, id || undefined);
            })
          : undefined;
        reader.current = new Reader(target, b.whole, (text, valid) => request(text, valid, queue), report, queue, onDemand, b.sourceLanguage);
      }
      configure(reader.current);
      setMode(next);
      reader.current.show(next, paused);
    }
    if (persist) void call({ op: 'mode', mode: next }).catch(() => {});
  }
  useEffect(() => {
    if (reader.current && mode !== b.reading) show(b.reading, false);
  }, [b.reading]);
  // The tab remembers whether translation was active. Use the latest global preference.
  const restore = useEffectEvent(() => show(b.reading, false));
  const auto = b.auto && matchesAnyPagePattern(url, b.sites);
  const destination = destinationKey(b.service, b.translationModel);
  const previous = useRef({ destination, path });
  useEffect(() => {
    const token = ++seq.current;
    // A remembered reading mode must never forward the current document to a new service.
    const changedPath = previous.current.path !== path;
    const changedService = !changedPath && previous.current.destination !== destination;
    previous.current = { destination, path };
    if (changedPath) {
      cache.current = new Map();
      learned.current.clear();
    }
    const intent = pending.current;
    pending.current = null;
    if (enabled && changedService) {
      // Only the page where the user explicitly picked this destination may restart.
      if (intent?.url === url && intent.destination === destination) show(intent.mode);
      else void call({ op: 'mode', mode: null }).catch(() => {});
    } else if (enabled) {
      if (!changedPath && mode) {
        show(b.reading, false, !!(progress?.paused && !progress?.error));
      } else if (auto) show(b.reading, false);
      else
        void call({ op: 'read' })
          .then((r) => {
            if (seq.current === token && b.remember && ['both', 'only'].includes(r?.mode))
              restore();
          })
          .catch(() => {});
    }
    return () => {
      seq.current++;
      stop();
    };
  }, [enabled, path, signature, auto, b.remember]);
  useEffect(() => {
    if (!chrome.runtime?.id) return;
    const clear = (changes: Record<string, unknown>) => {
      if ('activeModel' in changes && chat.current?.pinned && !('ball-cleared' in changes)) return;
      if ('activeModel' in changes) setRevision((n) => n + 1);
      if ('ball-cleared' in changes || 'activeModel' in changes) {
        cache.current = new Map();
        learned.current.clear();
      }
    };
    chrome.storage.onChanged.addListener(clear);
    return () => {
      if (chrome.runtime?.id) chrome.storage.onChanged.removeListener(clear);
    };
  }, []);
  return { mode, progress, show, choose, reader, on, options, blocked, target, learning };
}
