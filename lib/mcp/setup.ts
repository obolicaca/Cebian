import { storage } from '#imports';
import type { MCPAuthConfig, MCPServerConfig, MCPTransportConfig } from '@/lib/persistence/storage';
import { mcpServers, verificationVersion } from './catalog-storage';
import { qwennoteEndpoint } from './qwennote-constants';
import { allowsEndpoint, isBearerToken, missingHeaderNames, parseSetupInput, parseSetupText, placeholder, readEndpoint,
  reviseSetupCandidate, type DraftIssue, type McpDraftRevision, type SetupCandidate } from './setup-parser';
import { writeMCPServer, type MCPServerInput } from './store';

type McpDraftSource = { text: string } | { input: MCPServerInput; serverId?: string; version?: string };
type McpDraftSelection = { key: string; action?: 'add' | 'update' | 'skip' | 'save_incomplete'; name?: string };
type McpDraftState = 'ready' | 'duplicate' | 'conflict' | 'incomplete' | 'unsupported';
type McpDraftAuth = 'none' | 'bearer' | 'headers' | 'oauth';

interface McpDraftFields {
  url?: string;
  transport?: MCPTransportConfig['type'];
  auth: McpDraftAuth;
  headerNames: string[];
  credentialsReady: boolean;
  authSpecified: boolean;
}

interface McpDraftRow extends McpDraftFields {
  key: string;
  name: string;
  state: McpDraftState;
  issues: DraftIssue[];
  inferredTransport: boolean;
  enabled?: boolean;
  missingHeaderNames?: string[];
  canSaveIncomplete?: true;
  serverId?: string;
  update?: McpDraftFields & {
    changes: Array<'name' | 'url' | 'transport' | 'auth' | 'headers' | 'credentials'>;
    issues: DraftIssue[];
  };
}

interface McpDraft {
  draftId: string;
  expiresAt: number;
  rows: McpDraftRow[];
}

interface McpDraftSaveRow {
  key: string;
  status: 'added' | 'updated' | 'reused' | 'skipped' | 'blocked' | 'stale' | 'failed' | 'saved_incomplete';
  serverId?: string;
  enabled?: boolean;
}
interface McpDraftSaveResult {
  draftId: string;
  rows: McpDraftSaveRow[];
}

type McpSetupErrorCode = 'draft_unavailable' | 'invalid_source' | 'invalid_selection' | 'selection_required' | 'storage_error';
class McpSetupError extends Error {
  constructor(readonly code: McpSetupErrorCode) {
    super(code);
  }
}

interface DraftRow {
  key: string;
  candidate: SetupCandidate;
  review: McpDraftRow;
  target?: { id: string; version: string };
}
interface DraftEntry {
  owner?: string;
  expiresAt: number;
  manual: boolean;
  serverId?: string;
  version?: string;
  draftRows: DraftRow[];
}
interface DraftReceipt {
  owner?: string;
  expiresAt: number;
  result: McpDraftSaveResult;
}

const missingBearer = { type: 'bearer' as const, token: '' };
const ttl = 15 * 60_000;
const maxDrafts = 32;
const mcpDraftExpiryAlarm = 'mcp:setup-drafts:expiry';
// Chrome 的 session storage 默认仅限受信任的扩展上下文。后台挂起后仍可确认。
const setupDrafts = storage.defineItem<Record<string, DraftEntry | DraftReceipt>>('session:mcp.setup-drafts', { fallback: {} });
let pendingDrafts = Promise.resolve();

function withDrafts<T>(work: (drafts: Record<string, DraftEntry | DraftReceipt>) => Promise<T>): Promise<T> {
  const next = pendingDrafts.then(async () => {
    const drafts = await setupDrafts.getValue();
    const expired = Object.keys(drafts).filter(id => drafts[id].expiresAt <= Date.now());
    for (const id of expired) delete drafts[id];
    if (expired.length) await setupDrafts.setValue(drafts);
    return work(drafts);
  });
  pendingDrafts = next.then(() => {}, () => {});
  return next.catch(error => {
    throw error instanceof McpSetupError ? error : new McpSetupError('storage_error');
  });
}

async function scheduleExpiry(drafts: Record<string, DraftEntry | DraftReceipt>) {
  try {
    const nextExpiry = Math.min(...Object.values(drafts).map(entry => entry.expiresAt));
    if (!Number.isFinite(nextExpiry)) {
      await chrome.alarms.clear(mcpDraftExpiryAlarm);
      return;
    }
    const existing = await chrome.alarms.get(mcpDraftExpiryAlarm);
    if (existing?.scheduledTime !== nextExpiry) await chrome.alarms.create(mcpDraftExpiryAlarm, { when: nextExpiry });
  } catch {
    // 后台重启和访问草稿时也会清理到期条目。
  }
}

async function sweepMcpDrafts(): Promise<void> {
  return withDrafts(scheduleExpiry);
}

function ownerEntry(drafts: Record<string, DraftEntry | DraftReceipt>, draftId: string, owner: string | undefined) {
  const entry = Object.hasOwn(drafts, draftId) ? drafts[draftId] : undefined;
  if (!entry || entry.owner !== owner) throw new McpSetupError('draft_unavailable');
  return entry;
}

function displayUrl(url: string | undefined, secrets: string[]): string | undefined {
  const target = readEndpoint(url);
  if (!target) return;
  let redactNext = false;
  const path = target.pathname.split('/').map(segment => {
    const namedSecret = /^(?:access[-_]?token|token|api[-_]?key|secret|password|credential|signature)$/i.test(segment);
    const hidden = redactNext || /[a-z0-9_-]{24,}|(?:token|key|secret|password|signature)=/i.test(segment) ||
      /%7b|%3c/i.test(segment) || redact(segment, secrets) !== segment || hasDecodedSecret(segment, secrets);
    redactNext = namedSecret;
    return hidden ? '…' : segment;
  });
  return redact(target.origin, secrets) + path.join('/') + (target.search ? '?…' : '') + (target.hash ? '#…' : '');
}

function hasDecodedSecret(value: string, secrets: string[]): boolean {
  if (!value.includes('%')) return false;
  try {
    const decoded = decodeURIComponent(value);
    return redact(decoded, secrets) !== decoded;
  } catch {
    return true;
  }
}

function redact(value: string, secrets: string[]): string {
  for (const secret of secrets) {
    if (!secret) continue;
    const encoded = encodeURIComponent(secret);
    if (value.includes(secret) || value.includes(encoded)) return '…';
  }
  return value;
}

function publicFields(fields: {
  url?: string;
  transport?: MCPTransportConfig['type'];
  auth?: MCPAuthConfig;
  headers?: Record<string, string>;
  oauth?: boolean;
  expectsBearer?: boolean;
  issues: DraftIssue[];
}, secrets: string[]): McpDraftFields {
  const names = Object.keys(fields.headers ?? {});
  const auth = fields.oauth ? 'oauth' : fields.expectsBearer || fields.auth?.type === 'bearer' ? 'bearer' : names.length ? 'headers' : 'none';
  return {
    url: displayUrl(fields.url, secrets),
    transport: fields.transport,
    auth,
    headerNames: [...(auth === 'bearer' ? ['Authorization'] : []), ...names].map(name => redact(name, secrets)),
    authSpecified: auth !== 'none' || fields.auth !== undefined,
    credentialsReady: !fields.issues.some(issue => ['auth_conflict', 'missing_credentials', 'oauth_required', 'unsupported_auth', 'invalid_headers'].includes(issue)),
  };
}

function ownSecrets(fields: Pick<SetupCandidate, 'auth' | 'headers' | 'url'>): string[] {
  const url = readEndpoint(fields.url);
  const headers = Object.entries(fields.headers ?? {});
  return [
    ...headers.flatMap(([name, value]) => name.toLowerCase() === 'authorization' ? [value, value.split(/\s+/, 2)[1] ?? ''] : [value]),
    ...(fields.auth?.type === 'bearer' ? [fields.auth.token] : []),
    ...(url ? [url.username, url.password, url.hash.slice(1), ...Array.from(url.searchParams.values())] : []),
  ].filter(Boolean);
}

function parseSource(source: McpDraftSource): { candidates: SetupCandidate[]; manual: boolean; serverId?: string; version?: string } {
  if (!source || typeof source !== 'object' || ('text' in source) === ('input' in source)) {
    throw new McpSetupError('invalid_source');
  }
  if ('text' in source) {
    if (typeof source.text !== 'string' || 'serverId' in source || 'version' in source) throw new McpSetupError('invalid_source');
    return { candidates: parseSetupText(source.text), manual: false };
  }
  if (source.serverId !== undefined && (typeof source.serverId !== 'string' || !source.serverId) ||
      source.version !== undefined && (typeof source.version !== 'string' || !source.serverId)) {
    throw new McpSetupError('invalid_source');
  }
  return { candidates: [parseSetupInput(source.input)], manual: true, serverId: source.serverId, version: source.version };
}

function stateFor(issues: DraftIssue[]): McpDraftState {
  if (issues.some(issue => ['unrecognized', 'unsupported_stdio', 'unsupported_transport', 'unsupported_auth', 'oauth_required', 'unsafe_http'].includes(issue))) {
    return 'unsupported';
  }
  return issues.length ? 'incomplete' : 'ready';
}

interface ReviewSource {
  manual: boolean;
  serverId?: string;
  version?: string;
}

const normalizedUrl = (url: string) => readEndpoint(url)?.href ?? url;
const headerEntries = (headers: Record<string, string> | undefined) =>
  Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]).sort(([a], [b]) => a.localeCompare(b));
const sameHeaders = (a: MCPTransportConfig, b: MCPTransportConfig) =>
  JSON.stringify(headerEntries(a.headers)) === JSON.stringify(headerEntries(b.headers));
const sameAuth = (a: MCPAuthConfig, b: MCPAuthConfig) =>
  a.type === b.type && (a.type !== 'bearer' || b.type === 'bearer' && a.token === b.token);
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const validName = (name: string) => !!name.trim() && name.length <= 256 && !/[\x00-\x1f\x7f]/.test(name);

function matchingNames(all: MCPServerConfig[], name: string) {
  return all.filter(server => sameName(server.name, name));
}

// 预览绑定完整配置。指纹只用于本地判断预览后是否有其它写入。
async function reviewVersion(server: MCPServerConfig): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(server));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

function serverInput(candidate: SetupCandidate, current?: MCPServerConfig): MCPServerInput & { auth: MCPAuthConfig } {
  const url = candidate.url!;
  const transport = {
    url: current && normalizedUrl(current.transport.url) === url ? current.transport.url : url,
    type: candidate.transport!,
    headers: candidate.replaceHeaders ? candidate.headers : current?.transport.headers,
  };
  if (current && sameHeaders(transport, current.transport)) transport.headers = current.transport.headers;
  return {
    name: candidate.name,
    enabled: current ? undefined : candidate.enabled,
    transport,
    auth: candidate.auth ?? current?.auth ?? { type: 'none' },
  };
}

function connectionChanges(input: ReturnType<typeof serverInput>, existing: MCPServerConfig): NonNullable<McpDraftRow['update']>['changes'] {
  const changes: NonNullable<McpDraftRow['update']>['changes'] = [];
  if (input.name !== existing.name) changes.push('name');
  if (normalizedUrl(input.transport.url) !== normalizedUrl(existing.transport.url)) changes.push('url');
  if (input.transport.type !== existing.transport.type) changes.push('transport');
  if (input.auth.type !== existing.auth.type) changes.push('auth');
  if (!sameHeaders(input.transport, existing.transport)) changes.push('headers');
  if (!sameAuth(input.auth, existing.auth) || changes.includes('headers')) changes.push('credentials');
  return changes;
}

function isQwennoteRoute(input: Pick<MCPServerConfig, 'auth' | 'transport'>): boolean {
  return normalizedUrl(input.transport.url) === qwennoteEndpoint &&
    input.auth.type === 'none' && !Object.keys(input.transport.headers ?? {}).some(name => name.toLowerCase() === 'authorization');
}

function updateIssues(candidate: SetupCandidate, input: ReturnType<typeof serverInput>, existing: MCPServerConfig, manual: boolean): DraftIssue[] {
  const { auth, transport: { headers, url } } = input;
  const issues: DraftIssue[] = [];
  if (existing.pendingSetup && (auth.type !== 'bearer' || !isBearerToken(auth.token))) issues.push('missing_credentials');
  const changed = normalizedUrl(existing.transport.url) !== normalizedUrl(url) || existing.transport.type !== input.transport.type;
  if (changed && (!candidate.auth && auth.type === 'bearer' || !candidate.replaceHeaders && Object.keys(headers ?? {}).length)) {
    issues.push('target_changed');
  }
  if (auth.type === 'bearer' && Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'authorization')) {
    issues.push('auth_conflict');
  }
  const endpoint = readEndpoint(url);
  if (endpoint && !allowsEndpoint(endpoint, manual, auth, headers)) issues.push('unsafe_http');
  if (isQwennoteRoute(input) && (changed || !isQwennoteRoute(existing))) issues.push('oauth_required');
  return issues;
}

function canSaveIncomplete(candidate: SetupCandidate, issues: DraftIssue[], source: ReviewSource, existing?: MCPServerConfig): boolean {
  const endpoint = readEndpoint(candidate.url);
  return !source.serverId && !!endpoint && !!candidate.transport && !!candidate.expectsBearer && !candidate.auth &&
    issues.length === 1 && issues[0] === 'missing_credentials' &&
    Object.values(candidate.headers ?? {}).every(value => !!value && !placeholder(value)) &&
    allowsEndpoint(endpoint, source.manual, missingBearer, candidate.headers) &&
    (!existing || !!existing.pendingSetup && connectionChanges({ ...serverInput(candidate), auth: missingBearer }, existing)
      .every(change => change === 'name'));
}

function canKeepLegacyHeaders(candidate: SetupCandidate, existing: MCPServerConfig): boolean {
  if (!candidate.url || !candidate.transport || candidate.expectsBearer && !candidate.auth) return false;
  const missingHeaders = Object.entries(candidate.headers ?? {}).filter(([, value]) => !value || placeholder(value));
  return missingHeaders.length > 0 && missingHeaders.every(([name, value]) => !value && name.toLowerCase() !== 'authorization') &&
    connectionChanges(serverInput(candidate, existing), existing).every(change => change === 'name');
}

async function reviewRows(
  candidates: SetupCandidate[], all: MCPServerConfig[], source: ReviewSource,
): Promise<DraftRow[]> {
  const sourceSecrets = candidates.flatMap(ownSecrets);
  const explicit = all.find(server => server.id === source.serverId);
  return Promise.all(candidates.map(async (candidate, index) => {
    const key = crypto.randomUUID();
    const matches = source.serverId ? [] : matchingNames(all, candidate.name);
    const existing = source.serverId ? explicit : matches.length === 1 ? matches[0] : undefined;
    const secrets = [...sourceSecrets, ...(existing ? ownSecrets({ ...existing.transport, auth: existing.auth }) : [])];
    const legacyHeaders = source.manual && !!explicit && canKeepLegacyHeaders(candidate, explicit);
    const issues = [...new Set(candidate.issues)].filter(issue => issue !== 'missing_credentials' || !legacyHeaders);
    if (matches.length > 1) issues.push('ambiguous');
    if (explicit?.pendingSetup && candidate.auth?.type !== 'bearer' && !issues.includes('missing_credentials')) {
      issues.push('missing_credentials');
    }
    if (source.serverId && (!explicit || source.version !== undefined && source.version !== verificationVersion(explicit))) issues.push('stale');
    if (candidate.name && !validName(candidate.name)) issues.push('unrecognized');
    const input = candidate.url && candidate.transport ? serverInput(candidate) : undefined;
    const oauth = !!candidate.oauth || !!input && isQwennoteRoute(input);
    const knownOauth = oauth && candidate.url === qwennoteEndpoint;
    if (candidate.oauth && !knownOauth) issues.push('unsupported_auth');
    const canReuse = !issues.length && !!input && !!existing &&
      connectionChanges(input, existing).every(change => change === 'name') &&
      (!explicit || input.name === explicit.name);
    if (knownOauth && !canReuse && !explicit) issues.push('oauth_required');
    const state = stateFor(issues);
    const missingHeaders = legacyHeaders ? [] : missingHeaderNames(candidate.headers).map(name => redact(name, secrets));
    const review: McpDraftRow = {
      key,
      name: redact(candidate.name, secrets) || 'MCP server ' + (index + 1),
      ...publicFields({ ...candidate, expectsBearer: candidate.expectsBearer || !!explicit?.pendingSetup, oauth, issues }, secrets),
      issues,
      state: state === 'ready' && canReuse ? 'duplicate' : state === 'ready' && existing && !explicit ? 'conflict' : state,
      inferredTransport: !!candidate.inferredTransport,
      enabled: candidate.enabled,
      missingHeaderNames: missingHeaders.length ? missingHeaders : undefined,
      ...(canSaveIncomplete(candidate, issues, source, existing) && { canSaveIncomplete: true as const }),
      serverId: existing?.id,
    };
    if (existing && input && state === 'ready' && !canReuse) {
      const merged = serverInput(candidate, existing);
      const conflicts = updateIssues(candidate, merged, existing, source.manual);
      if (all.some(server => server.id !== existing.id && sameName(server.name, merged.name))) conflicts.push('ambiguous');
      review.update = {
        ...publicFields({ ...merged.transport, auth: merged.auth, oauth: isQwennoteRoute(merged), issues: conflicts }, secrets),
        changes: connectionChanges(merged, existing),
        issues: conflicts,
      };
    }
    return { key, candidate, review, target: existing && { id: existing.id, version: await reviewVersion(existing) } };
  }));
}

async function createMcpDraft(source: McpDraftSource, owner?: string): Promise<McpDraft> {
  return withDrafts(async drafts => {
    if (Object.values(drafts).filter(entry => 'draftRows' in entry).length >= maxDrafts) throw new McpSetupError('draft_unavailable');
    const parsed = parseSource(source);
    if (owner !== undefined) {
      parsed.manual = false;
      for (const candidate of parsed.candidates) {
        const url = readEndpoint(candidate.url);
        if (url && !allowsEndpoint(url, false, candidate.auth, candidate.headers)) candidate.issues.push('unsafe_http');
      }
    }
    const draftId = crypto.randomUUID();
    const expiresAt = Date.now() + ttl;
    const draftRows = await reviewRows(parsed.candidates, await mcpServers.getValue(), parsed);
    drafts[draftId] = { owner, expiresAt, manual: parsed.manual, serverId: parsed.serverId, version: parsed.version, draftRows };
    await setupDrafts.setValue(drafts);
    await scheduleExpiry(drafts);
    return { draftId, expiresAt, rows: draftRows.map(row => row.review) };
  });
}

async function getMcpDraft(draftId: string, owner?: string): Promise<McpDraft> {
  return withDrafts(async drafts => {
    const entry = ownerEntry(drafts, draftId, owner);
    if (!('draftRows' in entry)) throw new McpSetupError('draft_unavailable');
    return { draftId, expiresAt: entry.expiresAt, rows: entry.draftRows.map(row => row.review) };
  });
}

function validateSelections(rows: DraftRow[], selections?: McpDraftSelection[]): Map<string, McpDraftSelection> {
  if (selections === undefined) {
    if (rows.length !== 1) throw new McpSetupError('selection_required');
    return new Map([[rows[0].key, { key: rows[0].key }]]);
  }
  if (!Array.isArray(selections) || selections.length > rows.length) throw new McpSetupError('invalid_selection');
  const selected = new Map<string, McpDraftSelection>();
  for (const selection of selections) {
    if (!selection || !rows.some(row => row.key === selection.key) || selected.has(selection.key) ||
        selection.action !== undefined && !['add', 'update', 'skip', 'save_incomplete'].includes(selection.action) ||
        selection.name !== undefined && (selection.action !== 'add' || typeof selection.name !== 'string' || !validName(selection.name)) ||
        Object.keys(selection).some(key => !['key', 'action', 'name'].includes(key))) {
      throw new McpSetupError('invalid_selection');
    }
    selected.set(selection.key, selection);
  }
  return selected;
}

async function saveRow(row: DraftRow, selection: McpDraftSelection | undefined, entry: DraftEntry): Promise<McpDraftSaveRow> {
  const { key, candidate, review, target } = row;
  if (!selection || selection.action === 'skip') return { key, status: 'skipped' };
  if (review.issues.includes('stale')) return { key, status: 'stale' };
  const defer = selection.action === 'save_incomplete';
  if (defer ? !review.canSaveIncomplete : review.state === 'incomplete' || review.state === 'unsupported') {
    return { key, status: 'blocked' };
  }
  const name = selection.name?.trim() ?? candidate.name;
  const update = review.state !== 'duplicate' && (selection.action === 'update' || !!entry.serverId);
  const rename = !sameName(name, candidate.name);
  if (review.state === 'conflict' && !update && !rename) return { key, status: 'blocked' };
  if (update && (!target || review.update?.issues.length || entry.serverId && selection.action === 'add')) {
    return { key, status: 'blocked' };
  }

  try {
    return await writeMCPServer<McpDraftSaveRow>(async all => {
      const stale = { value: { key, status: 'stale' as const } };
      const matches = update ? [] : matchingNames(all, name);
      if (matches.length > 1) return stale;
      const existing = update ? all.find(server => server.id === target?.id) : matches[0];
      const serverStatus = (status: McpDraftSaveRow['status']) => (server: MCPServerConfig): McpDraftSaveRow =>
        ({ key, status, serverId: server.id, enabled: server.enabled });
      if (target && !rename && (!existing || existing.id !== target.id || target.version !== await reviewVersion(existing))) {
        return stale;
      }
      const input = { ...serverInput(candidate, update ? existing : undefined), name };
      if (defer) {
        input.auth = missingBearer;
        if (!existing) return { input, saveIncomplete: true, saved: serverStatus('saved_incomplete') };
        return existing.pendingSetup && connectionChanges(input, existing).every(change => change === 'name')
          ? { value: serverStatus('saved_incomplete')(existing) } : stale;
      }
      if (existing && connectionChanges(input, existing).every(change => !update && change === 'name')) {
        return { value: serverStatus('reused')(existing) };
      }
      if (update && existing) {
        if (updateIssues(candidate, input, existing, entry.manual).length ||
            all.some(server => server.id !== existing.id && sameName(server.name, name))) return stale;
        return { id: existing.id, input, saved: serverStatus('updated') };
      }
      if (existing) return stale;
      return { input, saved: serverStatus('added') };
    });
  } catch {
    return { key, status: 'failed' };
  }
}

async function saveMcpDraft(draftId: string, selections?: McpDraftSelection[], owner?: string): Promise<McpDraftSaveResult> {
  return withDrafts(async drafts => {
    const entry = ownerEntry(drafts, draftId, owner);
    if ('result' in entry) return entry.result;
    const selected = validateSelections(entry.draftRows, selections);
    const rows: McpDraftSaveRow[] = [];
    for (const row of entry.draftRows) rows.push(await saveRow(row, selected.get(row.key), entry));
    const result = { draftId, rows };
    drafts[draftId] = { owner, expiresAt: Date.now() + ttl, result };
    await setupDrafts.setValue(drafts);
    await scheduleExpiry(drafts);
    return result;
  });
}

async function cancelMcpDraft(draftId: string, owner?: string): Promise<boolean> {
  return withDrafts(async drafts => {
    const entry = ownerEntry(drafts, draftId, owner);
    if ('result' in entry) return false;
    delete drafts[draftId];
    await setupDrafts.setValue(drafts);
    await scheduleExpiry(drafts);
    return true;
  });
}

async function reviseMcpDraft(draftId: string, key: string, patch: McpDraftRevision, owner?: string): Promise<McpDraft> {
  return withDrafts(async drafts => {
    const entry = ownerEntry(drafts, draftId, owner);
    if (!('draftRows' in entry)) throw new McpSetupError('draft_unavailable');
    const row = entry.draftRows.find(item => item.key === key);
    const candidate = row && reviseSetupCandidate(row.candidate, patch, entry.manual);
    if (!candidate) throw new McpSetupError('invalid_source');
    const draftRows = await reviewRows(entry.draftRows.map(item => item === row ? candidate : item.candidate), await mcpServers.getValue(), entry);
    const newId = crypto.randomUUID();
    const expiresAt = Date.now() + ttl;
    drafts[newId] = { ...entry, draftRows, expiresAt };
    delete drafts[draftId];
    await setupDrafts.setValue(drafts);
    await scheduleExpiry(drafts);
    return { draftId: newId, expiresAt, rows: draftRows.map(item => item.review) };
  });
}

export { createMcpDraft, getMcpDraft, saveMcpDraft, cancelMcpDraft, reviseMcpDraft, sweepMcpDrafts, mcpDraftExpiryAlarm, McpSetupError, type McpSetupErrorCode, type McpDraft, type McpDraftRow,
  type McpDraftState, type McpDraftSource, type McpDraftRevision, type McpDraftSelection, type McpDraftSaveResult, type McpDraftSaveRow };
