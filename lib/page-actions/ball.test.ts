import { describe, expect, it } from 'vitest';
import { resolveBall, visibleActions, removeBallAction } from './ball';

describe('floating shortcuts', () => {
  it('does not enable auto translation on malformed backup input', () => {
    expect(resolveBall(null as never).auto).toBe(false);
    expect(resolveBall({ auto: 'false', actions: [{ id: 'custom:x', name: 42 }] } as never).actions).toHaveLength(
      4,
    );
    expect(resolveBall({ auto: 'false' } as never).auto).toBe(false);
  });
  it('keeps built-in identities after sorting and limits site visibility', () => {
    const ball = resolveBall();
    const action = ball.actions[0];
    action.scope.exclude.push('*://example.org/*');
    ball.actions.reverse();
    expect(visibleActions(ball, 'https://example.org/a').map((a) => a.id)).toEqual([
      'tabs',
      'extract',
      'translate',
    ]);
    expect(removeBallAction(ball, action.id).actions).toHaveLength(4);
  });
});
