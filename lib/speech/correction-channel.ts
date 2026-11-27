import type { ModelIdentity } from '@/lib/persistence/storage';

export const SPEECH_CORRECTION_TYPE = 'speech_correct';
export const MAX_SPEECH_CORRECTION_LENGTH = 8000;

export async function correctTranscript(text: string, model?: ModelIdentity, selection = false): Promise<string> {
  if (!text.trim() || text.length > MAX_SPEECH_CORRECTION_LENGTH) return text;
  try {
    const result: unknown = await chrome.runtime.sendMessage({
      type: SPEECH_CORRECTION_TYPE, text, model, ...(selection ? { selection: true } : {}),
    });
    if (typeof result === 'string' && result.trim()) return result.trim();
  } catch {
    // The raw transcript is already in the draft.
  }
  return text;
}
