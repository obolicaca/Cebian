import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getLanguageStatus, installLanguage, isOnDeviceSupported, isSpeechRecognitionSupported,
  resolveRecognitionLang, startSpeechSession, type SpeechErrorKind, type SpeechSessionHandle,
} from '@/lib/speech/recognition';
import { cleanTranscript } from '@/lib/speech/transcript';

export type SpeechState = 'idle' | 'preparing' | 'listening' | 'error';

interface SpeechCallbacks {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onSegmentEnd: () => void;
  onFinish: () => void;
  onError: (kind: SpeechErrorKind) => void;
}

interface Dictation {
  handle?: SpeechSessionHandle;
  receivedText?: boolean;
  stopping?: boolean;
  speaking?: boolean;
  silenceTimer?: ReturnType<typeof setTimeout>;
  timer?: ReturnType<typeof setTimeout>;
  stopped?: { promise: Promise<void>; resolve: () => void };
}

const START_TIMEOUT = 8000;
const LOCAL_STATUS_TIMEOUT = 1000;
const LOCAL_INSTALL_TIMEOUT = 60_000;
const STOP_TIMEOUT = 2500;
const SILENCE_TIMEOUT = 20_000;
const RESTART_DELAY = 200;

export function useSpeechRecognition(callbacks: SpeechCallbacks) {
  const [state, setState] = useState<SpeechState>('idle');
  const active = useRef<Dictation | null>(null);
  const latest = useRef(callbacks);
  latest.current = callbacks;

  const cancel = useCallback(() => {
    const session = active.current;
    if (!session) return;
    active.current = null;
    clearTimeout(session.timer);
    clearTimeout(session.silenceTimer);
    session.handle?.abort();
    session.stopped?.resolve();
  }, []);

  useEffect(() => cancel, [cancel]);

  const finish = useCallback((session: Dictation, error?: SpeechErrorKind) => {
    if (active.current !== session) return;
    cancel();
    setState(error ? 'error' : 'idle');
    latest.current.onFinish();
    if (error) latest.current.onError(error);
  }, [cancel]);

  const reset = useCallback(() => {
    cancel();
    setState('idle');
  }, [cancel]);

  const stop = useCallback(() => {
    const session = active.current;
    if (!session) return Promise.resolve();
    if (session.stopped) return session.stopped.promise;
    if (!session.handle) {
      finish(session);
      return Promise.resolve();
    }
    const stopped = Promise.withResolvers<void>();
    session.stopped = stopped;
    session.stopping = true;
    clearTimeout(session.timer);
    clearTimeout(session.silenceTimer);
    // stop() can produce a final result before end. Keep those callbacks alive.
    session.timer = setTimeout(() => finish(session), STOP_TIMEOUT);
    session.handle.stop();
    return stopped.promise;
  }, [finish]);

  const start = useCallback(async ({ preferLocalDownload = false } = {}) => {
    if (active.current) return;
    const session: Dictation = {};
    active.current = session;
    setState('preparing');
    const lang = resolveRecognitionLang();

    const waitForSpeech = () => {
      clearTimeout(session.silenceTimer);
      if (session.stopping) return;
      session.silenceTimer = setTimeout(() => {
        if (active.current !== session) return;
        if (session.receivedText) void stop();
        else finish(session, 'no-speech');
      }, SILENCE_TIMEOUT);
    };

    let localInstall: Promise<boolean> | undefined;
    let triedLocalRecovery = false;
    const begin = (mode: 'on-device' | 'cloud') => {
      if (active.current !== session) return;
      let error: SpeechErrorKind | undefined;
      session.timer = setTimeout(() => finish(session, 'startup-timeout'), START_TIMEOUT);
      session.handle = startSpeechSession(lang, {
        onStart: () => {
          if (active.current !== session || session.stopping) return;
          clearTimeout(session.timer);
          setState('listening');
        },
        onSpeechStart: () => {
          if (active.current !== session || session.stopping) return;
          session.speaking = true;
          waitForSpeech();
        },
        onSpeechEnd: () => {
          if (active.current !== session || session.stopping) return;
          session.speaking = false;
          waitForSpeech();
        },
        onInterim: (text) => {
          if (active.current !== session || !text.trim()) return;
          session.receivedText = true;
          if (!session.speaking) waitForSpeech();
          latest.current.onInterim(text);
        },
        onFinal: (raw) => {
          const text = cleanTranscript(raw);
          if (active.current !== session || !text) return;
          session.receivedText = true;
          if (!session.speaking) waitForSpeech();
          latest.current.onFinal(text);
        },
        onError: (kind) => {
          error = kind;
          if (active.current !== session) return;
          clearTimeout(session.timer);
          session.timer = setTimeout(() => finish(session, session.stopping ? undefined : kind), STOP_TIMEOUT);
        },
        onEnd: () => {
          if (active.current !== session) return;
          clearTimeout(session.timer);
          session.handle = undefined;
          if (mode === 'cloud' && !session.receivedText && !session.stopping && !triedLocalRecovery && localInstall &&
            (error === 'network' || error === 'service-unavailable' || error === 'language-unavailable')) {
            triedLocalRecovery = true;
            setState('preparing');
            void localInstall.then((installed) => {
              if (active.current !== session) return;
              if (installed) begin('on-device');
              else finish(session, error);
            });
            return;
          }
          if (mode === 'on-device' && error === 'language-unavailable' && !session.receivedText && !session.stopping) {
            setState('preparing');
            begin('cloud');
            return;
          }
          if (session.stopping) return finish(session);
          if (error && error !== 'no-speech') return finish(session, error);
          if (session.speaking) {
            session.speaking = false;
            waitForSpeech();
          }
          latest.current.onSegmentEnd();
          session.timer = setTimeout(() => begin(mode), RESTART_DELAY);
        },
      }, mode) ?? undefined;
      if (!session.handle) finish(session, 'unknown');
    };

    let status: Awaited<ReturnType<typeof getLanguageStatus>> = 'unavailable';
    if (isOnDeviceSupported()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      status = await Promise.race([
        getLanguageStatus(lang),
        new Promise<'unavailable'>((resolve) => { timer = setTimeout(() => resolve('unavailable'), LOCAL_STATUS_TIMEOUT); }),
      ]);
      clearTimeout(timer);
    }
    if (active.current !== session) return;
    if (status === 'downloadable' || status === 'downloading') {
      localInstall = installLanguage(lang);
      if (preferLocalDownload) {
        // A Vivaldi web panel can expose the online recognizer without
        // producing results. Keep the microphone in preparing until the
        // local engine is ready, and let Stop cancel the pending dictation.
        let installTimer: ReturnType<typeof setTimeout> | undefined;
        const installed = await Promise.race([
          localInstall,
          new Promise<false>((resolve) => {
            installTimer = setTimeout(() => resolve(false), LOCAL_INSTALL_TIMEOUT);
          }),
        ]);
        clearTimeout(installTimer);
        if (active.current !== session) return;
        if (installed) status = 'available';
        else triedLocalRecovery = true;
      }
    }
    waitForSpeech();
    begin(status === 'available' ? 'on-device' : 'cloud');
  }, [finish, stop]);

  return { supported: isSpeechRecognitionSupported(), state, start, stop, reset };
}
