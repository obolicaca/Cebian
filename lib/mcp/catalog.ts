import { storage } from '#imports';
import { mcpServers, type MCPServerConfig } from '@/lib/persistence/storage';
import type { MCPTool } from './client';
import { catalogKey, configVersion, withCatalogLock } from './catalog-storage';
import { catalogAuthorization, type CatalogGrant } from './catalog-grant';
import { hasStructuralHints } from '@/lib/recorder/secret-hints';

const TOOL_CACHE_TTL_MS = 10 * 60_000;

interface CatalogTool { name: string; description: string; modelVisible: boolean }
interface Snapshot { fetchedAt: number; tools: CatalogTool[] }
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
        typeof tool.modelVisible !== 'boolean' || Object.keys(tool).length !== 3 || tool.name.includes('://') ||
        containsSecret(tool.name, secrets) || tool.description !== plainDescription(tool.description, secrets)) return false;
    names.add(tool.name);
  }
  return true;
}

function containsSecret(text: string, secrets: string[]) {
  return secrets.some(secret => !!secret && text.includes(secret)) || hasStructuralHints(text);
}

function plainDescription(raw: string | undefined, secrets: string[]): string {
  if (!raw || raw.length > 16_384) return '';
  const text = raw.replace(/https?:\/\/[^\s<>]+/gi, ' ').replace(/<[^<>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  if (containsSecret(text, secrets)) return '';
  return text.slice(0, MAX_DESCRIPTION).trimEnd();
}

async function saveCatalog(config: MCPServerConfig, grant: CatalogGrant, discovered: MCPTool[], fetchedAt: number, isCurrent: () => boolean) {
  if (grant === null || discovered.length > MAX_TOOLS) return;
  await withCatalogLock(async () => {
    const current = (await mcpServers.getValue()).find(s => s.id === config.id);
    if (!current?.enabled || configVersion(current) !== configVersion(config)) return;
    const auth = await catalogAuthorization(current);
    if (!auth || auth.grant !== grant || !isCurrent()) return;
    const tools = discovered.map(({ name, description, _meta }) => ({
      name, description: plainDescription(description, auth.secrets),
      modelVisible: !Array.isArray(_meta?.ui?.visibility) || _meta.ui.visibility.includes('model'),
    }));
    // Never truncate a list or tool identity: an unusable snapshot is not a successful empty/partial one.
    if (!validTools(tools, auth.secrets)) return;
    await storage.setItem<StoredSnapshot>(catalogKey(config.id), {
      schemaVersion: 1, serverId: config.id, configVersion: configVersion(config), fetchedAt, tools,
      ...(grant ? { grant } : {}),
    });
  });
}

async function readConfiguredCatalog() {
  const result: Record<string, Snapshot & { stale: boolean }> = Object.create(null);
  const configs = await mcpServers.getValue();
  // A corrupt source or inaccessible session must not hide other sources' offline history.
  await Promise.allSettled(configs.map(async config => {
    const snapshot = await storage.getItem<StoredSnapshot>(catalogKey(config.id));
    if (snapshot?.schemaVersion !== 1 || snapshot.serverId !== config.id || snapshot.configVersion !== configVersion(config)) return;
    const auth = await catalogAuthorization(config);
    if (!auth || auth.grant !== snapshot.grant) return;
    const { fetchedAt, tools } = snapshot;
    if (!Number.isSafeInteger(fetchedAt) || fetchedAt <= 0 || !validTools(tools, auth.secrets)) return;
    result[config.id] = { fetchedAt, tools, stale: Date.now() - fetchedAt >= TOOL_CACHE_TTL_MS };
  }));
  return result;
}

function readCatalog() {
  return withCatalogLock(readConfiguredCatalog);
}

export { readCatalog, saveCatalog, TOOL_CACHE_TTL_MS };
