import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addViewing,
  broadcastToViewers,
  clearViewing,
  hasViewer,
  isViewing,
  removeViewing,
  viewedSessionIds,
} from '@/entrypoints/background/chat/viewers';

function createPort() {
  const postMessage = vi.fn();
  const port = { postMessage } as unknown as chrome.runtime.Port;
  return { port, postMessage };
}

const activePorts: chrome.runtime.Port[] = [];

function trackPort() {
  const p = createPort();
  activePorts.push(p.port);
  return p;
}

afterEach(() => {
  for (const port of activePorts.splice(0)) clearViewing(port);
});

describe('chat/viewers 多会话路由', () => {
  it('单个端口可同时订阅多个会话，且单会话移除不影响同端口其它分栏', () => {
    const { port, postMessage } = trackPort();

    addViewing(port, 's1');
    addViewing(port, 's2');
    addViewing(port, 's3');

    expect(isViewing(port, 's1')).toBe(true);
    expect(isViewing(port, 's2')).toBe(true);
    expect(isViewing(port, 's3')).toBe(true);
    expect(viewedSessionIds()).toEqual(new Set(['s1', 's2', 's3']));

    expect(removeViewing(port, 's2')).toBe(true);
    expect(removeViewing(port, 's2')).toBe(false);
    expect(isViewing(port, 's2')).toBe(false);
    expect(isViewing(port, 's1')).toBe(true);
    expect(isViewing(port, 's3')).toBe(true);
    expect(hasViewer('s2')).toBe(false);
    expect(hasViewer('s1')).toBe(true);

    broadcastToViewers('s1', { type: 'agent_start', sessionId: 's1' });
    broadcastToViewers('s2', { type: 'agent_start', sessionId: 's2' });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: 'agent_start', sessionId: 's1' });
  });

  it('clearViewing 返回原全部订阅并在返回前清理表项，且不影响其它端口', () => {
    const a = trackPort();
    const b = trackPort();

    addViewing(a.port, 's1');
    addViewing(a.port, 's2');
    addViewing(b.port, 's2');
    addViewing(b.port, 's3');

    const cleared = clearViewing(a.port);
    expect(new Set(cleared)).toEqual(new Set(['s1', 's2']));
    expect(clearViewing(a.port)).toEqual([]);

    expect(hasViewer('s1')).toBe(false);
    expect(hasViewer('s2')).toBe(true);
    expect(hasViewer('s3')).toBe(true);
    expect(isViewing(a.port, 's1')).toBe(false);
    expect(isViewing(b.port, 's2')).toBe(true);
  });

  it('broadcastToViewers 精准投递给正在查看对应会话的端口', () => {
    const a = trackPort();
    const b = trackPort();

    addViewing(a.port, 's1');
    addViewing(a.port, 's2');
    addViewing(b.port, 's2');

    broadcastToViewers('s2', { type: 'agent_end', sessionId: 's2', messages: [] });
    expect(a.postMessage).toHaveBeenCalledWith({ type: 'agent_end', sessionId: 's2', messages: [] });
    expect(b.postMessage).toHaveBeenCalledWith({ type: 'agent_end', sessionId: 's2', messages: [] });

    a.postMessage.mockClear();
    b.postMessage.mockClear();

    broadcastToViewers('s1', { type: 'agent_end', sessionId: 's1', messages: [] });
    expect(a.postMessage).toHaveBeenCalledTimes(1);
    expect(b.postMessage).not.toHaveBeenCalled();
  });
});
