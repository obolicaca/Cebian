import { expect, it, vi } from 'vitest';
import { TaskActivity } from '@/lib/agent/task-activity';
import { BallTaskStatus } from './ball-task-status';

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
