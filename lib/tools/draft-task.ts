import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type Static } from 'typebox';
import { getSession } from '@/lib/persistence/db';
import { previewSchedule } from '@/lib/tasks/schedule';
import type { TaskInput, TaskSchedule } from '@/lib/tasks/types';
import { TOOL_DRAFT_TASK } from './names';

const parameters = Type.Object({
  name: Type.Optional(Type.String()),
  instruction: Type.Optional(Type.String({ description: 'Self-contained instructions for the future run.' })),
  targetUrl: Type.Optional(Type.String({ description: 'Explicit HTTP(S) target supplied by the user.' })),
  sourceTabId: Type.Optional(Type.Integer({ description: 'For "this page", use the tabId from the conversation context. Its actual URL is resolved by Cebian.' })),
  kind: Type.Optional(Type.Union([
    Type.Literal('once'), Type.Literal('interval'), Type.Literal('hourly'), Type.Literal('daily'),
    Type.Literal('weekly'), Type.Literal('monthly'), Type.Literal('cron'), Type.Literal('url'),
  ])),
  zone: Type.Optional(Type.String({ description: 'IANA time zone. Defaults to this computer.' })),
  expression: Type.Optional(Type.String({ description: 'Five numeric Cron fields for hourly/daily/weekly/monthly/cron.' })),
  when: Type.Optional(Type.String({ description: 'One-time ISO timestamp including UTC offset or Z.' })),
  minutes: Type.Optional(Type.Integer({ minimum: 1, description: 'Interval in minutes.' })),
  match: Type.Optional(Type.Union([Type.Literal('exact'), Type.Literal('prefix')], { description: 'For URL triggers, match the exact path or its subtree.' })),
  approvalPolicy: Type.Optional(Type.Union([Type.Literal('ask'), Type.Literal('assist'), Type.Literal('full')], { description: 'Only specify when explicitly requested.' })),
}, { additionalProperties: false });

interface TaskDraft {
  scheduleHint?: Pick<TaskSchedule, 'kind'> & { zone?: string; match?: 'exact' | 'prefix' };
  input: Partial<TaskInput>;
  confirmationId: string;
  nextAt?: number;
}

function scheduleFromArgs(args: Static<typeof parameters>, url: string | undefined, now: number): TaskSchedule | undefined {
  const kind = args.kind;
  if (!kind) return;
  if (kind === 'url') return url && args.match ? { kind, url, match: args.match } : undefined;
  const zone = args.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  new Intl.DateTimeFormat(undefined, { timeZone: zone });
  if (kind === 'interval') return args.minutes ? { kind, minutes: args.minutes, anchor: now, zone } : undefined;
  if (kind === 'once') {
    if (!args.when) return;
    if (!/(Z|[+-]\d\d:\d\d)$/i.test(args.when)) throw new Error('Include a UTC offset in the one-time timestamp.');
    return { kind, when: Date.parse(args.when), zone };
  }
  return args.expression ? { kind, expression: args.expression, zone } : undefined;
}

function createDraftTaskTool(sessionId: string): AgentTool<typeof parameters, TaskDraft> {
  return {
    name: TOOL_DRAFT_TASK,
    label: 'Draft automatic task',
    description: 'Prepare an editable task for human review. Omit unknown fields. Only the user can save and enable it.',
    parameters,
    async execute(_callId, args) {
      const session = await getSession(sessionId);
      const input: Partial<TaskInput> = { sourceSessionId: sessionId, approvalPolicy: args.approvalPolicy ?? 'ask' };
      if (session?.provider && session.model) input.model = { provider: session.provider, modelId: session.model };
      if (args.name?.trim()) input.name = args.name.trim();
      if (args.instruction?.trim()) input.instruction = args.instruction.trim();
      const url = args.sourceTabId === undefined ? args.targetUrl : (await chrome.tabs.get(args.sourceTabId)).url;
      if (args.sourceTabId !== undefined && !url) throw new Error('The referenced tab has no readable URL. Ask for the page URL.');
      if (url) {
        const page = new URL(url);
        if (!['https:', 'http:'].includes(page.protocol)) throw new Error('Choose an HTTP or HTTPS page for the task.');
        input.targetUrl = page.href;
      }
      const now = Date.now();
      const schedule = scheduleFromArgs(args, input.targetUrl, now);
      let nextAt: number | undefined;
      if (schedule) {
        if (schedule.kind !== 'url') {
          [nextAt] = previewSchedule(schedule, now, 1);
          if (!Number.isFinite(nextAt)) throw new Error('Choose a schedule with a future occurrence.');
        }
        input.schedule = schedule;
      }
      const missing = (['name', 'instruction', 'schedule', 'model'] as const).filter(key => !input[key]);
      const guidance = missing.length ? ' Ask the user to complete these fields in the form: ' + missing.join(', ') + '.' : '';
      return {
        content: [{ type: 'text', text: 'Draft shown in chat. Nothing has been scheduled.' + guidance }],
        details: { input, ...(!schedule && args.kind ? { scheduleHint: { kind: args.kind, zone: args.zone, match: args.match } } : {}), confirmationId: crypto.randomUUID(), ...(nextAt === undefined ? {} : { nextAt }) },
      };
    },
  };
}

export { createDraftTaskTool, type TaskDraft };
