import type { MCPAuthConfig, MCPTransportConfig } from '@/lib/persistence/storage';
import type { MCPServerInput } from './store';

type DraftIssue = 'unrecognized' | 'ambiguous' | 'missing_url' | 'invalid_url' | 'missing_transport'
  | 'missing_credentials' | 'invalid_headers' | 'auth_conflict' | 'unsupported_stdio'
  | 'unsupported_transport' | 'oauth_required' | 'unsupported_auth' | 'unsafe_http'
  | 'target_changed' | 'stale';

interface SetupCandidate {
  name: string;
  inferredName?: boolean;
  url?: string;
  transport?: MCPTransportConfig['type'];
  inferredTransport?: boolean;
  auth?: MCPAuthConfig;
  headers?: Record<string, string>;
  replaceHeaders?: boolean;
  enabled?: boolean;
  oauth?: boolean;
  expectsBearer?: boolean;
  issues: DraftIssue[];
}

interface McpDraftRevision {
  bearerToken?: string;
  headers?: Record<string, string>;
  url?: string;
  transport?: MCPTransportConfig['type'];
}

const httpMethods = /^(?:https?):\/\//i;
const conventionalEndpoint = /\/mcp\/?$/i;
const headerName = /^[!#$%&'*+.^_|~0-9A-Za-z-]+$/;
const badHeaderValue = /[\x00-\x08\x0a-\x1f\x7f-\uFFFF]/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key);

function placeholder(value: string): boolean {
  return /[$][{]|[{][{]|<[^\s<>]+>|%7b|%3c|(?:\*|•|●|█){2,}|^\s*[.⋯…-]+\s*$|^\s*(?:x{3,}|(?:your|insert|replace|example|placeholder|redacted)(?:[-_ ]\w+)*|change[-_ ]?me|token[_-]?here)\s*$/i.test(value);
}

function isBearerToken(value: string): boolean {
  return /^[A-Za-z0-9._~+/-]+=*$/.test(value) && !placeholder(value);
}

function readEndpoint(value: string | undefined): URL | undefined {
  if (!value || !httpMethods.test(value) || /[\s\\]/.test(value) || !URL.canParse(value)) return;
  return new URL(value);
}

function isLoopback(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname.startsWith('127.') && /^(?:\d+\.){3}\d+$/.test(url.hostname);
}

function allowsEndpoint(url: URL, manual: boolean, auth: MCPAuthConfig | undefined, headers: Record<string, string> | undefined): boolean {
  return manual || url.protocol === 'https:' ||
    (isLoopback(url) && auth?.type !== 'bearer' && !Object.keys(headers ?? {}).length && !url.search && !url.hash);
}

function transportType(value: unknown): MCPTransportConfig['type'] | 'stdio' | undefined {
  if (typeof value !== 'string') return;
  switch (value.toLowerCase().trim().replaceAll(/[\s_]+/g, '-')) {
    case 'streamable-http': case 'streamablehttp': case 'http': return 'streamable-http';
    case 'sse': return 'sse';
    case 'stdio': return 'stdio';
  }
}

function headerValues(raw: unknown, issues: DraftIssue[]): Record<string, string> | undefined {
  if (raw === undefined) return;
  if (!isRecord(raw) || Object.keys(raw).length > 64) {
    issues.push('invalid_headers');
    return;
  }
  const entries = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(raw)) {
    if (!headerName.test(name) || typeof value !== 'string' || badHeaderValue.test(value) || entries.has(name.toLowerCase())) {
      issues.push('invalid_headers');
      continue;
    }
    if (!value.trim() || placeholder(value)) issues.push('missing_credentials');
    entries.set(name.toLowerCase(), [name, value.trim()]);
  }
  return Object.fromEntries(entries.values());
}

function parseAuth(raw: Record<string, unknown>, manual: boolean, candidate: SetupCandidate): void {
  const { auth, token, bearerToken, authentication } = raw;
  const authField = typeof auth === 'string' ? auth : isRecord(auth) ? auth.type : undefined;
  const declared = authField ?? authentication;
  if (authField !== undefined && authentication !== undefined &&
      (typeof authField !== 'string' || typeof authentication !== 'string' || authField.trim().toLowerCase() !== authentication.trim().toLowerCase())) {
    candidate.issues.push('auth_conflict');
  }
  const authType = typeof declared === 'string' ? declared.trim().toLowerCase() : undefined;
  const authorization = Object.keys(candidate.headers ?? {}).find(name => name.toLowerCase() === 'authorization');
  const header = authorization && candidate.headers?.[authorization];
  const bearer = /^Bearer(?:\s+(.*))?$/i.exec(header || '');
  const tokens = [isRecord(auth) ? auth.token : undefined, token, bearerToken, bearer?.[1]]
    .filter(value => value !== undefined)
    .map(value => typeof value === 'string' ? value.trim() : '');
  const explicitBearer = authType === 'bearer' || authType === 'bearer token';
  const explicitNone = authType === 'none' || authType === 'no auth';
  candidate.oauth = authType === 'oauth' || authType === 'oauth2' || authType === 'oauth 2.0';
  candidate.expectsBearer = explicitBearer || tokens.length > 0 || !!bearer;
  if (auth !== undefined && declared === undefined || authType === undefined && declared !== undefined ||
      authType && !explicitNone && !explicitBearer && !candidate.oauth && !['headers', 'static headers'].includes(authType)) {
    candidate.issues.push('unsupported_auth');
  }
  if (new Set(tokens).size > 1 || (!manual && explicitNone && candidate.expectsBearer) ||
      (candidate.expectsBearer && authorization && !bearer) || (candidate.oauth && (tokens.length || authorization))) {
    candidate.issues.push('auth_conflict');
  }
  if (candidate.expectsBearer) {
    const value = tokens[0];
    if (!value || !isBearerToken(value)) candidate.issues.push('missing_credentials');
    else candidate.auth = { type: 'bearer', token: value };
    if (authorization && bearer) delete candidate.headers?.[authorization];
  } else if (explicitNone) {
    candidate.auth = { type: 'none' };
  }
}

function parseCandidate(raw: Record<string, unknown>, manual = false): SetupCandidate {
  const details = isRecord(raw.transport) ? raw.transport : undefined;
  const issues: DraftIssue[] = [];
  const candidates = [raw.url, raw.endpoint, details?.url].filter(value => value !== undefined);
  const urls = candidates.map(value => typeof value === 'string' ? value.trim() : '');
  const endpoint = new Set(urls).size === 1 ? readEndpoint(urls[0]) : undefined;
  const transports = [raw.type, raw.protocol, details?.type, details ? undefined : raw.transport]
    .filter(value => value !== undefined).map(transportType);
  const transport = transports[0];
  if (new Set(urls).size > 1 || new Set(transports).size > 1) issues.push('ambiguous');
  if (has(raw, 'command') || has(raw, 'args') || transport === 'stdio') issues.push('unsupported_stdio');
  if (transports.includes(undefined)) issues.push('unsupported_transport');
  if (!urls.length || urls.length === 1 && !urls[0]) issues.push('missing_url');
  else if (!endpoint && new Set(urls).size === 1) issues.push('invalid_url');
  if (endpoint && (endpoint.username || endpoint.password || placeholder(urls[0]))) issues.push('invalid_url');
  const inferredTransport = !transports.length && endpoint?.protocol === 'https:' && conventionalEndpoint.test(endpoint.pathname);
  if (!transports.length && !inferredTransport) issues.push('missing_transport');
  if (raw.headers !== undefined && details?.headers !== undefined) issues.push('ambiguous');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const candidate: SetupCandidate = {
    name: name || endpoint?.hostname || '',
    inferredName: !name,
    url: endpoint?.href,
    transport: inferredTransport ? 'streamable-http' : transport === 'stdio' ? undefined : transport,
    inferredTransport: !!inferredTransport,
    headers: headerValues(raw.headers === undefined ? details?.headers : raw.headers, issues),
    replaceHeaders: manual || has(raw, 'headers') || !!details && has(details, 'headers'),
    enabled: manual && typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    issues,
  };
  parseAuth(raw, manual, candidate);
  if (endpoint && !allowsEndpoint(endpoint, manual, candidate.auth, candidate.headers)) issues.push('unsafe_http');
  return candidate;
}

// JSON.parse 接受重复键并静默覆盖，无法把该结果当作用户确认的配置。
function parseJsonWithDuplicates(text: string) {
  const value: unknown = JSON.parse(text);
  const duplicates = new WeakMap<object, Set<string>>();
  const tokens = text.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g) ?? [];
  let at = 0;
  function scan(node: unknown, depth: number): void {
    if (depth > 64) throw new Error('JSON nesting limit');
    const token = tokens[at++];
    if (token === '{') {
      const seen = new Set<string>();
      const repeated = new Set<string>();
      while (tokens[at] !== '}') {
        const key: string = JSON.parse(tokens[at++]);
        if (seen.has(key)) repeated.add(key);
        seen.add(key);
        at++; // :
        scan(isRecord(node) && has(node, key) ? node[key] : undefined, depth + 1);
        if (tokens[at] === ',') at++;
      }
      if (isRecord(node) && repeated.size) duplicates.set(node, repeated);
      at++;
    } else if (token === '[') {
      for (let index = 0; tokens[at] !== ']'; index++) {
        scan(Array.isArray(node) ? node[index] : undefined, depth + 1);
        if (tokens[at] === ',') at++;
      }
      at++;
    }
  }
  scan(value, 0);
  return { value, duplicates };
}

function parseJsonCandidate(raw: Record<string, unknown>): SetupCandidate {
  const candidate = parseCandidate(raw);
  if (typeof raw.enabled === 'boolean') candidate.enabled = raw.enabled;
  else if (has(raw, 'enabled')) candidate.issues.push('ambiguous');
  return candidate;
}

function parseJson(text: string): SetupCandidate[] {
  const { value: raw, duplicates } = parseJsonWithDuplicates(text);
  if (!isRecord(raw)) return [unrecognized()];
  function hasDuplicates(value: unknown): boolean {
    return !!value && typeof value === 'object' && (duplicates.has(value) || Object.values(value).some(hasDuplicates));
  }
  if (!has(raw, 'mcpServers')) {
    const row = parseJsonCandidate(raw);
    if (hasDuplicates(raw)) row.issues.push('ambiguous');
    return [row];
  }
  if (!isRecord(raw.mcpServers)) return [unrecognized()];
  const entries = Object.entries(raw.mcpServers);
  if (!entries.length || entries.length > 100) return [unrecognized()];
  const repeatedNames = duplicates.get(raw.mcpServers);
  return entries.map(([name, value]) => {
    if (!isRecord(value)) return { ...unrecognized(), name };
    const row = parseJsonCandidate({ ...value, name });
    if (duplicates.has(raw) || repeatedNames?.has(name) || hasDuplicates(value) ||
        typeof value.name === 'string' && value.name.trim() !== name) row.issues.push('ambiguous');
    return row;
  });
}

function unrecognized(): SetupCandidate {
  return { name: '', issues: ['unrecognized'] };
}

const aliases = new Map([
  ['name', 'name'], ['server name', 'name'], ['\u540d\u79f0', 'name'], ['\u670d\u52a1\u540d\u79f0', 'name'],
  ['url', 'url'], ['endpoint', 'url'], ['mcp endpoint', 'url'], ['mcp url', 'url'], ['mcp server url', 'url'],
  ['mcp \u5730\u5740', 'url'], ['mcp \u670d\u52a1\u5730\u5740', 'url'], ['\u670d\u52a1\u7aef\u70b9', 'url'], ['\u7aef\u70b9', 'url'], ['\u5730\u5740', 'url'],
  ['transport', 'type'], ['type', 'type'], ['protocol', 'type'], ['\u4f20\u8f93\u534f\u8bae', 'type'], ['\u534f\u8bae', 'type'],
  ['auth', 'auth'], ['authentication', 'auth'], ['\u8ba4\u8bc1\u65b9\u5f0f', 'auth'], ['\u8ba4\u8bc1', 'auth'],
  ['token', 'token'], ['bearer token', 'token'], ['bearertoken', 'token'],
  ['command', 'command'], ['args', 'args'],
]);

function stripInline(value: string): string {
  const trimmed = value.trim();
  const quoted = /^(["'\x60])([\s\S]*)\1$/.exec(trimmed);
  return quoted ? quoted[2].trim() : trimmed;
}

function readFieldPair(line: string): [string, string] | undefined {
  const text = line.trim();
  if (httpMethods.test(text)) return;
  if (text.includes('|')) {
    const cells = text.replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/);
    if (cells.length === 2 && !/[:\uff1a]/.test(cells[0])) {
      return [cells[0], cells[1].replace(/\\\|/g, '|')];
    }
    if (text.startsWith('|')) return;
  }
  const tabbed = /^[ \t]*([^\t:\uff1a]{1,80})\t+([^\t]*)$/.exec(line);
  if (tabbed) return [tabbed[1], tabbed[2]];
  const normalized = line.replace(/^(\s*(?:[-*]\s+)?)\*\*([^*:\uff1a]+)[:\uff1a]\*\*/, '$1$2:');
  const pair = /^\s*(?:[-*]\s+)?([^:\uff1a]{1,80})[:\uff1a]\s*(.*)$/.exec(normalized);
  if (pair) return [pair[1], pair[2]];
}

function parseFields(text: string): SetupCandidate {
  const raw: Record<string, unknown> = {};
  let ambiguous = false;
  let inHeaders = false;
  const headers = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const pair = readFieldPair(line);
    if (!pair) continue;
    const fieldName = stripInline(pair[0]).replace(/^\*\*([^*]+)\*\*$/, '$1');
    const rawValue = pair[1];
    const label = fieldName.toLowerCase();
    if (label === 'headers' || label === '\u8bf7\u6c42\u5934') {
      if (rawValue.trim()) {
        try {
          const { value: values, duplicates } = parseJsonWithDuplicates(rawValue);
          if (!isRecord(values) || duplicates.has(values)) ambiguous = true;
          else for (const [name, value] of Object.entries(values)) {
            if (typeof value !== 'string' || headers.has(name)) ambiguous = true;
            else headers.set(name, value);
          }
        } catch {
          ambiguous = true;
        }
      }
      inHeaders = true;
      continue;
    }
    const field = aliases.get(label);
    const value = stripInline(rawValue);
    if (field) {
      if (has(raw, field) && raw[field] !== value) ambiguous = true;
      raw[field] = value;
      inHeaders = false;
    } else if (label === 'authorization' || label.startsWith('x-') || inHeaders && headerName.test(label)) {
      if (Array.from(headers.keys()).some(name => name.toLowerCase() === label)) ambiguous = true;
      headers.set(fieldName, value);
    } else {
      inHeaders = false;
    }
  }
  if (headers.size) raw.headers = Object.fromEntries(headers);
  const row = Object.keys(raw).length ? parseCandidate(raw) : unrecognized();
  if (ambiguous) row.issues.push('ambiguous');
  return row;
}

function parseTextPart(text: string): SetupCandidate[] {
  if (/^[{[]/.test(text)) {
    try {
      return parseJson(text);
    } catch {
      return [unrecognized()];
    }
  }
  if (readEndpoint(text)) return [parseCandidate({ url: text })];
  return [parseFields(text)];
}

function parseSetupText(text: string): SetupCandidate[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 256_000) return [unrecognized()];
  if (/^[{[]/.test(trimmed)) return parseTextPart(trimmed);
  const fences = /^\s*[\x60]{3,}(json|text|plaintext|ini|yaml|yml)?[ \t]*\r?\n([\s\S]*?)^\s*[\x60]{3,}[ \t]*$/gim;
  const blocks = Array.from(trimmed.matchAll(fences)).flatMap(([, , body]) => parseTextPart(body.trim()))
    .filter(row => row.issues[0] !== 'unrecognized');
  const fields = parseTextPart(trimmed.replace(/^\s*[\x60]{3,}[^\n]*\n[\s\S]*?^\s*[\x60]{3,}[ \t]*$/gm, '').trim());
  const declared = fields[0]?.url || fields[0]?.issues.includes('ambiguous');
  const rows = [...blocks, ...(declared || blocks.length === 0 ? fields : [])];
  return rows.length <= 100 ? rows : [unrecognized()];
}

function parseSetupInput(input: MCPServerInput): SetupCandidate {
  if (!isRecord(input) || !isRecord(input.transport) || typeof input.name !== 'string' || !input.name.trim()) return unrecognized();
  return parseCandidate(
    { name: input.name, transport: input.transport, auth: input.auth, enabled: input.enabled },
    true,
  );
}

function missingHeaderNames(headers: Record<string, string> | undefined): string[] {
  return Object.entries(headers ?? {}).filter(([, value]) => !value || placeholder(value)).map(([name]) => name);
}

function reviseSetupCandidate(candidate: SetupCandidate, patch: McpDraftRevision, manual: boolean): SetupCandidate | undefined {
  if (!isRecord(patch) || Object.keys(patch).some(key => !['bearerToken', 'headers', 'url', 'transport'].includes(key)) ||
      candidate.issues.some(issue => ['ambiguous', 'auth_conflict', 'unsupported_stdio', 'unrecognized'].includes(issue))) return;
  const { bearerToken, headers, url, transport } = patch;
  if (bearerToken === undefined && headers === undefined && url === undefined && transport === undefined) return;
  if (bearerToken !== undefined && (typeof bearerToken !== 'string' || !isBearerToken(bearerToken.trim()) ||
      !candidate.expectsBearer || candidate.auth?.type === 'bearer')) return;

  const endpoint = typeof url === 'string' ? readEndpoint(url.trim()) : undefined;
  if (url !== undefined && (typeof url !== 'string' || !endpoint || endpoint.username || endpoint.password || placeholder(url) ||
      !candidate.issues.some(issue => issue === 'missing_url' || issue === 'invalid_url'))) return;
  if (transport !== undefined && (transport !== 'sse' && transport !== 'streamable-http' ||
      !candidate.inferredTransport && !candidate.issues.some(issue => issue === 'missing_transport' || issue === 'unsupported_transport'))) return;

  const nextHeaders = { ...candidate.headers };
  if (headers !== undefined) {
    if (!isRecord(headers) || !Object.keys(headers).length) return;
    const missing = new Map(missingHeaderNames(candidate.headers).map(name => [name.toLowerCase(), name]));
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      const existing = missing.get(key);
      if (!existing || typeof value !== 'string' || !value.trim() || badHeaderValue.test(value) || placeholder(value)) return;
      nextHeaders[existing] = value.trim();
      missing.delete(key);
    }
  }

  const issues = candidate.issues.filter(issue => issue !== 'missing_credentials' && issue !== 'unsafe_http' &&
    !(endpoint && (issue === 'missing_url' || issue === 'invalid_url')) &&
    !(transport && (issue === 'missing_transport' || issue === 'unsupported_transport')));
  const next: SetupCandidate = {
    ...candidate,
    name: endpoint && candidate.inferredName ? endpoint.hostname : candidate.name,
    url: endpoint?.href ?? candidate.url,
    transport: transport ?? candidate.transport,
    inferredTransport: !transport && candidate.inferredTransport,
    auth: undefined,
    headers: candidate.headers || headers ? nextHeaders : undefined,
    issues,
  };
  if (endpoint && !transport && (!candidate.transport || candidate.inferredTransport) && !issues.includes('unsupported_transport')) {
    next.inferredTransport = endpoint.protocol === 'https:' && conventionalEndpoint.test(endpoint.pathname);
    next.transport = next.inferredTransport ? 'streamable-http' : undefined;
    next.issues = issues.filter(issue => issue !== 'missing_transport');
    if (!next.transport) next.issues.push('missing_transport');
  }
  parseAuth({
    auth: candidate.auth ?? (candidate.expectsBearer ? 'bearer' : candidate.oauth ? 'oauth' : undefined),
    bearerToken,
  }, manual, next);
  if (missingHeaderNames(next.headers).length) next.issues.push('missing_credentials');
  const target = readEndpoint(next.url);
  if (target && !allowsEndpoint(target, manual, next.auth, next.headers)) next.issues.push('unsafe_http');
  return next;
}

export { allowsEndpoint, isBearerToken, missingHeaderNames, parseSetupInput, parseSetupText, placeholder, readEndpoint,
  reviseSetupCandidate, type DraftIssue, type McpDraftRevision, type SetupCandidate };
