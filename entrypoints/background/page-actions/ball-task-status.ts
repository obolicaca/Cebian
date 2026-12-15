import type { LiveTask, TaskStatus } from '@/lib/agent/task-activity';
import { BALL_TASK_PORT } from '@/lib/page-actions/types';

// 只有正在操作的标签才尝试连接。未挂载悬浮球的页面不会握手，也收不到状态。
class BallTaskStatus {
  private states = new Map<number, TaskStatus>();
  private ports = new Map<number, { port: chrome.runtime.Port; ready: boolean }>();

  constructor(private connect: typeof chrome.tabs.connect) {}

  update(tasks: LiveTask[]) {
    const next = new Map<number, TaskStatus>();
    for (const task of tasks) {
      for (const id of task.tabs) if (!next.has(id)) next.set(id, 'running');
      if (task.status !== 'running' && task.waitingTab !== undefined)
        next.set(task.waitingTab, task.status);
    }
    const previous = this.states;
    this.states = next;
    for (const [id, { port }] of this.ports) {
      if (next.has(id)) continue;
      this.ports.delete(id);
      port.disconnect();
    }
    for (const [id, status] of next) {
      if (previous.get(id) === status) continue;
      const channel = this.ports.get(id);
      if (!channel) this.reconnect(id);
      else if (channel.ready) this.send(id, channel.port, status);
    }
  }

  private send(id: number, port: chrome.runtime.Port, status: TaskStatus) {
    try {
      port.postMessage(status);
    } catch {
      // 导航可能先于 onDisconnect 使端口失效。
      this.reconnect(id);
    }
  }

  present(sender: chrome.runtime.MessageSender) {
    const id = sender.tab?.id;
    if (sender.id === chrome.runtime.id && sender.frameId === 0 && typeof id === 'number')
      this.reconnect(id);
  }

  private reconnect(id: number) {
    if (!this.states.has(id)) return;
    const previous = this.ports.get(id);
    this.ports.delete(id);
    previous?.port.disconnect();
    let port: chrome.runtime.Port;
    try {
      port = this.connect(id, { name: BALL_TASK_PORT, frameId: 0 });
    } catch {
      return;
    }
    const channel = { port, ready: false };
    this.ports.set(id, channel);
    port.onDisconnect.addListener(() => {
      // 受限页面或内容脚本尚未加载时没有接收方。
      void chrome.runtime.lastError;
      if (this.ports.get(id) !== channel) return;
      this.ports.delete(id);
      if (channel.ready) this.reconnect(id);
    });
    port.onMessage.addListener(message => {
      const status = this.states.get(id);
      if (message !== 'ready' || !status || channel.ready || this.ports.get(id) !== channel) return;
      channel.ready = true;
      this.send(id, port, status);
    });
  }
}

export { BallTaskStatus };
