import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { canUseQwennoteCredential, readQwennoteCredential, sameQwennoteCredential, usesQwennoteSession } from './qwennote-constants';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  jsonSchemaValidator,
  JsonSchemaType,
  JsonSchemaValidator,
  JsonSchemaValidatorResult,
} from '@modelcontextprotocol/sdk/validation/types.js';
import { Value } from 'typebox/value';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { getDisplayName } from '@modelcontextprotocol/sdk/shared/metadataUtils.js';

/**
 * Subset of `_meta.ui` we read on `Tool`s (per MCP Apps SEP-1865).
 *
 * Servers attach this to advertise a UI resource that the host should render
 * alongside the tool result. Only the keys Cebian actively consumes are
 * typed; `_meta` itself is open (the spec reserves the namespace, not the
 * concrete schema).
 */
export interface MCPToolUIMeta {
  resourceUri?: string;
  visibility?: Array<'model' | 'app'>;
}

/** Tool descriptor as returned by an MCP server's `tools/list`. */
export interface MCPTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[] };
  /** Server-attached metadata. We currently only consume `_meta.ui`. */
  _meta?: { ui?: MCPToolUIMeta; [k: string]: unknown };
}

/** Result of `tools/call`. */
export interface MCPToolResult {
  content: Array<{ type: string; [k: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
  /**
   * Server-attached metadata. Forwarded verbatim — for MCP Apps the
   * sidepanel needs to push this to the iframe via
   * `ui/notifications/tool-result` (SEP-1865, "Data Passing").
   */
  _meta?: Record<string, unknown>;
}

/**
 * One content entry of a `resources/read` response.
 *
 * Per MCP base spec the array can hold either `TextResourceContents` or
 * `BlobResourceContents`; for MCP Apps `_meta.ui` carries the sandbox /
 * CSP / permissions config the host must enforce when rendering the HTML.
 */
export interface MCPResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
}

const CLIENT_NAME = 'cebian';
const CLIENT_VERSION = '0.0.0';

/**
 * MCP Apps extension identifier. Advertised in `initialize.capabilities` so
 * servers know they can return `_meta.ui.resourceUri` on tools.
 *
 * See https://github.com/modelcontextprotocol/ext-apps spec 2026-01-26.
 */
const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';
const MCP_APPS_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * TypeBox-backed JSON Schema validator for the MCP Client.
 *
 * ## Why
 *
 * The SDK's default `AjvJsonSchemaValidator` compiles JSON Schemas via Ajv,
 * which uses `new Function(...)`. That is blocked by the MV3 service worker
 * CSP (no `unsafe-eval`). We use `typebox/value`'s pure-JS `Value.Check`,
 * which evaluates plain JSON Schemas directly without code generation and
 * therefore runs in eval-restricted runtimes.
 *
 * ## What it validates
 *
 * The SDK uses this validator to verify a tool result's `structuredContent`
 * field against the tool's declared `outputSchema` (see
 * `Client.getToolOutputValidator` / `Client.callTool`). Tool *input*
 * validation is unaffected — that is handled by the agent runtime against the
 * AgentTool wrappers in `lib/tools/mcp-tool.ts`.
 *
 * ## Lenient mode
 *
 * MCP server output schemas are authored by third parties and frequently use
 * features or quirks that don't translate one-to-one between AJV and
 * `typebox/value`. To avoid spurious failures that would break otherwise
 * working tools:
 *   - Schemas TypeBox can't process at all are passed through as `valid`.
 *   - `additionalProperties` defaults to permissive (matching AJV's default
 *     when unspecified), so extra fields don't fail validation.
 */
export const typeboxSchemaValidator: jsonSchemaValidator = {
  getValidator: <T>(schema: JsonSchemaType): JsonSchemaValidator<T> => {
    return (input: unknown): JsonSchemaValidatorResult<T> => {
      try {
        if (Value.Check(schema, input)) {
          return { valid: true, data: input as T, errorMessage: undefined };
        }
        const firstError = Value.Errors(schema, input)[0];
        const path = firstError?.instancePath || '/';
        const message = firstError?.message ?? 'schema validation failed';
        return {
          valid: false,
          data: undefined,
          errorMessage: `${path}: ${message}`,
        };
      } catch (err) {
        // Schema couldn't be processed by typebox — be lenient and accept,
        // but log so the silent acceptance is observable when diagnosing a
        // third-party MCP tool whose outputSchema TypeBox can't evaluate.
        console.warn('[mcp] outputSchema unprocessable, accepting structuredContent unchecked', err);
        return { valid: true, data: input as T, errorMessage: undefined };
      }
    };
  },
};

const CONNECTION_TIMEOUT_MS = 20_000;
const TERMINATION_TIMEOUT_MS = 2_000;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

class ConnectionError extends Error {
  constructor(readonly code: number, message: string, readonly retryAt?: number) {
    super(message);
  }
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return;
  const date = /^\d+$/.test(value.trim()) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  if (Number.isFinite(date) && date > Date.now()) return date;
}

function blockedRedirect(): Error {
  return new ConnectionError(400, 'MCP redirect blocked. Confirm and configure the final endpoint.');
}

type AuthorizeTermination = () => Promise<boolean>;

interface ConnectionOptions {
  beforeRequest?: () => Promise<void>;
  onDisconnect?: (error: unknown) => void;
}

/**
 * Thin wrapper around `@modelcontextprotocol/sdk` Client + transport.
 *
 * Single responsibility: speak MCP. Does NOT implement caching, throttling,
 * lifecycle management, or storage — those belong to the MCP manager (Task 4).
 *
 * Construct, `connect()`, use `listTools()` / `callTool()`, then `close()`.
 */
export class MCPClient {
  private client?: Client;
  private transport?: Transport;
  private lifetime?: AbortController;
  private terminateRemote?: (authorize: AuthorizeTermination) => Promise<void>;
  private connected = false;

  constructor(private readonly config: MCPServerConfig, private readonly options: ConnectionOptions = {}) {}

  isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const lifetime = new AbortController();
    this.lifetime = lifetime;
    let startupError: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(lifetime.signal.reason);
      lifetime.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => lifetime.abort(new ConnectionError(408, 'MCP connection timed out')), CONNECTION_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.initialize(lifetime, error => { startupError ??= error; }), interrupted]);
      lifetime.signal.throwIfAborted();
      if (startupError) throw startupError;
      this.connected = true;
    } catch (error) {
      if (this.lifetime === lifetime) await this.close();
      if (error instanceof Error && error.message.startsWith("Server's protocol version is not supported")) {
        throw new ConnectionError(422, 'The MCP protocol version is unsupported');
      }
      throw startupError ?? error;
    } finally {
      clearTimeout(timer);
      lifetime.signal.removeEventListener('abort', abort!);
    }
  }

  private async initialize(lifetime: AbortController, rememberFailure: (error: unknown) => void): Promise<void> {
    const endpoint = this.config.transport.url;
    const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !['streamable-http', 'sse'].includes(this.config.transport.type)) {
      throw new ConnectionError(400, 'Invalid MCP endpoint');
    }
    url.hash = '';
    const session = usesQwennoteSession(this.config);
    const credential = session ? await readQwennoteCredential() : undefined;
    lifetime.signal.throwIfAborted();
    let headers: Headers;
    try { headers = this.buildHeaders(); } catch {
      throw new ConnectionError(400, 'Invalid MCP request header');
    }
    const credentialForServer = credential?.serverId === this.config.id;
    if (session) {
      if (canUseQwennoteCredential(this.config, credential)) {
        headers.set('Authorization', `Bearer ${credential.access}`);
      } else if (this.config.catalogVersion?.startsWith('oauth:') || credentialForServer) {
        throw new ConnectionError(401, 'The MCP authorization changed or is unavailable');
      }
    }
    const report = (error: unknown) => {
      if (lifetime.signal.aborted) return;
      if (this.connected) this.options.onDisconnect?.(error);
      else rememberFailure(error);
    };
    const assertAuthorization = async () => {
      if (session) {
        const current = await readQwennoteCredential();
        const binding = (value: typeof current) => value?.serverId === this.config.id ? value : undefined;
        if (!sameQwennoteCredential(binding(current), binding(credential)) ||
          (credentialForServer && !canUseQwennoteCredential(this.config, current))) {
          throw new ConnectionError(401, 'The MCP authorization changed or is unavailable');
        }
      }
    };
    let confirmedSessionId: string | null | undefined;
    const wireFetch: typeof fetch = async (input, init) => {
      const method = init?.method ?? 'GET';
      const optionalStream = this.config.transport.type === 'streamable-http' && method === 'GET';
      const signal = init?.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal;
      try {
        let target = new URL(String(input));
        for (let redirects = 0; ; redirects++) {
          // SSE 的 POST 端点及每一跳都在真正发请求前校验，重定向由本层处理。
          if (target.origin !== url.origin || target.username || target.password) throw blockedRedirect();
          await this.options.beforeRequest?.();
          await assertAuthorization();
          signal.throwIfAborted();
          const timeout = new AbortController();
          const timer = setTimeout(() => timeout.abort(new ConnectionError(408, 'MCP request timed out')), CONNECTION_TIMEOUT_MS);
          let response: Response;
          try {
            response = await fetch(target, { ...init, signal: AbortSignal.any([signal, timeout.signal]), redirect: 'manual' });
            signal.throwIfAborted();
          } finally {
            clearTimeout(timer);
          }
          if (response.type === 'opaqueredirect' || REDIRECT_CODES.has(response.status)) {
            const location = response.headers.get('location');
            await response.body?.cancel();
            if (!location || !URL.canParse(location, target) || redirects >= MAX_REDIRECTS ||
              (method !== 'GET' && response.status !== 307 && response.status !== 308)) throw blockedRedirect();
            target = new URL(location, target);
            continue;
          }
          if (confirmedSessionId === undefined && response.ok && method === 'POST' && response.headers.has('mcp-session-id')) {
            // 只有首次签发能绑定会话与端点，后续响应回显的 ID 不能更改绑定。
            confirmedSessionId = target.href === url.href && !response.redirected &&
              (!response.url || response.url === url.href) ? response.headers.get('mcp-session-id') : null;
          }
          if (response.ok || (optionalStream && response.status === 405)) return response;
          await response.body?.cancel();
          const sessionId = this.transport instanceof StreamableHTTPClientTransport ? this.transport.sessionId : undefined;
          if (optionalStream && response.status === 404 && !sessionId) return new Response(null, { status: 405 });
          const expired = response.status === 404 && this.connected && sessionId;
          throw new ConnectionError(expired ? 408 : response.status, `MCP request failed (HTTP ${response.status})`, retryAfter(response.headers.get('retry-after')));
        }
      } catch (error) {
        if (method === 'GET') report(error);
        throw error;
      }
    };
    // 交由 wireFetch 检查每个跳转，SDK 不再调用自己的重定向处理。
    const options = { requestInit: { headers }, fetch: wireFetch, redirectPolicy: 'follow' as const };
    const transport = this.config.transport.type === 'sse'
      ? new SSEClientTransport(url, options)
      : new StreamableHTTPClientTransport(url, {
        ...options,
        // 由后台安排重连，禁止 SDK 在旧会话上恢复未完成的请求。
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
      });
    this.transport = transport;
    if (transport instanceof StreamableHTTPClientTransport) {
      this.terminateRemote = async authorize => {
        if (!confirmedSessionId || transport.sessionId !== confirmedSessionId ||
          !transport.protocolVersion || headers.has('mcp-session-id')) return;
        const cleanupHeaders = new Headers(headers);
        cleanupHeaders.set('mcp-session-id', confirmedSessionId);
        if (!cleanupHeaders.has('mcp-protocol-version')) cleanupHeaders.set('mcp-protocol-version', transport.protocolVersion);
        await terminateSession(url, cleanupHeaders, async () => {
          if (!await authorize()) return false;
          await assertAuthorization();
          return true;
        });
      };
    }
    const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION }, {
      capabilities: { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] } } },
      jsonSchemaValidator: typeboxSchemaValidator,
    });
    this.client = client;
    transport.onerror = error => {
      // 端点被拒绝、SSE 断流和 SDK 报告的流恢复失败属于传输故障。
      // JSON-RPC 诊断（例如迟到的响应）由 SDK 处理，不应关闭整个连接。
      if (error.message.startsWith('Endpoint origin does not match')) report(blockedRedirect());
      else if (error instanceof SseError || error.message.startsWith('SSE stream disconnected:') ||
        error.message.startsWith('Maximum reconnection attempts')) report(error);
    };
    client.onclose = () => {
      if (this.connected) report(new Error('MCP transport closed'));
    };
    await client.connect(transport);
  }

  async listTools(): Promise<MCPTool[]> {
    this.assertConnected();
    if (!this.client!.getServerCapabilities()?.tools) return [];
    const tools: MCPTool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.client!.listTools(cursor ? { cursor } : undefined, { timeout: CONNECTION_TIMEOUT_MS });
      for (const t of page.tools) {
        // `_meta` is a standard MCP field on Tool; the SDK preserves it
        // through `tools/list`. Cast keeps us source-compatible with older
        // SDK type defs that don't surface `_meta` explicitly.
        const raw = t as typeof t & { _meta?: Record<string, unknown> };
        const title = getDisplayName(t);
        tools.push({
          name: t.name,
          ...(title !== t.name ? { title } : {}),
          description: t.description,
          inputSchema: t.inputSchema as MCPTool['inputSchema'],
          _meta: raw._meta as MCPTool['_meta'],
        });
      }
      cursor = page.nextCursor;
      if (cursor) {
        if (seen.has(cursor) || seen.size >= 256) throw new ConnectionError(422, 'Invalid MCP tool pagination');
        seen.add(cursor);
      }
    } while (cursor);
    return tools;
  }

  /**
   * Read an MCP resource (typically a `ui://` UI resource for MCP Apps).
   *
   * Returns the first matching content entry. The spec allows `contents` to
   * hold multiple entries (e.g., directory reads), but for the `ui://` use
   * case servers return exactly one. If the response is empty, throws — the
   * caller treats that as a fetch failure.
   */
  async readResource(uri: string): Promise<MCPResourceContents> {
    this.assertConnected();
    const result = await this.client!.readResource({ uri });
    const contents = result.contents as MCPResourceContents[] | undefined;
    if (!contents || contents.length === 0) {
      throw new Error(`MCP resource "${uri}" returned no contents`);
    }
    // Prefer an entry whose URI matches exactly; fall back to the first.
    return contents.find((c) => c.uri === uri) ?? contents[0]!;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<MCPToolResult> {
    this.assertConnected();
    const result = await this.client!.callTool({ name, arguments: args });
    // `_meta` on the result envelope is a standard MCP field; cast keeps
    // us source-compatible with SDK type defs that don't surface it.
    const raw = result as typeof result & { _meta?: Record<string, unknown> };
    return {
      content: (result.content as MCPToolResult['content']) ?? [],
      structuredContent: result.structuredContent,
      isError: result.isError as boolean | undefined,
      _meta: raw._meta,
    };
  }

  async close(authorizeTermination?: AuthorizeTermination): Promise<void> {
    const transport = this.transport;
    const terminateRemote = this.terminateRemote;
    this.terminateRemote = undefined;
    this.connected = false;
    this.lifetime?.abort();
    this.lifetime = undefined;
    this.client = undefined;
    this.transport = undefined;
    await transport?.close();
    if (authorizeTermination) await terminateRemote?.(authorizeTermination);
  }

  private assertConnected(): void {
    if (!this.connected || !this.client) {
      throw new Error(`MCP client for "${this.config.name}" is not connected`);
    }
  }

  private buildHeaders(): Headers {
    // Use Headers to handle case-insensitive collision (e.g. user supplied
    // 'authorization' lowercase + bearer auth wants 'Authorization').
    const h = new Headers(this.config.transport.headers ?? {});
    if (this.config.auth.type === 'bearer') {
      h.set('Authorization', `Bearer ${this.config.auth.token}`);
    }
    return h;
  }
}

async function terminateSession(url: URL, headers: Headers, authorize: AuthorizeTermination): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(); }, TERMINATION_TIMEOUT_MS);
  });
  const send = async () => {
    // 本地传输已关闭。单独发送 DELETE，仍需确认 OAuth 绑定，且禁止所有跳转。
    if (!await authorize()) return;
    controller.signal.throwIfAborted();
    const response = await fetch(url, { method: 'DELETE', headers, signal: controller.signal, redirect: 'error' });
    await response.body?.cancel();
  };
  try {
    await Promise.race([send(), deadline]);
  } catch {
    // 关闭会话是尽力而为。失效授权、跳转、HTTP 或网络失败都不重试。
  } finally {
    clearTimeout(timer);
  }
}
