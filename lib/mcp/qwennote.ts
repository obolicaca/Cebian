import { mcpServers } from '@/lib/persistence/storage';
import { addMCPServer, updateMCPServer } from './store';

import { canUseQwennoteCredential, issuer, qwennoteEndpoint, qwennoteSessionKey, readQwennoteCredential, usesQwennoteSession } from './qwennote-constants';
import { getMCPManager } from './manager';
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

async function getClientId(redirect: string) {
  const key = `cebian.qwennote.client:${redirect}`;
  const cached = (await chrome.storage.local.get(key))[key];
  if (typeof cached === 'string' && cached) return cached;
  const register = await fetch(`${issuer}/register`, {method:'POST', redirect:'error', headers:{'Content-Type':'application/json'}, body: JSON.stringify({client_name:'Cebian',redirect_uris:[redirect],grant_types:['authorization_code'],response_types:['code'],token_endpoint_auth_method:'none'})});
  if (!register.ok) throw new Error(`Client registration failed (${register.status})`);
  const {client_id} = await register.json();
  if (typeof client_id !== 'string' || !client_id) throw new Error('Registration did not return a client ID');
  await chrome.storage.local.set({ [key]: client_id });
  return client_id;
}

async function authorizeQwennote() {
  const deadline = Date.now() + 10 * 60_000;
  const redirect = chrome.identity.getRedirectURL('qwennote');
  const client_id = await getClientId(redirect);
  const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
  const state = crypto.randomUUID();
  const challenge = encode(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
  const url = new URL('/authorize', issuer);
  url.search = new URLSearchParams({client_id,redirect_uri:redirect,response_type:'code',resource:qwennoteEndpoint,state,code_challenge:challenge,code_challenge_method:'S256',scope:'qwennote:read'}).toString();
  const result = await chrome.identity.launchWebAuthFlow({url:url.href,interactive:true});
  if (!result) throw new Error('Authorization did not complete');
  const returned = new URL(result);
  const code = returned.searchParams.get('code');
  if (Date.now() > deadline || returned.origin+returned.pathname !== redirect || returned.searchParams.get('state') !== state || !code) throw new Error('Authorization cancelled or callback validation failed');
  const response = await fetch(`${issuer}/token`, {method:'POST',redirect:'error',body:new URLSearchParams({grant_type:'authorization_code',client_id,redirect_uri:redirect,code,code_verifier:verifier,resource:qwennoteEndpoint})});
  if (!response.ok) throw new Error(`Token exchange failed (${response.status})`);
  const {access_token, scope, expires_in} = await response.json();
  if (scope !== undefined && scope !== 'qwennote:read') throw new Error('The granted scope is not read-only');
  if (typeof access_token !== 'string' || !access_token) throw new Error('No access token returned');
  const existing = (await mcpServers.getValue()).find(usesQwennoteSession);
  const config = {enabled:true,auth:{type:'none' as const},transport:{url:qwennoteEndpoint,type:'streamable-http' as const,headers:{}}};
  // Publish the new nonsecret generation before replacing the credential. If the
  // worker stops between these writes, neither the old catalog nor token matches.
  const catalogGrant = `oauth:${crypto.randomUUID()}`;
  const server = existing ? await updateMCPServer(existing.id,config,catalogGrant) : await addMCPServer({...config,name:'qwennote'},catalogGrant);
  await chrome.storage.session.set({[qwennoteSessionKey]: { serverId: server.id, access: access_token, catalogGrant, expires: Date.now() + (Number.isFinite(expires_in) ? expires_in : 3600) * 1000 }});
  return server.id;
}

async function connect(force: boolean) {
  const credential = await readQwennoteCredential();
  const existing = (await mcpServers.getValue()).find(s => s.enabled && usesQwennoteSession(s) && canUseQwennoteCredential(s, credential));
  const id = !force && existing
    ? existing.id : await authorizeQwennote();
  try {
    const tools = await getMCPManager().verifyConnection(id);
    return { status: 'connected' as const, tools: tools.filter(t => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes('model')).map(t => t.name) };
  } catch {
    return { status: 'authorized_discovery_failed' as const, tools: [] };
  }
}

let pending: ReturnType<typeof connect> | undefined;
export function connectQwennote(force = false) {
  return pending ??= connect(force).finally(() => { pending = undefined; });
}
