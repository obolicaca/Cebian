import { expect, it, onTestFinished, vi } from 'vitest';
import { TaskActivity } from '@/lib/agent/task-activity';
import { BallTaskStatus } from './ball-task-status';

function navigation(getFrame: (details: { documentId: string }) => Promise<unknown>) {
  const original = chrome.webNavigation;
  const listeners = new Set<(event: { tabId: number; frameId: number }) => void>();
  const onCommitted = { addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners) };
  Object.assign(chrome, { webNavigation: { getFrame, onCommitted } });
  onTestFinished(() => { Object.assign(chrome, { webNavigation: original }); });
  return {
    listeners,
    commit(tabId: number, frameId: number) {
      for (const listener of listeners) listener({ tabId, frameId });
    },
  };
}

it('仅 iframe 刷新时清除旧文档橙点，不依赖顶层重连或任务变化', async () => {
  const getFrame = vi.fn()
    .mockResolvedValueOnce({ documentId: 'child', documentLifecycle: 'active', parentFrameId: 0 })
    .mockResolvedValueOnce(null);
  const nav = navigation(getFrame);
  const page = port();
  const connect = vi.fn().mockReturnValue(page);
  const tasks = new TaskActivity();
  const ball = new BallTaskStatus(connect, tasks);
  tasks.onChange = snapshot => ball.update(snapshot);
  const run = tasks.start('private');
  run.wait('approval', 7, 'child');
  page.ready();
  await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith('approval'));
  nav.commit(8, 2);
  nav.commit(7, 0);
  expect(getFrame).toHaveBeenCalledOnce();
  nav.commit(7, 2);
  await vi.waitFor(() => expect(page.disconnect).toHaveBeenCalledOnce());
  expect(connect).toHaveBeenCalledOnce();
  run.end();
  expect(nav.listeners.size).toBe(0);
});

it('iframe 连续导航时，先前的文档校验迟到不能覆盖最新绿点', async () => {
  const child = { documentId: 'child', documentLifecycle: 'active', parentFrameId: 0 };
  const stale = Promise.withResolvers<typeof child>();
  const nav = navigation(vi.fn().mockResolvedValueOnce(child)
    .mockReturnValueOnce(stale.promise).mockResolvedValueOnce(null));
  const page = port();
  const tasks = new TaskActivity();
  const ball = new BallTaskStatus(vi.fn().mockReturnValue(page), tasks);
  tasks.onChange = snapshot => ball.update(snapshot);
  tasks.start('parallel').open(7);
  tasks.start('private').wait('approval', 7, 'child');
  page.ready();
  await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith('approval'));
  nav.commit(7, 2);
  nav.commit(7, 2);
  await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith('running'));
  stale.resolve(child);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(page.postMessage.mock.calls).toEqual([['approval'], ['running']]);
  expect(page.disconnect).not.toHaveBeenCalled();
});

it('同一标签从 A 导航到 B 不继承 A 的审批，保留 B 的并发绿点，返回 A 再恢复橙点', async () => {
  let active = 'A';
  navigation(async ({ documentId }) => ({
    documentId, parentFrameId: -1, documentLifecycle: documentId === active ? 'active' : 'cached',
  }));
  const a = port(), b = port(), back = port();
  const connect = vi.fn().mockReturnValueOnce(a).mockReturnValueOnce(b).mockReturnValueOnce(back);
  const tasks = new TaskActivity();
  const ball = new BallTaskStatus(connect, tasks);
  tasks.onChange = snapshot => ball.update(snapshot);
  const run = tasks.start('private');
  run.wait('approval', 7, 'A');
  expect(JSON.stringify(tasks.snapshot())).not.toContain('"A"');
  a.ready();
  await vi.waitFor(() => expect(a.postMessage.mock.calls).toEqual([['approval']]));
  const parallel = tasks.start('parallel');
  parallel.open(7);
  const navigate = (documentId: string) => {
    active = documentId;
    ball.present({ id: chrome.runtime.id, frameId: 0, tab: { id: 7 }, documentId } as chrome.runtime.MessageSender);
  };
  navigate('B');
  b.ready();
  await vi.waitFor(() => expect(b.postMessage.mock.calls).toEqual([['running']]));
  parallel.end();
  await vi.waitFor(() => expect(b.disconnect).toHaveBeenCalledOnce());
  expect(b.postMessage.mock.calls).toEqual([['running']]);
  navigate('A');
  back.ready();
  await vi.waitFor(() => expect(back.postMessage.mock.calls).toEqual([['approval']]));
});

it('断连自动重试时即使新文档尚未上报，也不向它发送旧文档的审批', async () => {
  const getFrame = vi.fn()
    .mockResolvedValueOnce({ documentId: 'A', documentLifecycle: 'active', parentFrameId: -1 })
    .mockResolvedValueOnce(null);
  navigation(getFrame);
  const a = port(), b = port();
  const tasks = new TaskActivity();
  const ball = new BallTaskStatus(vi.fn().mockReturnValueOnce(a).mockReturnValueOnce(b), tasks);
  tasks.onChange = snapshot => ball.update(snapshot);
  tasks.start('private').wait('approval', 7, 'A');
  a.ready();
  await vi.waitFor(() => expect(a.postMessage).toHaveBeenCalledWith('approval'));
  a.lost();
  b.ready();
  await vi.waitFor(() => expect(b.disconnect).toHaveBeenCalledOnce());
  expect(b.postMessage).not.toHaveBeenCalled();
});

it('导航后仅向同扩展顶层文档补发最新状态，旧端口迟到或任务结束不复活', () => {
  const old = port();
  const current = port();
  const connect = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(current);
  const ball = new BallTaskStatus(connect);
  const tasks = new TaskActivity();
  tasks.onChange = snapshot => ball.update(snapshot);
  const run = tasks.start('secret');
  run.open(7);
  const sender = { id: chrome.runtime.id, frameId: 0, tab: { id: 7 } } as chrome.runtime.MessageSender;
  ball.present({ ...sender, frameId: 1 });
  ball.present({ ...sender, id: 'other' });
  ball.present({ ...sender, tab: { id: 8 } as chrome.tabs.Tab });
  expect(connect).toHaveBeenCalledOnce();
  ball.present(sender);
  old.lost();
  old.ready();
  expect(old.postMessage).not.toHaveBeenCalled();
  run.wait('approval', 7);
  current.ready();
  expect(current.postMessage.mock.calls).toEqual([['approval']]);
  run.end();
  ball.present(sender);
  expect(connect).toHaveBeenCalledTimes(2);
});

it('已握手连接异常断开时向目标重试一次，无接收方时不轮询', () => {
  const active = port();
  const missing = port();
  const connect = vi.fn().mockReturnValueOnce(active).mockReturnValueOnce(missing);
  const ball = new BallTaskStatus(connect);
  ball.update([{ sessionId: 'private', status: 'running', waitingTab: undefined, tabs: [9] }]);
  active.ready();
  active.lost();
  expect(connect).toHaveBeenCalledTimes(2);
  missing.lost();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(missing.postMessage).not.toHaveBeenCalled();
});

it('状态变更撞上导航断连时补发最新状态，迟到的断连不会再次重连', () => {
  const old = port();
  const current = port();
  const connect = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(current);
  const ball = new BallTaskStatus(connect);
  const tasks = new TaskActivity();
  tasks.onChange = snapshot => ball.update(snapshot);
  const run = tasks.start('private');
  run.open(7);
  old.ready();
  old.postMessage.mockImplementationOnce(() => { throw Error('disconnected'); });
  run.wait('answer', 7);
  old.lost();
  current.ready();
  expect(current.postMessage.mock.calls).toEqual([['answer']]);
  expect(connect).toHaveBeenCalledTimes(2);
});

function port() {
  const messages = new EventTarget();
  const disconnect = vi.fn();
  const postMessage = vi.fn();
  return {
    disconnect, postMessage,
    ready: () => messages.dispatchEvent(new Event('ready')),
    lost: () => messages.dispatchEvent(new Event('lost')),
    onMessage: { addListener: (fn: (message: string) => void) =>
      messages.addEventListener('ready', () => fn('ready')) },
    onDisconnect: { addListener: (fn: () => void) => messages.addEventListener('lost', fn) },
  };
}

it('仅向已就绪的目标主框架发送变化的状态，等待优先，结束时保留并行任务', () => {
  const first = port();
  const other = port();
  const connect = vi.fn((id: number) => (id === 7 ? first : other) as unknown as chrome.runtime.Port);
  const ball = new BallTaskStatus(connect);
  const tasks = new TaskActivity();
  tasks.onChange = snapshot => ball.update(snapshot);
  const run = tasks.start('private');
  run.wait('answer');
  expect(connect).not.toHaveBeenCalled();
  run.wait();
  run.open(7);
  expect(connect).toHaveBeenCalledExactlyOnceWith(7, { name: 'ball-task-status', frameId: 0 });
  expect(first.postMessage).not.toHaveBeenCalled();
  first.ready();
  run.open(7);
  run.open(8);
  other.ready();
  const pending = tasks.start('secret');
  pending.wait('approval', 7);
  pending.wait('answer', 7);
  pending.end();
  expect(first.postMessage.mock.calls).toEqual([['running'], ['approval'], ['answer'], ['running']]);
  expect(other.postMessage.mock.calls).toEqual([['running']]);
  tasks.close(7);
  expect(first.disconnect).toHaveBeenCalledOnce();
  expect(other.disconnect).not.toHaveBeenCalled();
  run.end();
  expect(other.disconnect).toHaveBeenCalledOnce();
});
