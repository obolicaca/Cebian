import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE_EVAL_BLOCKED } from '@/lib/browser/tab-actions';
import { executeJsTool } from './execute-js';
import { bindToolApproval, manual } from './tool-approval';

afterEach(() => vi.unstubAllGlobals());

describe('approved JavaScript injection', () => {
  it('targets the approved document and does not attach a debugger when CSP blocks evaluation', async () => {
    const executeScript = vi.fn(async () => [{ result: PAGE_EVAL_BLOCKED }]);
    const attach = vi.fn();
    vi.stubGlobal('chrome', { scripting: { executeScript }, debugger: { attach } });
    const args = { tabId: 4, frameId: 0, code: 'return document.title' };
    bindToolApproval('script', args, async () => {}, { action: manual('Run script'), documentId: 'approved-document' });

    await expect(executeJsTool.execute('script', args)).rejects.toThrow(/Content Security Policy/);
    expect(executeScript).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      target: { tabId: 4, documentIds: ['approved-document'] },
    }));
    expect(attach).not.toHaveBeenCalled();
  });

  it('rejects an approval without a document binding before using any browser API', async () => {
    const executeScript = vi.fn();
    vi.stubGlobal('chrome', { scripting: { executeScript } });
    const args = { tabId: 4, code: 'return document.title' };
    bindToolApproval('script', args, async () => {}, { action: manual('Run script') });

    await expect(executeJsTool.execute('script', args)).rejects.toThrow(/cannot be bound/);
    expect(executeScript).not.toHaveBeenCalled();
  });
});
