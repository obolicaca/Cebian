import { storage } from '#imports';
import { mcpServers, type MCPServerConfig } from '@/lib/persistence/storage';
import type { MCPTool } from './client';
import { catalogKey, configVersion, withCatalogLock } from './catalog-storage';
import { catalogAuthorization, type CatalogGrant } from './catalog-grant';
import { hasStructuralHints } from '@/lib/recorder/secret-hints';
import { readQwennoteCredential, usesQwennoteSession } from './qwennote-constants';

const TOOL_CACHE_TTL_MS = 10 * 60_000;

interface CatalogTool { name: string; displayName?: string; description: string; modelVisible: boolean }
interface Snapshot { fetchedAt: number; tools: CatalogTool[] }
type MCPCatalogEntry = Snapshot & { stale: boolean };
/** Missing = unknown; null = read failure; legacy_protected carries no tool or credential data. */
type MCPCatalog = Record<string, MCPCatalogEntry | 'legacy_protected' | null | undefined>;
interface StoredSnapshot extends Snapshot { schemaVersion: 1; configVersion: string; serverId: string; grant?: string }

const MAX_DESCRIPTION = 1024;
const MAX_TOOLS = 4096;
function validTools(tools: CatalogTool[], secrets: string[]): boolean {
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) return false;
  const names = new Set<string>();
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim() || tool.name.length > 128 ||
        /[<>\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(tool.name) || names.has(tool.name) ||
        typeof tool.description !== 'string' || tool.description.length > MAX_DESCRIPTION ||
        typeof tool.modelVisible !== 'boolean' || Object.keys(tool).length !== (Object.hasOwn(tool, 'displayName') ? 4 : 3) ||
        (tool.displayName !== undefined && (typeof tool.displayName !== 'string' || !tool.displayName || tool.displayName !== plainText(tool.displayName, secrets, 128))) || tool.name.includes('://') ||
        containsSecret(tool.name, secrets) || tool.description !== plainText(tool.description, secrets)) return false;
    names.add(tool.name);
  }
  return true;
}

function containsSecret(text: string, secrets: string[]) {
  const privateText = (value: string) => secrets.some(secret => !!secret && value.includes(secret)) ||
    /[^\s@<>]@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+/u.test(value);
  if (privateText(text) || hasStructuralHints(text)) return true;
  if (!text.includes('%')) return false;
  try { return privateText(decodeURIComponent(text)); } catch { return privateText(text.replace(/%40/gi, '@')); }
}

function plainText(raw: string | undefined, secrets: string[], limit = MAX_DESCRIPTION): string {
  if (!raw || raw.length > 16_384) return '';
  const text = raw.replace(/https?:\/\/[^\s<>]+/gi, ' ').replace(/<[^<>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  if (containsSecret(text, secrets)) return '';
  return text.slice(0, limit).trimEnd();
}

async function saveCatalog(config: MCPServerConfig, grant: CatalogGrant, discovered: MCPTool[], fetchedAt: number, isCurrent: () => boolean) {
  if (grant === null || discovered.length > MAX_TOOLS) return;
  await withCatalogLock(async () => {
    const current = (await mcpServers.getValue()).find(s => s.id === config.id);
    if (!current?.enabled || configVersion(current) !== configVersion(config)) return;
    const auth = await catalogAuthorization(current);
    if (!auth || auth.grant !== grant || !isCurrent()) return;
    const tools = discovered.map(({ name, title, description, _meta }) => {
      const displayName = plainText(title, auth.secrets, 128);
      return { name, ...(displayName && displayName !== name ? { displayName } : {}), description: plainText(description, auth.secrets),
        modelVisible: !Array.isArray(_meta?.ui?.visibility) || _meta.ui.visibility.includes('model') };
    });
    // Never truncate a list or tool identity: an unusable snapshot is not a successful empty/partial one.
    if (!validTools(tools, auth.secrets)) return;
    await storage.setItem<StoredSnapshot>(catalogKey(config.id), {
      schemaVersion: 1, serverId: config.id, configVersion: configVersion(config), fetchedAt, tools,
      ...(grant ? { grant } : {}),
    });
  });
}

async function readConfiguredCatalog() {
  const result: MCPCatalog = Object.create(null);
  const configs = await mcpServers.getValue();
  // A corrupt source or inaccessible session must not hide other sources' offline history.
  const reads = await Promise.allSettled(configs.map(async config => {
    const snapshot = await storage.getItem<StoredSnapshot>(catalogKey(config.id));
    if (usesQwennoteSession(config) && !config.catalogVersion?.startsWith('oauth:')) {
      const credential = await readQwennoteCredential();
      const hasLegacySession = credential?.serverId === config.id && !!credential.access && !credential.catalogGrant?.startsWith('oauth:');
      const hasLegacyRecord = snapshot?.schemaVersion === 1 && snapshot.serverId === config.id &&
        snapshot.configVersion === configVersion(config) && !!snapshot.grant && !snapshot.grant.startsWith('oauth:');
      if (hasLegacySession || hasLegacyRecord) result[config.id] = 'legacy_protected';
      return;
    }
    if (snapshot?.schemaVersion !== 1 || snapshot.serverId !== config.id || snapshot.configVersion !== configVersion(config)) return;
    const auth = await catalogAuthorization(config, 'history');
    if (!auth || auth.grant !== snapshot.grant) return;
    const { fetchedAt, tools } = snapshot;
    if (!Number.isSafeInteger(fetchedAt) || fetchedAt <= 0 || !Number.isFinite(new Date(fetchedAt).getTime()) || !validTools(tools, auth.secrets)) return;
    result[config.id] = { fetchedAt, tools, stale: Date.now() - fetchedAt >= TOOL_CACHE_TTL_MS };
  }));
  reads.forEach((read, i) => { if (read.status === 'rejected') result[configs[i].id] = null; });
  return result;
}

function readCatalog() {
  return withCatalogLock(readConfiguredCatalog);
}

export { readCatalog, saveCatalog, TOOL_CACHE_TTL_MS, type MCPCatalog, type MCPCatalogEntry };
