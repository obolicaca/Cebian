import type { MCPServerConfig } from '@/lib/persistence/storage';
import { qwennoteEndpoint, readQwennoteCredential } from './qwennote-constants';

// undefined = static config authorization; null = no proven active session grant.
type CatalogGrant = string | null | undefined;

async function catalogAuthorization(config: MCPServerConfig): Promise<{ grant?: string; secrets: string[] } | null> {
  const secrets = Object.values(config.transport.headers ?? {}).flatMap(value => [value, value.replace(/^(Bearer|Basic)\s+/i, '')]);
  if (config.auth.type === 'bearer') secrets.push(config.auth.token);
  if (config.auth.type !== 'none' || new URL(config.transport.url).href !== qwennoteEndpoint) return { secrets };
  const value = await readQwennoteCredential();
  return value?.serverId === config.id && value.access && value.catalogGrant && Number.isFinite(value.expires) && value.expires > Date.now()
    ? { grant: value.catalogGrant, secrets: [...secrets, value.access] } : null;
}

export { catalogAuthorization, type CatalogGrant };
