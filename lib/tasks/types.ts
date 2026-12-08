import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import type { Attachment } from '@/lib/agent/attachments';
import type { ComposerDisplay } from '@/lib/agent/composer-display';
import type { SelectedSkill } from '@/lib/ai-config/selected-skills';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import type { ModelIdentity, ThinkingLevel } from '@/lib/persistence/storage';

export type TaskPage = 'mine' | 'records' | 'templates';
export const TASK_BACKUP_RESYNC = 'cebian:task-backup-resync';

export type TaskSchedule =
  | { kind: 'once'; when: number; zone: string }
  | { kind: 'interval'; minutes: number; anchor: number; zone: string }
  | { kind: 'hourly' | 'daily' | 'weekly' | 'monthly' | 'cron'; expression: string; zone: string }
  | { kind: 'url'; url: string; match: 'exact' | 'prefix' };

export interface TaskContent {
  instruction: string;
  attachments?: Attachment[];
  slashPrompts?: SlashPrompt[];
  selectedSkills?: SelectedSkill[];
  composerDisplay?: ComposerDisplay;
}

export interface TaskInput extends TaskContent {
  sourceSessionId?: string;
  name: string;
  schedule: TaskSchedule;
  model: ModelIdentity;
  /** 未指定时，每次执行读取当时的全局思考档。 */
  thinkingLevel?: ThinkingLevel;
  approvalPolicy: ApprovalPolicy;
  targetUrl?: string;
}

export interface Task extends TaskInput {
  id: string;
  createdAt: number;
  enabled: boolean;
  nextAt?: number;
}

export type RunStatus = 'running' | 'waiting' | 'success' | 'failed' | 'stopped' | 'timeout' | 'interrupted' | 'skipped';
export interface TaskRun {
  id: string;
  taskId: string;
  sessionId?: string;
  name: string;
  model: ModelIdentity;
  /** 触发时的规则快照；缺省表示该次按全局设置执行。 */
  thinkingLevel?: ThinkingLevel;
  approvalPolicy: ApprovalPolicy;
  trigger: 'schedule' | 'url' | 'manual';
  pageUrl?: string;
  tabId?: number;
  scheduledAt?: number;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  result?: string;
  unread?: boolean;
  /** A backup was taken before this run finished. A later backup can supply the outcome. */
  backupInterrupted?: true;
  permission?: { toolCallId: string; requestId?: string; deadline: number; title: string };
}

/** 完整输入按需读取，运行记录列表只订阅 TaskRun。 */
export interface TaskRunInput {
  runId: string;
  input: TaskInput;
}
export type TaskAction =
  | { action: 'save'; input: TaskInput; id?: string; confirmationId?: string }
  | { action: 'toggle'; id: string; enabled: boolean }
  | { action: 'delete' | 'read' | 'stop'; id: string }
  | { action: 'run' | 'rerun'; id: string; tabId?: number }
  | { action: 'approve' | 'deny'; id: string; requestId?: string };
export async function taskAction(action: TaskAction): Promise<string | undefined> {
  const response = await chrome.runtime.sendMessage({ kind: 'cebian:task-action', ...action });
  if (!response?.ok) throw new Error(response?.error || 'Task action failed');
  return response.id;
}
