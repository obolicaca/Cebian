import type { MCPServerConfig } from '@/lib/persistence/storage';
import { readQwennoteCredential, usesQwennoteSession } from './qwennote-constants';

// undefined = static config authorization; null = no proven active session grant.
type CatalogGrant = string | null | undefined;

function publicHeader(key: string, value: string) {
  // Only exempt conventional public values: a standard header can still contain
  // private vendor parameters. Unknown/custom headers are always treated as secrets.
  const parts = value.toLowerCase().split(',').map(part => part.trim().replace(/\s*;\s*q=[01](?:\.\d{1,3})?$/, ''));
  switch (key.toLowerCase()) {
    case 'accept': case 'content-type':
      return parts.every(p => /^(?:\*\/\*|application\/(?:json|octet-stream|x-www-form-urlencoded)|text\/(?:plain|html|event-stream))(?:\s*;\s*charset=utf-8)?$/.test(p));
    case 'accept-language': return parts.every(p => /^(?:\*|[a-z]{2,3}(?:-(?:hans|hant|latn|cyrl))?(?:-[a-z]{2}|-\d{3})?)$/.test(p));
    case 'accept-encoding': return parts.every(p => /^(?:gzip|br|deflate|zstd|identity|\*)$/.test(p));
    case 'content-length': return /^\d+$/.test(value);
    case 'cache-control': return parts.every(p => /^(?:no-cache|no-store|public|private|max-age=\d+)$/.test(p));
    case 'mcp-protocol-version': return /^\d{4}-\d{2}-\d{2}$/.test(value);
    default: return false;
  }
}

function endpointSecrets(config: MCPServerConfig) {
  const url = new URL(config.transport.url);
  const secrets = new Set<string>();
  // URLSearchParams normalizes escapes and '+'. A server may echo the wire spelling instead.
  for (const pair of url.search.slice(1).split('&')) {
    const eq = pair.indexOf('=');
    if (eq >= 0 && eq < pair.length - 1) secrets.add(pair.slice(eq + 1));
  }
  for (const value of [url.username, url.password, ...url.searchParams.values()]) {
    if (!value) continue;
    secrets.add(value);
    secrets.add(encodeURIComponent(value));
    try { secrets.add(decodeURIComponent(value)); } catch { /* already literal text */ }
  }
  for (const [key, value] of Object.entries(config.transport.headers ?? {})) {
    if (publicHeader(key, value)) continue;
    secrets.add(value);
    // The authentication scheme is extensible; a server may echo just the opaque credentials.
    const credentials = /^(?:proxy-)?authorization$/i.test(key)
      ? value.trim().replace(/^\S+[ \t]+/, '') : value.replace(/^(Bearer|Basic)\s+/i, '');
    secrets.add(credentials);
  }
  if (config.auth.type === 'bearer') secrets.add(config.auth.token);
  return [...secrets];
}

async function catalogAuthorization(config: MCPServerConfig, purpose: 'discovery' | 'history' = 'discovery'): Promise<{ grant?: string; secrets: string[] } | null> {
  const secrets = endpointSecrets(config);
  if (!usesQwennoteSession(config)) return { secrets };
  const grant = config.catalogVersion;
  if (!grant?.startsWith('oauth:')) return null; // Legacy snapshots have no durable identity binding.
  const value = await readQwennoteCredential();
  if (!value) return purpose === 'history' ? { grant, secrets } : null;
  if (value.serverId !== config.id || !value.access || value.catalogGrant !== grant || !Number.isFinite(value.expires)) return null;
  return purpose === 'history' || value.expires > Date.now() ? { grant, secrets: [...secrets, value.access] } : null;
}

export { catalogAuthorization, type CatalogGrant };
