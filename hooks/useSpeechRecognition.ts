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
const CAPTURE_TIMEOUT = 8000;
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

    let silenceRemaining = SILENCE_TIMEOUT;
    let silenceStartedAt = 0;
    const pauseSilence = () => {
      if (session.silenceTimer === undefined) return;
      clearTimeout(session.silenceTimer);
      session.silenceTimer = undefined;
      silenceRemaining = Math.max(0, silenceRemaining - (Date.now() - silenceStartedAt));
    };

    const resumeSilence = () => {
      if (session.stopping) return;
      silenceStartedAt = Date.now();
      session.silenceTimer = setTimeout(() => {
        if (active.current !== session) return;
        if (session.receivedText) void stop();
        else finish(session, 'no-speech');
      }, silenceRemaining);
    };

    const waitForSpeech = () => {
      pauseSilence();
      silenceRemaining = SILENCE_TIMEOUT;
      resumeSilence();
    };

    let localInstall: Promise<boolean> | undefined;
    let triedLocalRecovery = false;
    const begin = (mode: 'on-device' | 'cloud') => {
      if (active.current !== session) return;
      let error: SpeechErrorKind | undefined;
      let recognizerStarted = false;
      let audioStarted = false;
      let audioEnded = false;
      let ended = false;
      const isCurrent = () => active.current === session && !ended;
      const markAudioStarted = () => {
        if (!isCurrent() || session.stopping || error || audioStarted) return;
        audioStarted = true;
        clearTimeout(session.timer);
        setState('listening');
        resumeSilence();
      };

      session.timer = setTimeout(() => finish(session, 'startup-timeout'), START_TIMEOUT);
      session.handle = startSpeechSession(lang, {
        onStart: () => {
          if (!isCurrent() || session.stopping || error || recognizerStarted) return;
          recognizerStarted = true;
          if (audioStarted) return;
          // 识别服务启动后，单独等待麦克风开始送入音频。
          clearTimeout(session.timer);
          session.timer = setTimeout(() => finish(session, 'audio-capture'), CAPTURE_TIMEOUT);
        },
        onAudioStart: markAudioStarted,
        onAudioEnd: () => {
          if (!isCurrent() || !audioStarted || audioEnded) return;
          audioEnded = true;
          pauseSilence();
          if (session.stopping || error) return;
          // 音轨关闭后，浏览器仍可能送出最后一段文字。
          session.timer = setTimeout(() => finish(session), STOP_TIMEOUT);
        },
        onSpeechStart: () => {
          if (!isCurrent() || session.stopping || error || audioEnded) return;
          markAudioStarted();
          session.speaking = true;
          waitForSpeech();
        },
        onSpeechEnd: () => {
          if (!isCurrent() || session.stopping || error || !audioStarted || audioEnded) return;
          session.speaking = false;
          waitForSpeech();
        },
        onInterim: (text) => {
          if (!isCurrent() || !text.trim()) return;
          markAudioStarted();
          session.receivedText = true;
          if (!session.speaking && !error && !audioEnded) waitForSpeech();
          latest.current.onInterim(text);
        },
        onFinal: (raw) => {
          if (!isCurrent()) return;
          const text = cleanTranscript(raw);
          if (!text) return;
          markAudioStarted();
          session.receivedText = true;
          if (!session.speaking && !error && !audioEnded) waitForSpeech();
          latest.current.onFinal(text);
        },
        onError: (kind) => {
          if (!isCurrent() || session.stopping) return;
          error = kind;
          pauseSilence();
          clearTimeout(session.timer);
          session.timer = setTimeout(() => finish(session, kind === 'aborted' ? undefined : kind), STOP_TIMEOUT);
        },
        onEnd: () => {
          if (!isCurrent()) return;
          ended = true;
          pauseSilence();
          clearTimeout(session.timer);
          session.handle = undefined;
          if (session.stopping || error === 'aborted') return finish(session);
          if (mode === 'cloud' && !session.receivedText && !triedLocalRecovery && localInstall &&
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
          if (mode === 'on-device' && error === 'language-unavailable' && !session.receivedText) {
            setState('preparing');
            begin('cloud');
            return;
          }
          if (error && error !== 'no-speech') return finish(session, error);
          if (!audioStarted) return finish(session, error ?? (recognizerStarted ? 'audio-capture' : 'startup-timeout'));
          if (session.speaking) {
            session.speaking = false;
            silenceRemaining = SILENCE_TIMEOUT;
          }
          latest.current.onSegmentEnd();
          setState('preparing');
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
    begin(status === 'available' ? 'on-device' : 'cloud');
  }, [finish, stop]);

  return { supported: isSpeechRecognitionSupported(), state, start, stop, reset };
}
