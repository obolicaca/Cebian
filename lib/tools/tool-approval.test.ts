import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';
import { bindToolApproval, consumeToolApproval, manual } from './tool-approval';

describe('the consumed approval check at the VFS mutation lock', () => {
  it.each(['queued', 'revalidating'] as const)('prevents a write after cancellation while %s', async (phase) => {
    const path = `/tmp/approved-output-${phase}.txt`;
    const holder = `/tmp/approval-lock-holder-${phase}.txt`;
    const args = { path };
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let checks = 0;
    bindToolApproval('output', args, async () => {}, {
      action: manual('Save output'),
      revalidate: async () => {
        if (++checks === 2 && phase === 'revalidating') {
          entered.resolve();
          await release.promise;
        }
      },
    }, controller.signal);
    const approval = await consumeToolApproval('output', args);
    const preceding = phase === 'queued' ? vfs.writeFile(holder, 'holder', 'utf8', async () => {
      entered.resolve();
      await release.promise;
    }) : undefined;
    const write = vfs.writeFile(path, 'output', 'utf8', approval?.check);
    const rejected = expect(write).rejects.toThrow('cancelled before mutation');
    try {
      await entered.promise;
      controller.abort(new Error('cancelled before mutation'));
      release.resolve();
      await rejected;
      await preceding;
      expect(await vfs.exists(path)).toBe(false);
    } finally {
      release.resolve();
      await vfs.rm(holder, { force: true });
      await vfs.rm(path, { force: true });
    }
  });
});
