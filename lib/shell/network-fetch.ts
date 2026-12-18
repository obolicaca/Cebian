// 虚拟 Shell 联网命令（`curl` / `wget`）使用的 fetch 适配层（仅在用户审批或完全访问后启用）。
//
// `just-bash` 自带的安全 fetch 依赖 Node 侧的 DNS 解析，在扩展 background / Service Worker 中不可用；
// 这里直接复用浏览器原生 `fetch`：不携带浏览器 Cookie（`credentials: 'omit'`），限制响应体大小与超时。

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

type ShellFetchOptions = {
  method?: string;
  headers?: Headers | Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  followRedirects?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

type ShellFetchResult = {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Uint8Array;
  url: string;
};

async function readBounded(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeds ${MAX_RESPONSE_BYTES} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** 供 `just-bash` 的 `fetch` 选项使用：仅允许 HTTP(S)，调用时读取全局 `fetch`。 */
async function shellNetworkFetch(url: string, options: ShellFetchOptions = {}): Promise<ShellFetchResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only HTTP(S) URLs are supported: ${url}`);
  }
  const controller = new AbortController();
  if (options.signal?.aborted) controller.abort(options.signal.reason);
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error('Request timed out.')),
    Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  );
  try {
    const response = await globalThis.fetch(parsed.href, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      redirect: options.followRedirects === false ? 'manual' : 'follow',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (response.type === 'opaqueredirect') {
      throw new Error(`Request was redirected and redirects are disabled: ${parsed.href}`);
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return {
      status: response.status,
      statusText: response.statusText,
      headers,
      body: await readBounded(response, controller.signal),
      url: response.url || parsed.href,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export { shellNetworkFetch };
