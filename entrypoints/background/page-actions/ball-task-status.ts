import { taskActivity, type LiveTask, type TaskStatus } from '@/lib/agent/task-activity';
import { BALL_TASK_PORT } from '@/lib/page-actions/types';

type TabState = { status?: TaskStatus; approvals: Set<string> };
type Channel = { port: chrome.runtime.Port; ready: boolean; documentId?: string; sent?: TaskStatus };

// 只有正在操作的标签才尝试连接。未挂载悬浮球的页面不会握手，也收不到状态。
class BallTaskStatus {
  private states = new Map<number, TabState>();
  private ports = new Map<number, Channel>();
  private watchingFrames = false;

  constructor(private connect: typeof chrome.tabs.connect, private activity = taskActivity) {}

  private onCommitted = ({ tabId, frameId }: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    if (frameId === 0) return;
    const target = this.states.get(tabId);
    const channel = this.ports.get(tabId);
    if (!target?.approvals.size || !channel?.ready) return;
    // 端口和任务都没变，换一份状态引用让导航前尚未完成的校验失效。
    const current = { ...target };
    this.states.set(tabId, current);
    void this.send(tabId, channel, current);
  };

  update(tasks: LiveTask[]) {
    const next = new Map<number, TabState>();
    const state = (id: number) => {
      if (!next.has(id)) next.set(id, { approvals: new Set() });
      return next.get(id)!;
    };
    for (const task of tasks) {
      for (const id of task.tabs) state(id).status ??= 'running';
      if (task.status === 'running' || task.waitingTab === undefined) continue;
      const target = state(task.waitingTab);
      const documentId = this.activity.current(task.sessionId)?.approvalDocumentId;
      if (documentId) target.approvals.add(documentId);
      else target.status = task.status;
    }
    const previous = this.states;
    this.states = next;
    const watch = [...next.values()].some(target => target.approvals.size > 0);
    if (watch !== this.watchingFrames) {
      this.watchingFrames = watch;
      if (watch) chrome.webNavigation.onCommitted.addListener(this.onCommitted);
      else chrome.webNavigation.onCommitted.removeListener(this.onCommitted);
    }
    for (const [id, { port }] of this.ports) {
      if (next.has(id)) continue;
      this.ports.delete(id);
      port.disconnect();
    }
    for (const [id, target] of next) {
      const old = previous.get(id);
      if (old && old.status === target.status && old.approvals.size === target.approvals.size &&
        [...old.approvals].every(doc => target.approvals.has(doc))) {
        next.set(id, old);
        continue;
      }
      const channel = this.ports.get(id);
      if (!channel) this.reconnect(id);
      else if (channel.ready) void this.send(id, channel, target);
    }
  }

  private async send(id: number, channel: Channel, target: TabState) {
    let status = target.status;
    for (const documentId of target.approvals) {
      // 同一标签可能已导航，原文档甚至仍在往返缓存中。子框架审批核对其自身的活动态。
      const frame = await chrome.webNavigation?.getFrame?.({ tabId: id, documentId }).catch(() => null);
      if (this.ports.get(id) !== channel || this.states.get(id) !== target) return;
      if (frame?.documentId !== documentId || frame.documentLifecycle !== 'active') continue;
      if (frame.parentFrameId === -1 && channel.documentId && channel.documentId !== documentId) continue;
      status = 'approval';
      break;
    }
    if (!status) {
      this.ports.delete(id);
      channel.port.disconnect();
      return;
    }
    if (channel.sent === status) return;
    try {
      channel.port.postMessage(status);
      channel.sent = status;
    } catch {
      // 导航可能先于 onDisconnect 使端口失效。
      this.reconnect(id);
    }
  }

  present(sender: chrome.runtime.MessageSender) {
    const id = sender.tab?.id;
    if (sender.id === chrome.runtime.id && sender.frameId === 0 && typeof id === 'number')
      this.reconnect(id, sender.documentId);
  }

  private reconnect(id: number, documentId?: string) {
    if (!this.states.has(id)) return;
    const previous = this.ports.get(id);
    this.ports.delete(id);
    previous?.port.disconnect();
    let port: chrome.runtime.Port;
    try {
      port = this.connect(id, { name: BALL_TASK_PORT, frameId: 0, ...(documentId && { documentId }) });
    } catch {
      return;
    }
    const channel: Channel = { port, ready: false, documentId };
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
      void this.send(id, channel, status);
    });
  }
}

export { BallTaskStatus };
