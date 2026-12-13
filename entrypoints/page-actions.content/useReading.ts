import { useEffect, useRef, useState } from 'react';
import { getUiLanguage } from '@/lib/i18n';
import { matchesAnyPagePattern } from '@/lib/page-actions/match';
import { Reader, type Progress } from '@/lib/page-actions/reader';
import type { BallOptions, Reading } from '@/lib/page-actions/ball';
export const call = (data: Record<string, unknown>) =>
  chrome.runtime.sendMessage({ kind: 'ball', id: 'translate', ...data });
type TranslatorAPI = {
  create: (opts: {
    sourceLanguage: string;
    targetLanguage: string;
  }) => Promise<{ translate: (text: string) => Promise<string>; destroy: () => void }>;
};
export function useReading(b: BallOptions, url: string, enabled: boolean) {
  const reader = useRef<Reader | null>(null);
  const cache = useRef(new Map<string, Promise<string>>());
  const [mode, setMode] = useState<Reading | null>(null);
  const [progress, report] = useState<Progress>();
  const target = b.language || getUiLanguage();
  const local = useRef<ReturnType<TranslatorAPI['create']> | null>(null);
  const [revision, setRevision] = useState(0);
  const signature = JSON.stringify([
    target,
    b.service,
    b.translationModel,
    b.whole,
    b.cache,
    b.region,
    b.days,
    b.service === 'chat' ? revision : 0,
  ]);
  const path = url.split(/[?#]/)[0];
  function stop() {
    reader.current?.stop();
    reader.current = null;
    void local.current?.then(
      (t) => t.destroy(),
      () => {},
    );
    local.current = null;
    setMode(null);
    report(undefined);
  }
  async function request(text: string) {
    const key = signature + text;
    const hit = cache.current.get(key);
    if (hit) return hit;
    const work = async () => {
      const data = {
        op: 'translate',
        service: b.service,
        text,
        target,
        sensitive: !!document.querySelector('input[type=password],input[autocomplete^=cc-]'),
      };
      if (b.service === 'local') {
        if (b.cache !== 'page') {
          const cached = await call(data);
          if (cached?.value?.trim()) return String(cached.value);
        }
        const api = (window as Window & { Translator?: TranslatorAPI }).Translator;
        if (!api) throw Error('unsupported');
        try {
          const sourceLanguage = document.documentElement.lang || (/[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en');
          local.current ??= api.create({ sourceLanguage, targetLanguage: target });
          const localValue = await (await local.current).translate(text);
          if (localValue.trim() && b.cache !== 'page') void call({ ...data, localValue }).catch(() => {});
          return localValue;
        } catch {
          local.current = null;
          throw Error('unsupported');
        }
      }
      const r = await call(data);
      if (!r?.value) throw Error(r?.error ?? 'failed');
      return String(r.value);
    };
    const task = work().then(value => {
      if (!value.trim()) throw Error('failed');
      return value;
    });
    cache.current.set(key, task);
    try {
      return await task;
    } catch (e) {
      cache.current.delete(key);
      throw e;
    } finally {
      if (b.cache !== 'page') cache.current.delete(key);
    }
  }
  const seq = useRef(0);
  function show(next: Reading | null, persist = true) {
    seq.current++;
    if (!next) stop();
    else {
      reader.current ??= new Reader(target, b.whole, request, report);
      setMode(next);
      reader.current.show(next);
    }
    if (persist) void call({ op: 'mode', mode: next }).catch(() => {});
  }
  const auto = b.auto && matchesAnyPagePattern(url, b.sites);
  useEffect(() => {
    const token = ++seq.current;
    if (enabled) {
      if (auto) show(b.reading, false);
      else
        void call({ op: 'read' })
          .then((r) => {
            if (seq.current === token && b.remember && ['both', 'only'].includes(r?.mode)) show(r.mode, false);
          })
          .catch(() => {});
    }
    return () => {
      seq.current++;
      stop();
    };
  }, [enabled, path, signature, auto, b.remember]);
  useEffect(() => {
    const clear = (changes: Record<string, unknown>) => {
      if ('activeModel' in changes) setRevision((n) => n + 1);
      if ('ball-cleared' in changes || 'activeModel' in changes) cache.current.clear();
    };
    chrome.storage.onChanged.addListener(clear);
    return () => chrome.storage.onChanged.removeListener(clear);
  }, []);
  return { mode, progress, show, reader };
}
