import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { browser } from 'wxt/browser';
import { expect, test, vi } from 'vitest';
import { ApprovalPolicySelector } from '@/components/chat/ApprovalPolicySelector';

test('the approval control exposes its current setting even when the visible label is hidden', () => {
  const getMessage = vi.spyOn(browser.i18n, 'getMessage')
    .mockImplementation((key: string) => key === 'chat_approval_full' ? 'Full access' : '');
  try {
    const markup = renderToStaticMarkup(createElement(ApprovalPolicySelector, {
      policy: 'full',
      onSelect: () => {},
    }));
    expect(markup).toContain('aria-label="Full access"');
    expect(markup).toContain('aria-haspopup="menu"');
  } finally {
    getMessage.mockRestore();
  }
});
