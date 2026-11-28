import { describe, expect, it } from 'vitest';
import { MAX_IMAGE_SIZE, type ImageAttachment } from '@/lib/agent/attachments';
import { editedAttachment } from './attachment';

const png = (bytes: number) => {
  const remainder = bytes % 3;
  return 'data:image/png;base64,' + 'A'.repeat(Math.ceil(bytes / 3) * 4 - (remainder ? 3 - remainder : 0))
    + (remainder ? '='.repeat(3 - remainder) : '');
};

describe('editedAttachment', () => {
  it('adds a screenshot as a flattened PNG', () => {
    expect(editedAttachment('data:image/png;base64,AAAA')).toEqual({
      type: 'image', source: 'screenshot', data: 'AAAA', mimeType: 'image/png',
    });
  });

  it('preserves the original attachment identity metadata and leaves it untouched', () => {
    const original: ImageAttachment = {
      type: 'image', source: 'paste', name: 'diagram.webp', data: 'original', mimeType: 'image/webp',
    };
    expect(editedAttachment(png(12), original)).toEqual({
      ...original, data: 'A'.repeat(16), mimeType: 'image/png',
    });
    expect(original.data).toBe('original');
  });

  it('enforces the actual byte limit including base64 padding', () => {
    expect(editedAttachment(png(MAX_IMAGE_SIZE))).toBeDefined();
    expect(editedAttachment(png(MAX_IMAGE_SIZE + 1))).toBeUndefined();
    expect(editedAttachment('data:image/jpeg;base64,AAAA')).toBeUndefined();
    expect(editedAttachment('data:image/png;base64,')).toBeUndefined();
  });
});
