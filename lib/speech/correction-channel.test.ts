import { afterEach, describe, it, expect, vi } from 'vitest';
import { correctTranscript } from '@/lib/speech/correction-channel';

const model = { provider: 'custom:test', modelId: 'test' };

afterEach(() => vi.unstubAllGlobals());

describe('correctTranscript', () => {
  it('sends only the transcript and the selected model identity', async () => {
    const sendMessage = vi.fn().mockResolvedValue('今天天气不错。');
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    await expect(correctTranscript('今天天气不错', model)).resolves.toBe('今天天气不错。');
    expect(sendMessage).toHaveBeenCalledWith({ type: 'speech_correct', text: '今天天气不错', model });
  });

  it('keeps the transcript when the model call fails', async () => {
    vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn().mockRejectedValue(new Error('offline')) } });
    await expect(correctTranscript('今天天气不错', model)).resolves.toBe('今天天气不错');
  });
});
