import { useEffect, useRef, useState } from 'react';
import { useSpeechRecognition } from './useSpeechRecognition';
import { appendTranscript, cleanTranscript } from '@/lib/speech/transcript';
import { correctTranscript } from '@/lib/speech/correction-channel';
import type { ModelIdentity } from '@/lib/persistence/storage';
import { openPermissionPage, openPermissionSettings, queryPermission } from '@/lib/ui/user-permission';

type VoiceNotice = 'voiceDenied' | 'voiceNoSpeech' | 'voiceAudioCapture' | 'voiceLanguageUnavailable' |
  'voiceNetworkFailed' | 'voiceFailed' | 'voiceNeedPermission';

export function useSelectionDictation(draft: string, writeDraft: (text: string) => void, model: ModelIdentity | null | undefined, inSidebar: boolean) {
  const current = useRef(draft);
  current.current = draft;
  const [notice, setNotice] = useState<VoiceNotice>();
  const [polishing, setPolishing] = useState(false);
  const revision = useRef(0);
  const permissionCleanup = useRef<() => void>(undefined);
  useEffect(() => () => { revision.current++; permissionCleanup.current?.(); }, []);
  const recording = useRef<{ base: string; stable: string; interim: string; shown: string; edited: boolean } | null>(null);

  const write = (value: string) => {
    current.current = value.slice(0, 20_000);
    writeDraft(current.current);
  };
  const update = (incoming: string, final: boolean) => {
    const session = recording.current;
    if (!session) return;
    if (current.current !== session.shown) {
      session.base = current.current;
      session.stable = '';
      session.edited = true;
    }
    if (final) session.stable = appendTranscript(session.stable, incoming);
    session.interim = final ? '' : incoming;
    write(appendTranscript(session.base, appendTranscript(session.stable, session.interim)));
    session.shown = current.current;
  };
  const commitInterim = () => {
    const session = recording.current;
    if (session?.interim && session.shown === current.current) update(cleanTranscript(session.interim), true);
  };
  const speech = useSpeechRecognition({
    onInterim: (text) => update(text, false),
    onFinal: (text) => update(cleanTranscript(text), true),
    onSegmentEnd: commitInterim,
    onFinish: () => {
      commitInterim();
      const session = recording.current;
      recording.current = null;
      if (!session || session.edited || current.current !== session.shown || !session.stable.trim()) return;
      const version = ++revision.current;
      setPolishing(true);
      void correctTranscript(session.stable, model ?? undefined, true).then((polished) => {
        if (polished && version === revision.current && current.current === session.shown) {
          write(appendTranscript(session.base, polished));
        }
      }).catch(() => {}).finally(() => { if (version === revision.current) setPolishing(false); });
    },
    onError: (kind) => {
      const key = kind === 'not-allowed' ? 'voiceDenied'
        : kind === 'no-speech' ? 'voiceNoSpeech'
        : kind === 'audio-capture' ? 'voiceAudioCapture'
        : kind === 'language-unavailable' ? 'voiceLanguageUnavailable'
        : kind === 'network' || kind === 'startup-timeout' || kind === 'service-unavailable'
          ? 'voiceNetworkFailed' : 'voiceFailed';
      setNotice(key);
    },
  });
  const active = speech.state === 'preparing' || speech.state === 'listening';
  const toggle = async () => {
    if (active) { await speech.stop(); return; }
    const version = ++revision.current;
    permissionCleanup.current?.();
    setNotice(undefined);
    setPolishing(false);
    const start = () => {
      if (version !== revision.current || recording.current) return;
      setNotice(undefined);
      recording.current = { base: current.current, stable: '', interim: '', shown: current.current, edited: false };
      void speech.start();
    };
    if (!inSidebar) { start(); return; }
    const permission = await queryPermission('microphone');
    if (version !== revision.current) return;
    if (permission === 'denied') {
      setNotice('voiceDenied');
      void openPermissionSettings('microphone');
    } else if (permission === 'prompt') {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName }).catch(() => null);
      if (version !== revision.current) return;
      const resume = () => {
        if (status?.state !== 'granted' || document.visibilityState !== 'visible') return;
        cleanup();
        start();
      };
      const cleanup = () => {
        status?.removeEventListener('change', resume);
        document.removeEventListener('visibilitychange', resume);
        permissionCleanup.current = undefined;
      };
      permissionCleanup.current = cleanup;
      status?.addEventListener('change', resume);
      document.addEventListener('visibilitychange', resume);
      setNotice('voiceNeedPermission');
      void openPermissionPage('microphone');
    } else start();
  };
  const discardPolish = () => {
    revision.current++;
    permissionCleanup.current?.();
    setPolishing(false);
  };
  return { state: speech.state, active, notice, polishing, toggle, discardPolish };
}
