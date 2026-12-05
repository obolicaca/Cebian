import type { AgentTool, BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { getSession } from '@/lib/persistence/db';
import { previewSchedule } from '@/lib/tasks/schedule';
import type { TaskInput, TaskSchedule } from '@/lib/tasks/types';
import { TOOL_DRAFT_TASK } from './names';

// 使用扁平必填参数，避免兼容接口将多个互斥的可选字段同时传给工具。
const parameters = Type.Object({
  name: Type.String({ minLength: 1, description: 'Task title in the user’s language. Use the requested title or derive a concise one.' }),
  instruction: Type.String({ minLength: 1, description: 'Self-contained instructions for the future agent, in the user’s language.' }),
  frequency: Type.String({ enum: ['once', 'interval', 'hourly', 'daily', 'weekly', 'monthly', 'cron', 'url'] }),
  rule: Type.String({ minLength: 1, description: 'once: ISO timestamp with offset; interval: whole minutes; hourly/daily/weekly/monthly/cron: five numeric Cron fields; url: use the literal "exact" for one page or "prefix" for pages under a path. The URL itself belongs in page.' }),
  zone: Type.String({ minLength: 1, description: 'IANA time zone or local for the computer’s current zone.' }),
  page: Type.String({ minLength: 1, description: 'For this page pass the numeric tab ID from the user context as a string. Otherwise pass the requested HTTP(S) URL or none for a text-only task.' }),
}, { additionalProperties: false });

// 同一批并发工具共享一条 assistant 消息。跨批只查当前分支本轮的结果，
// 使重新生成或切换分支后仍能正常起草。
type ToolBatch = BeforeToolCallContext['assistantMessage'];
const draftBatches = new WeakMap<object, ToolBatch>();
const completedBatches = new WeakSet<ToolBatch>();

function bindDraftBatch(call: BeforeToolCallContext) {
  if (!call.args || typeof call.args !== 'object') return;
  draftBatches.set(call.args, call.assistantMessage);
  const messages = call.context.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') break;
    if (m.role === 'toolResult' && m.toolName === TOOL_DRAFT_TASK && !m.isError && m.details) {
      completedBatches.add(call.assistantMessage);
      break;
    }
  }
}

interface TaskDraft {
  scheduleHint?: Pick<TaskSchedule, 'kind'> & { zone?: string; match?: 'exact' | 'prefix' };
  input: Partial<TaskInput>;
  confirmationId: string;
  nextAt?: number;
}

function draftSchedule(frequency: string, rule: string, zone: string, url: string | undefined, now: number): TaskSchedule {
  if (frequency === 'url') {
    if (!url) throw new Error('The page field must contain the trigger URL. Use the URL in the conversation, or ask if it is missing.');
    if (rule !== 'exact' && rule !== 'prefix') throw new Error('Invalid rule for a URL trigger. Retry with rule="exact" or rule="prefix" and the URL in page. Use the match requested in the conversation.');
    return { kind: 'url', url, match: rule };
  }
  new Intl.DateTimeFormat(undefined, { timeZone: zone });
  if (frequency === 'interval') {
    if (!/^\d+$/.test(rule)) throw new Error('Specify the interval in whole minutes.');
    return { kind: frequency, minutes: Number(rule), anchor: now, zone };
  }
  if (frequency === 'once') {
    if (!/(Z|[+-]\d\d:\d\d)$/i.test(rule)) throw new Error('Include a UTC offset in the one-time timestamp.');
    return { kind: frequency, when: Date.parse(rule), zone };
  }
  switch (frequency) {
    case 'hourly': case 'daily': case 'weekly': case 'monthly': case 'cron':
      return { kind: frequency, expression: rule, zone };
    default: throw new Error('Ask the user for the trigger before drafting.');
  }
}

function createDraftTaskTool(sessionId: string): AgentTool<typeof parameters, TaskDraft | null> {
  return {
    name: TOOL_DRAFT_TASK,
    label: 'Draft automatic task',
    description: 'Show one complete editable draft for user review. If the intended work or trigger is unknown, ask the user before calling. Only the user may change approval settings or save.',
    parameters,
    executionMode: 'sequential',
    async execute(_callId, args) {
      const batch = draftBatches.get(args);
      const finished = { content: [{ type: 'text' as const, text: 'Review the draft in the chat card. Nothing has been scheduled.' }], terminate: true };
      if (batch && completedBatches.has(batch)) return { ...finished, details: null };
      if (![args.name, args.instruction, args.frequency, args.rule, args.zone, args.page].every(value => value?.trim())) {
        throw new Error('Missing task details. Ask for the missing information before drafting.');
      }
      const session = await getSession(sessionId);
      if (!session?.provider || !session.model) throw new Error('Select a conversation model before drafting.');
      const page = args.page.trim();
      let targetUrl: string | undefined;
      if (page !== 'none') {
        const url = /^\d+$/.test(page) ? (await chrome.tabs.get(Number(page))).url : page;
        if (!url || !/^https?:\/\//i.test(url)) throw new Error('Ask for an HTTP(S) page or use its browser context tab ID.');
        targetUrl = new URL(url).href;
      }
      const now = Date.now();
      const zone = args.zone === 'local' ? Intl.DateTimeFormat().resolvedOptions().timeZone : args.zone;
      const schedule = draftSchedule(args.frequency, args.rule.trim(), zone, targetUrl, now);
      const [nextAt] = previewSchedule(schedule, now, 1);
      if (schedule.kind !== 'url' && !Number.isFinite(nextAt)) throw new Error('Choose a schedule with a future occurrence.');
      const input: TaskInput = {
        sourceSessionId: sessionId, name: args.name.trim(), instruction: args.instruction.trim(),
        model: { provider: session.provider, modelId: session.model }, schedule, approvalPolicy: 'ask',
        ...(targetUrl && { targetUrl }),
      };
      if (batch) completedBatches.add(batch);
      return { ...finished, details: { input, confirmationId: crypto.randomUUID(), ...(nextAt === undefined ? {} : { nextAt }) } };
    },
  };
}

export { bindDraftBatch, createDraftTaskTool, type TaskDraft };
