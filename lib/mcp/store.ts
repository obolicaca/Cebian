import {
  mcpServers,
  type MCPServerConfig,
  type MCPTransportConfig,
  type MCPAuthConfig,
} from '@/lib/persistence/storage';
import { t } from '@/lib/i18n';
import { mutateMcpServers } from './catalog-storage';
import { isBearerToken } from './setup-parser';

/**
 * CRUD helpers around the `mcpServers` storage item.
 *
 * All mutations go through here so we can centralise validation, timestamp
 * bookkeeping, and (later) emit change events for the manager to react to.
 *
 * UI components should prefer `useStorageItem(mcpServers)` for reactive reads
 * and call these helpers for writes.
 */

export interface MCPServerInput {
  name: string;
  enabled?: boolean;
  transport: MCPTransportConfig;
  auth?: MCPAuthConfig;
}

/**
 * Validates and returns a normalized copy of `input` (trimmed name/url/token).
 * Throws on invalid input.
 */
function validateAndNormalize(input: MCPServerInput, saveIncomplete = false): MCPServerInput & { auth: MCPAuthConfig } {
  const name = input.name?.trim();
  if (!name) throw new Error(t('settings.mcp.errors.nameRequired'));

  const url = input.transport?.url?.trim();
  if (!url) throw new Error(t('settings.mcp.errors.urlRequired'));

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(t('settings.mcp.errors.urlInvalid', [url]));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(t('settings.mcp.errors.urlScheme', [parsed.protocol]));
  }

  if (input.transport.type !== 'streamable-http' && input.transport.type !== 'sse') {
    throw new Error(`Unsupported MCP transport: ${String(input.transport.type)}`);
  }

  let auth: MCPAuthConfig = input.auth ?? { type: 'none' };
  if (auth.type === 'bearer') {
    const token = auth.token?.trim();
    if (!token && !saveIncomplete) throw new Error(t('settings.mcp.errors.bearerTokenRequired'));
    auth = { type: 'bearer', token: token ?? '' };
  }

  // Reject Authorization in transport.headers when bearer auth is set —
  // the client wrapper would silently overwrite it, which is confusing.
  if (auth.type === 'bearer' && input.transport.headers) {
    for (const key of Object.keys(input.transport.headers)) {
      if (key.toLowerCase() === 'authorization') {
        throw new Error(t('settings.mcp.errors.authHeaderConflict'));
      }
    }
  }

  return {
    name,
    enabled: input.enabled,
    transport: { ...input.transport, url },
    auth,
  };
}

export async function getMCPServer(id: string): Promise<MCPServerConfig | undefined> {
  const all = await mcpServers.getValue();
  return all.find((s) => s.id === id);
}

/**
 * Throws if `name` clashes with another server's name (case-insensitive).
 * `excludeId` lets `updateMCPServer` ignore the record being edited.
 *
 * Names are the user-visible identifier (cards, error toasts, future tool
 * namespacing); allowing duplicates would make the UI ambiguous and could
 * cause MCP tool name collisions when we prefix tools with their server name.
 */
function assertNameUnique(name: string, all: MCPServerConfig[], excludeId?: string): void {
  const lc = name.toLowerCase();
  if (all.some((s) => s.id !== excludeId && s.name.toLowerCase() === lc)) {
    throw new Error(t('settings.mcp.errors.nameTaken', [name]));
  }
}

type MCPServerPatch = Omit<Partial<MCPServerInput>, 'transport'> & { transport?: Partial<MCPTransportConfig> };
type ServerWrite<T> = (
  { input: MCPServerInput; id?: undefined; saveIncomplete?: true }
  | { id: string; input: MCPServerPatch; saveIncomplete?: never }
) & {
  saved: (server: MCPServerConfig) => T;
};

// 选择目标、复核预览版本和提交，都发生在共享的配置锁内。
async function writeMCPServer<T>(
  plan: (all: MCPServerConfig[]) => { value: T } | ServerWrite<T> | Promise<{ value: T } | ServerWrite<T>>,
  issuedGrant?: string,
): Promise<T> {
  return mutateMcpServers(async (all, write) => {
    const decision = await plan(all);
    if ('value' in decision) return decision.value;
    const { id, input, saved, saveIncomplete } = decision;
    const current = id === undefined ? undefined : all.find(s => s.id === id);
    if (id !== undefined && !current) throw new Error(`MCP server not found: ${id}`);
    const norm = current
      ? validateAndNormalize({
        name: input.name ?? current.name,
        enabled: input.enabled ?? current.enabled,
        transport: { ...current.transport, ...input.transport },
        auth: input.auth ?? current.auth,
      })
      : validateAndNormalize(input as MCPServerInput, saveIncomplete);
    if (saveIncomplete && (norm.auth.type !== 'bearer' || norm.auth.token !== '') ||
        current?.pendingSetup && (norm.auth.type !== 'bearer' || !isBearerToken(norm.auth.token))) {
      throw new Error(t('settings.mcp.errors.bearerTokenRequired'));
    }
    if (norm.name.toLowerCase() !== current?.name.toLowerCase()) assertNameUnique(norm.name, all, id);
    const now = Date.now();
    const pendingSetup = saveIncomplete ? { enableOnCompletion: norm.enabled ?? true } : undefined;
    const next: MCPServerConfig = {
      ...(current ?? { id: crypto.randomUUID(), schemaVersion: 1, createdAt: now }),
      name: norm.name,
      enabled: pendingSetup ? false : (input.enabled ?? current?.pendingSetup?.enableOnCompletion ?? norm.enabled ?? true),
      pendingSetup,
      transport: norm.transport,
      auth: norm.auth,
      updatedAt: current ? Math.max(now, current.updatedAt + 1) : now,
    };
    const configs = current ? all.map(s => s.id === id ? next : s) : [...all, next];
    const written = await write(configs, issuedGrant ? { id: next.id, grant: issuedGrant } : undefined);
    return saved(written.find(s => s.id === next.id)!);
  });
}

export async function addMCPServer(input: MCPServerInput, issuedGrant?: string): Promise<MCPServerConfig> {
  return writeMCPServer(() => ({ input, saved: server => server }), issuedGrant);
}

/** transport 内的字段浅合并。显式提供 headers: undefined 可以清空请求头。 */
export async function updateMCPServer(id: string, patch: MCPServerPatch, issuedGrant?: string): Promise<MCPServerConfig> {
  return writeMCPServer(() => ({ id, input: patch, saved: server => server }), issuedGrant);
}

export async function removeMCPServer(id: string): Promise<void> {
  return mutateMcpServers(async (all, write) => { await write(all.filter(s => s.id !== id)); });
}

/** 切换开关时允许保留已经失效、按新版规则不能保存的旧配置。 */
export async function setMCPServerEnabled(id: string, enabled: boolean): Promise<MCPServerConfig> {
  return mutateMcpServers(async (all, write) => {
    const current = all.find(s => s.id === id);
    if (!current) throw new Error(`MCP server not found: ${id}`);
    const next = {
      ...current,
      enabled: !current.pendingSetup && enabled,
      ...(current.pendingSetup && { pendingSetup: { enableOnCompletion: enabled } }),
      updatedAt: Math.max(Date.now(), current.updatedAt + 1),
    };
    const written = await write(all.map(s => s.id === id ? next : s));
    return written.find(s => s.id === id)!;
  });
}

export { writeMCPServer };
