export const issuer = 'https://minutes.qwennote.cn';
export const qwennoteEndpoint = `${issuer}/mcp`;
export const qwennoteSessionKey = 'cebian.qwennote.oauth.read.v1';

export async function readQwennoteCredential() {
  const value = (await chrome.storage.session.get(qwennoteSessionKey))[qwennoteSessionKey];
  if (!value || typeof value !== 'object' || !('serverId' in value) || typeof value.serverId !== 'string' ||
      !('access' in value) || typeof value.access !== 'string' || !('expires' in value) || typeof value.expires !== 'number') return;
  const catalogGrant = 'catalogGrant' in value && typeof value.catalogGrant === 'string' ? value.catalogGrant : undefined;
  return { serverId: value.serverId, access: value.access, expires: value.expires, catalogGrant };
}
