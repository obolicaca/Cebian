import { storage } from '#imports';
import { mcpServers, type MCPServerConfig } from '@/lib/persistence/storage';
import { MCPClient, type MCPResourceContents, type MCPTool, type MCPToolResult } from './client';
import { ServerThrottle, type ThrottleAcquire } from './throttle';
import type { BreakerState } from './circuit-breaker';
import { readCatalog, saveCatalog, TOOL_CACHE_TTL_MS, type MCPCatalog } from './catalog';
import { configVersion, sameConnection, verificationVersion, withCatalogLock, type VerificationResult } from './catalog-storage';
import { catalogAuthorization } from './catalog-grant';
import { canUseQwennoteCredential, parseQwennoteCredential, qwennoteSessionKey, readQwennoteCredential, sameQwennoteCredential, usesQwennoteSession } from './qwennote-constants';

type PublicError = Exclude<VerificationResult, 'ok'>;
interface Recovery {
  version: string;
  failures: number;
  error: PublicError;
  nextRetryAt?: number;
  retryAfter?: number;
}

interface ServerEntry {
  config: MCPServerConfig;
  client: MCPClient;
  throttle: ServerThrottle;
  lifetime: AbortController;
  toolCache?: { tools: MCPTool[]; fetchedAt: number };
  lastValidatedAt?: number;
  verifying?: Promise<MCPTool[]>;
  recovery?: Recovery;
  credential?: Awaited<ReturnType<typeof readQwennoteCredential>>;
}

const RETRY_ALARM = 'mcp:retry';
const recoveryItem = storage.defineItem<Record<string, Recovery>>('local:mcp.recovery', { fallback: {} });
const MAX_CONCURRENT_VERIFICATIONS = 3;
const MIN_RETRY_MS = 30_000;
const MAX_RETRY_MS = 300_000;

export class ThrottleError extends Error {
  constructor(public readonly rejection: Exclude<ThrottleAcquire, { ok: true }>) {
    super(`MCP throttled: ${rejection.reason} (retryAfter=${rejection.retryAfterMs}ms)`);
    this.name = 'ThrottleError';
  }
}

class VerificationUnavailable extends Error {
  constructor(readonly category: PublicError) {
    super(`MCP verification unavailable: ${category}`);
  }
}

export interface ServerStatus {
  connected: boolean;
  breaker: BreakerState;
  state: 'incomplete' | 'connecting' | 'connected' | 'reconnecting' | 'needs_attention' | 'disconnected';
  error?: PublicError;
  lastValidatedAt?: number;
  nextRetryAt?: number;
}

export interface ServerToolsResult {
  server: MCPServerConfig;
  tools: MCPTool[];
  error?: unknown;
}

/** 后台拥有连接及工具缓存。只有重试计划跨后台运行周期保存。 */
class MCPManager {
  private entries = new Map<string, ServerEntry>();
  private handles = new WeakMap<MCPServerConfig, ServerEntry>();
  private transportFailures = new WeakMap<MCPClient, { error: unknown }>();
  private sessionClosures = new Map<string, Promise<void>>();
  private unwatch?: () => void;
  private initPromise?: Promise<void>;
  private started = false;
  private listeners = new Set<() => void>();
  private connectGate?: () => Promise<void>;
  private activeVerifications = 0;
  private verificationQueue: Array<() => void> = [];
  private recoveryWrites = Promise.resolve();

  async start(): Promise<void> {
    if (!this.started) {
      this.started = true;
      chrome.runtime.onStartup.addListener(this.onStartup);
      chrome.alarms.onAlarm.addListener(this.onAlarm);
      chrome.storage.onChanged.addListener(this.onCredentialChange);
      chrome.permissions?.onAdded?.addListener(this.onPermissionAdded);
      globalThis.addEventListener?.('online', this.onOnline);
    }
    await this.init();
    this.recover();
    this.persistRecovery();
  }

  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        let changes: MCPServerConfig[][] | undefined = [];
        this.unwatch = mcpServers.watch(next => {
          if (changes) changes.push(next ?? []);
          else this.reconcile(next ?? []);
        });
        const [configs, recovery] = await Promise.all([
          mcpServers.getValue(),
          recoveryItem.getValue().catch(() => ({} as Record<string, Recovery>)),
        ]);
        // 先挂监听以免读取期间漏掉保存，随后按事件顺序应用启停和配置变更。
        this.reconcile(configs, recovery);
        for (const next of changes) this.reconcile(next);
        changes = undefined;
      })().catch(error => {
        this.unwatch?.();
        this.unwatch = undefined;
        this.initPromise = undefined;
        throw error;
      });
    }
    return this.initPromise;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** 发送前等后台按最新配置装好 Origin 规则。 */
  setConnectGate(gate: () => Promise<void>): void {
    this.connectGate = gate;
  }

  async getEnabledServers(): Promise<MCPServerConfig[]> {
    await this.init();
    return [...this.entries.values()].filter(isEligible).map(({ config }) => config);
  }

  async getStatuses(): Promise<Record<string, ServerStatus>> {
    await this.init();
    const known = new Map(this.entries);
    const history = [...known.values()].some(entry => entry.lastValidatedAt === undefined)
      ? await readCatalog().catch(() => undefined) : undefined;
    return Object.fromEntries([...this.entries].map(([id, entry]) => [
      id, this.status(entry, known.get(id) === entry ? history?.[id] : undefined),
    ]));
  }

  async getStatus(serverId: string): Promise<ServerStatus | undefined> {
    await this.init();
    const entry = this.entries.get(serverId);
    if (!entry) return;
    const history = entry.lastValidatedAt === undefined ? await readCatalog().catch(() => undefined) : undefined;
    const current = this.entries.get(serverId);
    return current && this.status(current, current === entry ? history?.[serverId] : undefined);
  }

  verifyConnection(serverId: string, expectedVersion?: string): Promise<MCPTool[]> {
    return this.getTools(serverId, true, expectedVersion);
  }

  async getTools(serverId: string, refresh = false, expectedVersion?: string): Promise<MCPTool[]> {
    await this.init();
    const saved = (await mcpServers.getValue()).find(config => config.id === serverId);
    if (!saved) throw new Error(`MCP server not registered: ${serverId}`);
    if (!saved.enabled) throw new Error(`MCP server disabled: ${saved.name}`);
    if (expectedVersion !== undefined && verificationVersion(saved) !== expectedVersion) {
      throw new StaleConnection('The MCP configuration changed before verification');
    }
    await this.waitForSavedConfig(saved, expectedVersion);
    const entry = this.availableEntry(serverId);
    if (!sameGeneration(entry.config, saved) ||
      (expectedVersion !== undefined && verificationVersion(entry.config) !== expectedVersion)) throw staleEntryError(entry);
    if (entry.toolCache) await this.assertCredential(entry.config, entry.credential);
    this.assertCurrent(entry, entry.client);
    return this.discover(entry, refresh);
  }

  async getAllTools(): Promise<ServerToolsResult[]> {
    const servers = await this.getEnabledServers();
    return Promise.all(servers.map(async server => {
      try {
        const tools = await this.getTools(server.id);
        const owner = this.handles.get(server);
        if (!owner || this.entries.get(server.id) !== owner) throw new Error('The MCP connection changed during discovery');
        return { server, tools };
      } catch (error) {
        return { server, tools: [], error };
      }
    }));
  }

  async callTool(serverId: string, name: string, args: Record<string, unknown>, expectedConfig?: MCPServerConfig): Promise<MCPToolResult> {
    await this.init();
    const entry = this.availableEntry(serverId);
    const owner = expectedConfig && this.handles.get(expectedConfig);
    if (expectedConfig && (owner ? owner !== entry : !sameGeneration(entry.config, expectedConfig) ||
      entry.config.updatedAt !== expectedConfig.updatedAt)) {
      throw new Error('The MCP connection changed after approval. Request permission again.');
    }
    return this.request(entry, client => client.callTool(name, args));
  }

  async readResource(serverId: string, uri: string): Promise<MCPResourceContents> {
    await this.init();
    return this.request(this.availableEntry(serverId), client => client.readResource(uri));
  }

  async closeAll(): Promise<void> {
    if (this.started) {
      this.started = false;
      chrome.runtime.onStartup.removeListener(this.onStartup);
      chrome.alarms.onAlarm.removeListener(this.onAlarm);
      chrome.storage.onChanged.removeListener(this.onCredentialChange);
      chrome.permissions?.onAdded?.removeListener(this.onPermissionAdded);
      globalThis.removeEventListener?.('online', this.onOnline);
    }
    await this.initPromise?.catch(() => {});
    this.unwatch?.();
    this.unwatch = undefined;
    this.initPromise = undefined;
    const entries = [...this.entries.values()];
    await this.recoveryWrites;
    this.entries.clear();
    await Promise.allSettled([...entries.map(entry => this.retire(entry)), ...this.sessionClosures.values()]);
  }

  private status(entry: ServerEntry, snapshot?: MCPCatalog[string]): ServerStatus {
    const { config, recovery } = entry;
    const lastValidatedAt = entry.lastValidatedAt ?? (snapshot && snapshot !== 'legacy_protected' ? snapshot.fetchedAt : undefined);
    const connected = Boolean(entry.toolCache && entry.client.isConnected());
    const state = !isComplete(config) ? 'incomplete' : !config.enabled ? 'disconnected'
      : connected ? 'connected' : recovery?.nextRetryAt !== undefined ? 'reconnecting'
        : recovery && !entry.verifying ? 'needs_attention' : 'connecting';
    return {
      state, connected, breaker: entry.throttle.getBreakerState(),
      ...(recovery ? { error: recovery.error } : {}),
      ...(recovery?.nextRetryAt !== undefined ? { nextRetryAt: recovery.nextRetryAt } : {}),
      ...(lastValidatedAt !== undefined ? { lastValidatedAt } : {}),
    };
  }

  private notify(): void {
    for (const cb of this.listeners) {
      try { cb(); } catch { console.warn('[mcp] Could not refresh connected sessions'); }
    }
  }

  private reconcile(configs: MCPServerConfig[], restored?: Record<string, Recovery>): void {
    const ids = new Set(configs.map(config => config.id));
    let changed = false;
    for (const [id, entry] of this.entries) {
      if (ids.has(id)) continue;
      this.entries.delete(id);
      void this.retire(entry, true);
      changed = true;
    }
    for (const config of configs) {
      const entry = this.entries.get(config.id);
      if (entry && sameGeneration(entry.config, config)) {
        changed ||= entry.config.name !== config.name || entry.config.updatedAt !== config.updatedAt;
        entry.config = config;
        this.handles.set(config, entry);
        continue;
      }
      const recovery = restored && Object.hasOwn(restored, config.id) ? restored[config.id] : undefined;
      this.install(config, validRecovery(config, recovery) ? recovery : undefined, true);
      changed = true;
    }
    if (!restored) {
      this.recover();
      if (changed) this.persistRecovery();
    }
    if (changed) this.notify();
  }

  private install(config: MCPServerConfig, recovery?: Recovery, terminateOldSession = false): void {
    const previous = this.entries.get(config.id);
    const entry: ServerEntry = {
      config, recovery, lifetime: new AbortController(), throttle: new ServerThrottle(),
      client: this.createClient(config),
    };
    this.entries.set(config.id, entry);
    this.handles.set(config, entry);
    if (previous) void this.retire(previous, terminateOldSession && !supersedesOAuthGrant(previous.config, config));
  }

  private createClient(config: MCPServerConfig): MCPClient {
    const currentEntry = () => {
      const entry = this.entries.get(config.id);
      return entry?.client === client ? entry : undefined;
    };
    const client = new MCPClient(config, {
      beforeRequest: async () => {
        const entry = currentEntry();
        if (!entry) throw new Error('The MCP connection changed before sending a request');
        await this.assertStoredGeneration(entry, client);
      },
      onDisconnect: error => {
        const entry = currentEntry();
        if (!entry || !isEligible(entry)) return;
        if (!isConnectionFailure(error, true) || error instanceof StaleConnection) return;
        if (entry.verifying) this.transportFailures.set(client, { error });
        this.connectionFailed(entry, client, error);
      },
    });
    return client;
  }

  private async waitForSavedConfig(saved: MCPServerConfig, expectedVersion?: string): Promise<void> {
    const observed = () => {
      const config = this.entries.get(saved.id)?.config;
      return config && sameGeneration(config, saved) &&
        (expectedVersion === undefined || verificationVersion(config) === expectedVersion);
    };
    if (observed()) return;
    // 保存的应答可能早于 storage 事件。等现有监听完成协调，不越过已排队的 Origin 规则。
    await new Promise<void>(resolve => {
      const done = () => { stop(); clearTimeout(timer); resolve(); };
      const stop = this.subscribe(() => { if (observed()) done(); });
      const timer = setTimeout(done, 1000);
    });
  }

  private availableEntry(serverId: string): ServerEntry {
    const entry = this.entries.get(serverId);
    if (!entry) throw new Error(`MCP server not registered: ${serverId}`);
    if (!entry.config.enabled) throw new Error(`MCP server disabled: ${entry.config.name}`);
    if (!isEligible(entry)) throw new VerificationUnavailable('endpoint');
    return entry;
  }

  private discover(entry: ServerEntry, explicit = false, networkRestored = false): Promise<MCPTool[]> {
    if (entry.verifying) return entry.verifying;
    if (!explicit && entry.toolCache && entry.client.isConnected() &&
      Date.now() - entry.toolCache.fetchedAt < TOOL_CACHE_TTL_MS) return Promise.resolve(entry.toolCache.tools);

    const recovery = entry.recovery;
    if (recovery && !(networkRestored && mayRetryOnOnline(recovery)) &&
      (recovery.nextRetryAt !== undefined ? recovery.nextRetryAt > Date.now() : !explicit)) {
      return Promise.reject(new VerificationUnavailable(recovery.error));
    }

    const client = entry.client;
    const verifying = this.withVerificationSlot(entry, () => this.verify(entry, client)).finally(() => {
      if (entry.verifying === verifying) entry.verifying = undefined;
    });
    entry.verifying = verifying;
    return verifying;
  }

  private async withVerificationSlot(entry: ServerEntry, work: () => Promise<MCPTool[]>): Promise<MCPTool[]> {
    await new Promise<void>((resolve, reject) => {
      const signal = entry.lifetime.signal;
      const cancel = () => {
        const index = this.verificationQueue.indexOf(begin);
        if (index >= 0) this.verificationQueue.splice(index, 1);
        reject(signal.reason);
      };
      const begin = () => {
        signal.removeEventListener('abort', cancel);
        this.activeVerifications++;
        resolve();
      };
      if (this.activeVerifications < MAX_CONCURRENT_VERIFICATIONS) begin();
      else {
        this.verificationQueue.push(begin);
        signal.addEventListener('abort', cancel, { once: true });
      }
    });
    const signal = entry.lifetime.signal;
    let cancel!: () => void;
    try {
      signal.throwIfAborted();
      const retired = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      });
      return await Promise.race([work(), retired]);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.activeVerifications--;
      this.verificationQueue.shift()?.();
    }
  }

  private async verify(entry: ServerEntry, client: MCPClient): Promise<MCPTool[]> {
    const { throttle } = entry;
    const acquired = throttle.acquire();
    try {
      if (!acquired.ok) throw new ThrottleError(acquired);
      const origin = connectionOrigin(entry.config);
      const closing = origin && this.sessionClosures.get(origin);
      if (closing) await closing;
      await this.connectGate?.();
      await this.assertStoredGeneration(entry, client);
      const credential = await credentialFor(entry.config);
      this.assertCurrent(entry, client);
      if (!client.isConnected()) await client.connect();
      this.assertVerified(entry, client);
      const authorization = await catalogAuthorization(entry.config);
      this.assertVerified(entry, client);
      const tools = await client.listTools();
      const isCurrent = () => this.isCurrent(entry, client);
      await this.assertStoredGeneration(entry, client);
      await this.assertCredential(entry.config, credential);
      this.assertVerified(entry, client);
      const fetchedAt = Date.now();
      await saveCatalog(entry.config, authorization && authorization.grant, tools, fetchedAt, isCurrent)
        .catch(() => console.warn('[mcp] Could not save the local tool catalog'));
      this.assertVerified(entry, client);
      await this.assertStoredGeneration(entry, client);
      await this.assertCredential(entry.config, credential);
      this.assertVerified(entry, client);

      entry.toolCache = { tools, fetchedAt };
      entry.lastValidatedAt = fetchedAt;
      entry.credential = credential;
      entry.recovery = undefined;
      throttle.recordSuccess();
      this.persistRecovery();
      this.notify();
      return tools;
    } catch (error) {
      if (!this.isCurrent(entry, client)) {
        void client.close().catch(() => {});
        const lost = this.transportFailures.get(client);
        if (this.entries.get(entry.config.id) === entry && lost) throw lost.error;
        throw staleEntryError(entry);
      }
      if (error instanceof StaleConnection) {
        if (acquired.ok) throttle.recordSuccess();
        throw error;
      }
      if (!acquired.ok && entry.toolCache && client.isConnected()) throw error;
      if (acquired.ok) throttle.recordFailure(error);
      this.connectionFailed(entry, client, error, false);
      throw error;
    }
  }

  private async request<T>(entry: ServerEntry, run: (client: MCPClient) => Promise<T>): Promise<T> {
    if (!entry.toolCache || !entry.client.isConnected()) await this.discover(entry);
    const { client, throttle } = entry;
    await this.assertStoredGeneration(entry, client);
    if (!entry.toolCache || !client.isConnected()) throw new VerificationUnavailable(entry.recovery?.error ?? 'connection');
    const credential = entry.credential;
    await this.assertCredential(entry.config, credential);
    this.assertCurrent(entry, client);
    const acquired = throttle.acquire();
    if (!acquired.ok) throw new ThrottleError(acquired);
    try {
      const result = await run(client);
      await this.assertStoredGeneration(entry, client);
      await this.assertCredential(entry.config, credential);
      this.assertCurrent(entry, client);
      throttle.recordSuccess();
      return result;
    } catch (error) {
      if (this.isCurrent(entry, client) && !(error instanceof StaleConnection)) {
        throttle.recordFailure(error);
        if (isConnectionFailure(error)) this.connectionFailed(entry, client, error, false);
      }
      throw error;
    }
  }

  private assertVerified(entry: ServerEntry, client: MCPClient): void {
    this.assertCurrent(entry, client);
    if (!client.isConnected()) throw new Error('MCP transport closed');
  }

  private isCurrent(entry: ServerEntry, client: MCPClient): boolean {
    return this.entries.get(entry.config.id) === entry && entry.client === client && isEligible(entry);
  }

  private assertCurrent(entry: ServerEntry, client: MCPClient): void {
    if (!this.isCurrent(entry, client)) throw staleEntryError(entry);
  }

  private async assertStoredGeneration(entry: ServerEntry, client: MCPClient): Promise<void> {
    const config = (await mcpServers.getValue()).find(server => server.id === entry.config.id);
    if (!config || !sameGeneration(config, entry.config)) throw staleEntryError(entry);
    this.assertCurrent(entry, client);
  }

  private async assertCredential(config: MCPServerConfig, credential: ServerEntry['credential']): Promise<void> {
    if (!usesQwennoteSession(config)) return;
    const current = await credentialFor(config);
    if (!sameQwennoteCredential(credential, current)) throw new StaleConnection('The MCP authorization changed');
    if (credential && !canUseQwennoteCredential(config, current)) throw new VerificationUnavailable('auth');
  }

  private async retire(entry: ServerEntry, terminateSession = false): Promise<void> {
    entry.lifetime.abort(staleEntryError(entry));
    const origin = terminateSession && entry.config.transport?.type === 'streamable-http' && connectionOrigin(entry.config);
    // 同源端点可能重定向到同一个会话服务。已有同源连接或验证任务时只关闭本地传输。
    if (!origin || this.sessionClosures.has(origin) || [...this.entries.values()].some(other =>
      (other.verifying || other.client.isConnected()) && connectionOrigin(other.config) === origin)) {
      await entry.client.close().catch(() => {});
      return;
    }
    const closing = entry.client.close(async () => {
      // 重新授权先写配置，随后才替换会话凭据。发出 DELETE 前再次检查签发版本。
      if (!usesQwennoteSession(entry.config)) return true;
      const current = (await mcpServers.getValue()).find(config => config.id === entry.config.id);
      return !current || !supersedesOAuthGrant(entry.config, current);
    }).catch(() => {});
    this.sessionClosures.set(origin, closing);
    await closing;
    this.sessionClosures.delete(origin);
  }

  private connectionFailed(entry: ServerEntry, client: MCPClient, failure: unknown, recordThrottle = true): void {
    if (!this.isCurrent(entry, client)) return;
    if (recordThrottle) entry.throttle.recordFailure(failure);
    const error = verificationErrorCategory(failure);
    const failures = Math.min(5, (entry.recovery?.failures ?? 0) + 1);
    const serverRetryAt = failure instanceof Error && 'retryAt' in failure && typeof failure.retryAt === 'number' ? failure.retryAt : undefined;
    const delay = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * (2 ** (failures - 1)) * (1 + 0.15 * Math.random()));
    const retryAfter = failure instanceof ThrottleError ? Date.now() + failure.rejection.retryAfterMs : serverRetryAt;
    const nextRetryAt = ['connection', 'service', 'retry'].includes(error)
      ? Math.max(Date.now() + delay, retryAfter ?? 0) : undefined;
    entry.recovery = { version: configVersion(entry.config), failures, error, nextRetryAt, retryAfter };
    const hadTools = Boolean(entry.toolCache);
    entry.toolCache = undefined;
    entry.credential = undefined;
    entry.client = this.createClient(entry.config);
    void client.close().catch(() => {});
    this.persistRecovery();
    if (hadTools) this.notify();
  }

  private recover(networkRestored = false): void {
    if (!this.started) return;
    for (const entry of this.entries.values()) {
      if (!isEligible(entry) || entry.verifying) continue;
      if (entry.credential && entry.credential.expires <= Date.now()) {
        this.connectionFailed(entry, entry.client, new VerificationUnavailable('auth'));
      }
      if (!entry.toolCache) void this.discover(entry, false, networkRestored).catch(() => {});
    }
  }

  private persistRecovery(): void {
    if (!this.started) return;
    this.recoveryWrites = this.recoveryWrites.then(async () => {
      let nextWake = Infinity;
      await withCatalogLock(async () => {
        const configs = await mcpServers.getValue();
        const records: Array<[string, Recovery]> = [];
        for (const config of configs) {
          const entry = this.entries.get(config.id);
          if (!entry || !isEligible(entry) || !sameGeneration(config, entry.config)) continue;
          if (entry.recovery) records.push([config.id, entry.recovery]);
          // 保留在途重试的唤醒时间，防止后台在请求返回前挂起。
          const nextRetryAt = entry.recovery?.nextRetryAt;
          if (nextRetryAt !== undefined) {
            const wake = nextRetryAt <= Date.now() && entry.verifying ? Date.now() + MIN_RETRY_MS : nextRetryAt;
            nextWake = Math.min(nextWake, wake);
          }
          nextWake = Math.min(nextWake, entry.credential?.expires ?? Infinity);
        }
        await recoveryItem.setValue(Object.fromEntries(records)).catch(() => console.warn('[mcp] Could not save retry plans'));
      });
      if (Number.isFinite(nextWake)) {
        const alarm = await chrome.alarms.get(RETRY_ALARM);
        if (alarm?.scheduledTime !== nextWake) await chrome.alarms.create(RETRY_ALARM, { when: nextWake });
      } else await chrome.alarms.clear(RETRY_ALARM);
    }).catch(() => console.warn('[mcp] Could not schedule retry'));
  }

  private readonly onStartup = () => { void this.start().catch(() => console.warn('[mcp] Could not resume connections')); };
  private readonly onAlarm = (alarm: chrome.alarms.Alarm) => {
    if (alarm.name === RETRY_ALARM) this.onStartup();
  };
  private readonly onOnline = () => { void this.init().then(() => this.recover(true), this.onStartup); };
  private readonly onPermissionAdded = () => {
    void this.init().then(() => {
      for (const entry of this.entries.values()) {
        if (isEligible(entry) && entry.recovery?.error === 'permission') {
          void this.discover(entry, true).catch(() => {});
        }
      }
    }, this.onStartup);
  };
  private readonly onCredentialChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'session' || !changes[qwennoteSessionKey]) return;
    const change = changes[qwennoteSessionKey];
    const before = parseQwennoteCredential(change.oldValue), after = parseQwennoteCredential(change.newValue);
    if (sameQwennoteCredential(before, after)) return;
    void this.init().then(() => {
      if (!this.started) return;
      for (const id of new Set([before?.serverId, after?.serverId])) {
        const entry = id && this.entries.get(id);
        if (entry && usesQwennoteSession(entry.config)) this.install({ ...entry.config });
      }
      this.recover();
      this.persistRecovery();
      this.notify();
    }, this.onStartup);
  };
}

async function credentialFor(config: MCPServerConfig) {
  if (!usesQwennoteSession(config)) return;
  const credential = await readQwennoteCredential();
  if (credential?.serverId === config.id) return credential;
}

function supersedesOAuthGrant(previous: MCPServerConfig, next: MCPServerConfig): boolean {
  return usesQwennoteSession(previous) && next.catalogVersion?.startsWith('oauth:') === true &&
    next.catalogVersion !== previous.catalogVersion;
}

function connectionOrigin(config: MCPServerConfig): string | undefined {
  const endpoint = config.transport?.url;
  return endpoint && URL.canParse(endpoint) ? new URL(endpoint).origin : undefined;
}

function isComplete(config: MCPServerConfig): boolean {
  return Boolean(!config.pendingSetup && config.name?.trim() && config.transport?.url?.trim() && config.auth
    && (config.auth.type !== 'bearer' || config.auth.token?.trim()));
}

function isEligible(entry: ServerEntry): boolean {
  return entry.config.enabled && isComplete(entry.config);
}

function sameGeneration(a: MCPServerConfig, b: MCPServerConfig): boolean {
  return a.enabled === b.enabled && !!a.pendingSetup === !!b.pendingSetup &&
    configVersion(a) === configVersion(b) && sameConnection(a, b);
}

function validRecovery(config: MCPServerConfig, value: Recovery | undefined): value is Recovery {
  return !!(config.enabled && value && value.version === configVersion(config) &&
    ['auth', 'permission', 'endpoint', 'retry', 'service', 'connection'].includes(value.error) &&
    Number.isInteger(value.failures) && value.failures >= 1 && value.failures <= 5 &&
    (value.nextRetryAt === undefined || Number.isFinite(value.nextRetryAt)) &&
    (value.retryAfter === undefined || Number.isFinite(value.retryAfter)));
}

function mayRetryOnOnline(value: Recovery): boolean {
  return value.error === 'connection' && (value.retryAfter === undefined || value.retryAfter <= Date.now());
}

function errorCode(error: unknown): number | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'number' ? error.code : undefined;
}

function isConnectionFailure(error: unknown, transportSignal = false): boolean {
  const code = errorCode(error);
  // JSON-RPC 业务错误仍返回原调用方。只有断线和超时影响连接。
  return code === undefined
    ? transportSignal || error instanceof TypeError || (error instanceof Error && error.name === 'NetworkError')
    : code > 0 || code === -32000 || code === -32001;
}

export function verificationErrorCategory(error: unknown): PublicError {
  if (error instanceof VerificationUnavailable) return error.category;
  const code = errorCode(error);
  if (code === 401) return 'auth';
  if (code === 403) return 'permission';
  if (code === 429 || error instanceof ThrottleError) return 'retry';
  if (code === -32603 || (code !== undefined && code >= 500)) return 'service';
  if (code !== undefined && (code === -1 || code < -32001 || (code >= 200 && code < 500 && code !== 408))) return 'endpoint';
  return 'connection';
}

class StaleConnection extends Error {}

function staleEntryError(entry: ServerEntry): Error {
  return new StaleConnection(`MCP server "${entry.config.name}" was reconfigured or removed while connecting`);
}

let singleton: MCPManager | undefined;

export function getMCPManager(): MCPManager {
  if (!singleton) singleton = new MCPManager();
  return singleton;
}

/** Test/reset hook. Not for production use. */
export async function __resetMCPManager(): Promise<void> {
  if (singleton) await singleton.closeAll();
  singleton = undefined;
}
