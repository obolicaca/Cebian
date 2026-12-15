type TaskStatus = 'running' | 'approval' | 'answer';

class Execution {
  private status: TaskStatus = 'running';
  private waitingTab?: number;
  // 仅供后台核对审批所属文档，不进入发给界面的快照。
  approvalDocumentId?: string;
  private ended = false;
  private calls = new Map<number, Set<symbol>>();
  private fading = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(private notify: () => void, private remove: () => void) {}

  private clearFade() {
    for (const timer of this.fading.values()) clearTimeout(timer);
    this.fading.clear();
  }

  wait(reason?: 'approval' | 'answer', tabId?: number, documentId?: string) {
    if (this.ended) return;
    this.status = reason ?? 'running';
    this.waitingTab = tabId;
    this.approvalDocumentId = reason === 'approval' ? documentId : undefined;
    if (reason) this.clearFade();
    this.notify();
  }

  close(tabId: number) {
    if (!this.calls.has(tabId) && !this.fading.has(tabId) && this.waitingTab !== tabId) return;
    this.calls.delete(tabId);
    clearTimeout(this.fading.get(tabId));
    this.fading.delete(tabId);
    if (this.waitingTab === tabId) {
      this.waitingTab = undefined;
      this.approvalDocumentId = undefined;
    }
    this.notify();
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.clearFade();
    this.calls.clear();
    this.remove();
    this.notify();
  }

  open(tabId: number) {
    if (this.ended) return;
    this.clearFade();
    const calls = this.calls.get(tabId) ?? new Set<symbol>();
    const call = Symbol();
    calls.add(call);
    this.calls.set(tabId, calls);
    this.notify();
    return (completed = true) => {
      if (this.calls.get(tabId) !== calls || !calls.delete(call) || calls.size) return;
      this.calls.delete(tabId);
      if (!completed || this.status !== 'running') {
        this.notify();
        return;
      }
      this.fading.set(tabId, setTimeout(() => {
        this.fading.delete(tabId);
        this.notify();
      }, 500));
    };
  }

  snapshot(sessionId: string) {
    return { sessionId, status: this.status, waitingTab: this.waitingTab,
      tabs: [...this.calls.keys(), ...this.fading.keys()] };
  }
}

type LiveTask = ReturnType<Execution['snapshot']>;

class TaskActivity {
  private runs = new Map<string, Execution>();
  onChange?: (tasks: LiveTask[]) => void;

  current(sessionId: string) {
    return this.runs.get(sessionId);
  }

  close(tabId: number) {
    for (const run of this.runs.values()) run.close(tabId);
  }

  start(sessionId: string) {
    this.current(sessionId)?.end();
    const notify = () => this.onChange?.(this.snapshot());
    const run = new Execution(notify, () => this.runs.delete(sessionId));
    this.runs.set(sessionId, run);
    notify();
    return run;
  }

  snapshot() {
    return Array.from(this.runs, ([id, run]) => run.snapshot(id));
  }
}

const taskActivity = new TaskActivity();

function summarizeTasks(tasks: LiveTask[], currentSessionId?: string) {
  let running = 0;
  let waiting = 0;
  let status: TaskStatus | undefined;
  for (const task of tasks) {
    if (task.sessionId === currentSessionId) continue;
    if (task.status === 'running') running++;
    else waiting++;
    if (!status || status === 'running') status = task.status;
  }
  return { running, waiting, status };
}

export { TaskActivity, taskActivity, summarizeTasks, type TaskStatus, type LiveTask };
