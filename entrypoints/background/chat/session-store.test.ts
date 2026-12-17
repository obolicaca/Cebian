// fake-indexeddb 必须先于任何 Dexie 使用注入全局 indexedDB
import 'fake-indexeddb/auto';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { UNBOUND_TAB_ID } from '@/lib/agent/conversation-pages';
import Dexie from 'dexie';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  DexieSessionRepo,
  SESSION_META_SCHEMA,
  SESSION_MUTATIONS_SCHEMA,
  type SessionTreeDb,
  type SessionTreeMeta,
} from '@/lib/persistence/session-tree';
import { projectEntries } from '@/lib/agent/session-projection';
import { appendSessionMessage, sessionStore } from './session-store';
import { taskDb } from '@/lib/persistence/task-db';
import { matchesHistoryContent } from '@/lib/agent/history-search';
import { loadHistoryConversation } from '@/lib/agent/history-reference';
import { getSession, rebindConversationPage, recordConversationPage, toSessionRecord } from '@/lib/persistence/db';
import { collectSessions } from '@/lib/backup/sources/sessions';

const asMessage = (value: unknown) => value as AgentMessage;

/** 建一个带会话树 schema 的临时库并登记，afterEach 统一关闭、删除 */
const openDbs: SessionTreeDb[] = [];
function openDb(name: string): SessionTreeDb {
  const db = new Dexie(name) as SessionTreeDb;
  db.version(1).stores({ sessions: SESSION_META_SCHEMA, sessionMutations: SESSION_MUTATIONS_SCHEMA });
  openDbs.push(db);
  return db;
}
afterEach(async () => {
  for (const db of openDbs.splice(0)) {
    db.close();
    await db.delete();
  }
});

describe('appendSessionMessage · durable payload 兜底（issue #74）', () => {
  it('details 里嵌套 undefined 的 toolResult 能落树，重开会话后整轮对话完整', async () => {
    const dbName = `session-store-${crypto.randomUUID()}`;
    const db1 = openDb(dbName);
    const tree = await new DexieSessionRepo(db1).create({ id: 's1', title: 't' });
    const transcript = [
      asMessage({ role: 'user', content: [{ type: 'text', text: '部署一个网页' }], timestamp: 1 }),
      asMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'mcp__edgeone__deploy-html', arguments: {} }], timestamp: 2 }),
      asMessage({
        role: 'toolResult', toolCallId: 'c1', toolName: 'mcp__edgeone__deploy-html',
        content: [{ type: 'text', text: 'deployed' }],
        details: { server: { id: 'srv', name: 'edgeone' }, tool: 'deploy-html', structured: undefined },
        isError: false, timestamp: 3,
      }),
      asMessage({ role: 'assistant', content: [{ type: 'text', text: '部署好了' }], timestamp: 4 }),
    ];
    for (const message of transcript) await appendSessionMessage(tree, message);
    db1.close();

    const db2 = openDb(dbName);
    const reopened = await new DexieSessionRepo(db2).open({ id: 's1' } as SessionTreeMeta);
    const { messages } = projectEntries(await reopened.findEntriesOnBranch({ order: 'oldestFirst' }));
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    expect(Object.hasOwn((messages[2] as any).details, 'structured')).toBe(false);
  });

  it('compactionSummary 的 retainedTail 里带嵌套 undefined 的 toolResult 同样能落树', async () => {
    const db = openDb(`session-store-${crypto.randomUUID()}`);
    const tree = await new DexieSessionRepo(db).create({ id: 's4', title: 't' });
    const summary = asMessage({
      role: 'compactionSummary', summary: '摘要', tokensBefore: 100, timestamp: 1,
      retainedTail: [{
        role: 'toolResult', toolCallId: 'c1', toolName: 'demo',
        content: [{ type: 'text', text: 'ok' }], details: { structured: undefined }, isError: false, timestamp: 1,
      }],
    });
    await expect(appendSessionMessage(tree, summary)).resolves.toBeTypeOf('string');
    const { messages } = projectEntries(await tree.findEntriesOnBranch({ order: 'oldestFirst' }));
    expect(messages[0].role).toBe('compactionSummary');
    expect(Object.hasOwn((messages[0] as any).retainedTail[0].details, 'structured')).toBe(false);
  });

  it('sanitize 覆盖不到的形态（NaN）走 JSON 归一化副本落树，而不是让水位线卡死', async () => {
    const db = openDb(`session-store-${crypto.randomUUID()}`);
    const tree = await new DexieSessionRepo(db).create({ id: 's2', title: 't' });
    const message = asMessage({
      role: 'toolResult', toolCallId: 'c1', toolName: 'demo',
      content: [{ type: 'text', text: 'ok' }],
      details: { score: Number.NaN },
      isError: false, timestamp: 1,
    });
    await expect(appendSessionMessage(tree, message)).resolves.toBeTypeOf('string');
    const { messages } = projectEntries(await tree.findEntriesOnBranch({ order: 'oldestFirst' }));
    expect((messages[0] as any).details.score).toBeNull();
  });

  it('JSON 也无法表达的形态（循环引用）仍抛出原始 invalid_payload 错误', async () => {
    const db = openDb(`session-store-${crypto.randomUUID()}`);
    const tree = await new DexieSessionRepo(db).create({ id: 's3', title: 't' });
    const details: Record<string, unknown> = {};
    details.self = details;
    const message = asMessage({
      role: 'toolResult', toolCallId: 'c1', toolName: 'demo',
      content: [{ type: 'text', text: 'ok' }], details, isError: false, timestamp: 1,
    });
    await expect(appendSessionMessage(tree, message)).rejects.toMatchObject({ code: 'invalid_payload' });
  });
});


describe('conversation approval policy', () => {
  it('persists a policy per session without reordering history or carrying it through import', async () => {
    const fields = {
      title: 'Approval policy',
      model: 'test-model',
      provider: 'test-provider',
      userInstructions: '',
      thinkingLevel: 'off',
    };
    const existingId = crypto.randomUUID();
    const anotherId = crypto.randomUUID();
    await sessionStore.create({ ...fields, id: existingId });
    await sessionStore.create({ ...fields, id: anotherId });
    try {
      const original = await sessionStore.loadMeta(existingId);
      expect(original?.approvalPolicy).toBe('ask');
      await expect(sessionStore.setApprovalPolicy(existingId, 'full')).resolves.toBe(true);
      const loaded = await sessionStore.load(existingId);
      expect(loaded).toMatchObject({ approvalPolicy: 'full', updatedAt: original?.updatedAt });
      expect((await sessionStore.loadMeta(anotherId))?.approvalPolicy).toBe('ask');
      if (!loaded) throw new Error('Expected the saved session to load');
      expect(toSessionRecord(loaded).approvalPolicy).toBe('ask');
    } finally {
      await sessionStore.delete(existingId);
      await sessionStore.delete(anotherId);
    }
  });
});

it('keeps task transcripts readable after deletion and isolates them from ordinary lists and searches', async () => {
  const id = crypto.randomUUID();
  const ordinary = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const fields = { title: 'Shared title', model: 'model', provider: 'provider', userInstructions: '', thinkingLevel: 'off' };
  const message = asMessage({ role: 'user', content: 'shared content', timestamp: 1 });
  try {
    await taskDb.runs.add({
      id: runId, taskId: 'deleted-task', sessionId: id, name: 'Historical task', status: 'failed',
      trigger: 'manual', model: { provider: 'provider', modelId: 'model' }, approvalPolicy: 'ask', startedAt: 1,
    });
    await sessionStore.createWithMessages({ ...fields, id }, [message]);
    await sessionStore.createWithMessages({ ...fields, id: ordinary }, [message]);
    const ids = (await sessionStore.list()).map(row => row.id);
    expect(ids).toContain(ordinary);
    expect(ids).not.toContain(id);
    expect(await matchesHistoryContent(id, ['shared'])).toBe(false);
    expect(await matchesHistoryContent(id, ['content'], 'task')).toBe(true);
    expect(await matchesHistoryContent(id, ['absent'], 'task')).toBe(false);
    expect(await matchesHistoryContent(ordinary, ['content'], 'task')).toBe(false);
    expect(await matchesHistoryContent(ordinary, ['shared'])).toBe(true);
    expect((await loadHistoryConversation(id))?.messages).toEqual([message]);
  } finally {
    await sessionStore.delete(id);
    await sessionStore.delete(ordinary);
    await taskDb.runs.delete(runId);
  }
});

it('restores task origin independently of local run rows while retaining ordinary history', async () => {
  const legacyId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const ordinaryId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const ids: string[] = [legacyId, taskId, ordinaryId];
  const fields = { title: 'Shared title', model: 'm', provider: 'p', userInstructions: '', thinkingLevel: 'off' };
  const message: AgentMessage = { role: 'user', content: 'shared content', timestamp: 1 };
  const runtime: { sendMessage(message: unknown): Promise<{ ok: boolean }> } = chrome.runtime;
  const flush = vi.spyOn(runtime, 'sendMessage').mockResolvedValue({ ok: true });
  try {
    await taskDb.runs.add({
      id: runId, taskId: 'legacy-task', sessionId: legacyId, name: 'Legacy task',
      status: 'success', trigger: 'manual', model: { provider: 'p', modelId: 'm' },
      approvalPolicy: 'ask', startedAt: 1,
    });
    await sessionStore.createWithMessages({ ...fields, id: legacyId }, [message]);
    await sessionStore.createWithMessages({ ...fields, id: taskId, origin: 'task' }, [message]);
    await sessionStore.createWithMessages({ ...fields, id: ordinaryId }, [message]);
    const backup = (await collectSessions()).filter(row => ids.includes(row.id));
    const records = backup.map(row => ({ ...toSessionRecord(row), mutations: row.mutations }));

    await taskDb.runs.delete(runId);
    for (const id of ids) await sessionStore.delete(id);
    expect(await sessionStore.applyAll(records, 'merge')).toMatchObject({ written: 3 });
    const history = (await sessionStore.list()).map(row => row.id);
    expect(history.filter(id => ids.includes(id))).toEqual([ordinaryId]);
    for (const id of [legacyId, taskId]) {
      expect(await matchesHistoryContent(id, ['shared'])).toBe(false);
      expect(await matchesHistoryContent(id, ['content'], 'task')).toBe(true);
      expect((await loadHistoryConversation(id))?.messages).toEqual([message]);
    }
    expect(await matchesHistoryContent(ordinaryId, ['shared'])).toBe(true);
  } finally {
    flush.mockRestore();
    for (const id of ids) await sessionStore.delete(id);
    await taskDb.runs.delete(runId);
  }
});


it('restores a reopened webpage and merges a separate local page without replacing the transcript', async () => {
  const id = crypto.randomUUID();
  const fields = { id, title: 'Web conversation', model: 'm', provider: 'p', userInstructions: '', thinkingLevel: 'off' };
  const runtime: { sendMessage(message: unknown): Promise<{ ok: boolean }> } = chrome.runtime;
  const flush = vi.spyOn(runtime, 'sendMessage').mockResolvedValue({ ok: true });
  const home = { tabId: 7, title: 'Home', url: 'https://example.org/', operation: 'read_page', started: 10, callId: 'a', status: 'active' } as const;
  try {
    await sessionStore.createWithMessages(fields, []);
    await recordConversationPage(id, home);
    await rebindConversationPage(id, home, 23);
    const backup = (await collectSessions()).find(row => row.id === id)!;
    const record = { ...toSessionRecord(backup), mutations: backup.mutations };
    await sessionStore.delete(id);
    await sessionStore.createWithMessages({ ...fields, title: 'Local title' }, []);
    await recordConversationPage(id, { ...home, url: 'https://example.org/releases' });
    await sessionStore.applyAll([{ ...record, updatedAt: 0 }], 'merge');
    const restored = await getSession(id);
    expect(restored?.title).toBe('Local title');
    expect(restored?.webPages).toHaveLength(2);
    expect(restored?.webPages).toContainEqual({
      ...home,
      tabId: UNBOUND_TAB_ID,
      status: 'failed',
    });
    expect(restored?.webPages?.find((p) => p.url === home.url)?.boundTabId).toBeUndefined();
  } finally {
    flush.mockRestore();
    await sessionStore.delete(id);
  }
});
