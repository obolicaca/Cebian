import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { browser } from 'wxt/browser';
import { expect, test, vi } from 'vitest';
import { ApprovalPolicySelector } from '@/components/chat/ApprovalPolicySelector';

test.each([
  ['ask', 'Request approval', 'lucide-shield-question-mark', false],
  ['assist', 'Approve for me', 'lucide-shield-check', false],
  ['full', 'Full access', 'lucide-shield-exclamation-point', true],
] as const)('the approval control reflects the %s setting even when the label is hidden', (policy, label, icon, red) => {
  const getMessage = vi.spyOn(browser.i18n, 'getMessage')
    .mockImplementation((key: string) => key === `chat_approval_${policy}` ? label : '');
  try {
    const markup = renderToStaticMarkup(createElement(ApprovalPolicySelector, {
      policy,
      onSelect: () => {},
    }));
    expect(markup).toContain(`aria-label="${label}"`);
    expect(markup).toContain('aria-haspopup="dialog"');
    expect(markup).toContain(icon);
    expect(markup.includes('text-destructive')).toBe(red);
  } finally {
    getMessage.mockRestore();
  }
});
