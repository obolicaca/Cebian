import type { MCPServerConfig } from '@/lib/persistence/storage';

export const issuer = 'https://minutes.qwennote.cn';
export const qwennoteEndpoint = `${issuer}/mcp`;
export const qwennoteSessionKey = 'cebian.qwennote.oauth.read.v1';

export function parseQwennoteCredential(value: unknown) {
  if (!value || typeof value !== 'object' || !('serverId' in value) || typeof value.serverId !== 'string' ||
      !('access' in value) || typeof value.access !== 'string' || !('expires' in value) || typeof value.expires !== 'number') return;
  const catalogGrant = 'catalogGrant' in value && typeof value.catalogGrant === 'string' ? value.catalogGrant : undefined;
  return { serverId: value.serverId, access: value.access, expires: value.expires, catalogGrant };
}

export async function readQwennoteCredential() {
  return parseQwennoteCredential((await chrome.storage.session.get(qwennoteSessionKey))[qwennoteSessionKey]);
}

export function usesQwennoteSession(config: MCPServerConfig) {
  return config.auth.type === 'none' && URL.canParse(config.transport.url) && new URL(config.transport.url).href === qwennoteEndpoint &&
    !Object.keys(config.transport.headers ?? {}).some(key => key.toLowerCase() === 'authorization');
}

type Credential = NonNullable<ReturnType<typeof parseQwennoteCredential>>;
export function sameQwennoteCredential(a: Credential | undefined, b: Credential | undefined) {
  return a?.serverId === b?.serverId && a?.access === b?.access && a?.catalogGrant === b?.catalogGrant && a?.expires === b?.expires;
}

export function canUseQwennoteCredential(config: MCPServerConfig, token: Credential | undefined): token is Credential {
  if (token?.serverId !== config.id || !token.access || !Number.isFinite(token.expires) || token.expires <= Date.now()) return false;
  if (config.catalogVersion?.startsWith('oauth:') || token.catalogGrant?.startsWith('oauth:')) return token.catalogGrant === config.catalogVersion;
  return true; // An existing legacy transport can still operate, but cannot establish offline catalog ownership.
}
