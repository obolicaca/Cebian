// mcp 能力：background 侧到 `lib/mcp/manager` 的桥。承接两个 wire surface ——
// 端口侧的 `mcp_read_resource`（MCP App iframe 拉 `ui://...` 资源）与 sendMessage
// 侧的 `mcp_status`（设置页一次性状态查询）。文件名取 bridge 而非 client-handlers，
// 因为它不只处理端口消息。

import { isExtensionPageSender } from '@/lib/ipc/sender';
import { connectQwennote } from '@/lib/mcp/qwennote';
import { getBrowserMcpConfig, updateBrowserMcpConfig } from '@/lib/mcp/browser-source-store';
import { isMcpExtensionId, webMcpOrigin, type BrowserMcpConfig } from '@/lib/mcp/browser-sources';
import { inspectExtensionMcp } from '@/lib/mcp/extension-source';
import { inspectWebMcp } from '@/lib/mcp/web-source';
import { getMCPManager, ThrottleError, type ServerStatus } from '@/lib/mcp/manager';
import { getMCPServer } from '@/lib/mcp/store';
import { readCatalog } from '@/lib/mcp/catalog';
import { clearVerifications, invalidateCatalogGrant, localMcpSession, saveVerification, verificationVersion, withCatalogLock, type VerificationResult } from '@/lib/mcp/catalog-storage';
import { parseQwennoteCredential, qwennoteSessionKey, readQwennoteCredential, sameQwennoteCredential, usesQwennoteSession } from '@/lib/mcp/qwennote-constants';
import { registerClientHandlers, type ClientHandlerMap } from '../ipc/client-router';
import { post } from '../ipc/port-registry';

async function verifyMcpConnection(id: string, version: string) {
  const server = await getMCPServer(id);
  if (!server?.enabled || verificationVersion(server) !== version) return null;
  const credential = usesQwennoteSession(server) ? await readQwennoteCredential() : undefined;
  let result: VerificationResult = 'ok';
  try {
    await getMCPManager().getTools(id, true, version);
  } catch (error) {
    // A remote error body may echo authorization headers. Keep only a diagnostic category.
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    result = code === 401 ? 'auth' : code === 403 ? 'permission' : code === 404 ? 'endpoint'
      : code === 429 || error instanceof ThrottleError ? 'retry'
      : typeof code === 'number' && code >= 500 && code <= 599 ? 'service' : 'connection';
  }
  return await saveVerification(id, version, result, credential) ? { ok: result === 'ok' } : null;
}

const mcpClientHandlers: ClientHandlerMap = {
  // Fetch a `ui://...` UI resource for an MCP App iframe. Reply goes
  // back to the requesting port only (not broadcast) — each iframe
  // owns its own pending read keyed by `requestId`. Errors are
  // classified into two coarse buckets so the sidepanel can render
  // an appropriate fallback without parsing strings.
  async mcp_read_resource(port, msg) {
    const { requestId, serverId, uri } = msg;
    const manager = getMCPManager();
    try {
      // Pre-check disambiguates "server gone" from "fetch failed".
      // Without it, the same `Error("MCP server disabled: ...")` from
      // MCPManager would mask both cases.
      const enabled = await manager.getEnabledServers();
      if (!enabled.some(s => s.id === serverId)) {
        post(port, {
          type: 'mcp_resource_result',
          requestId,
          error: {
            code: 'server_unavailable',
            message: `MCP server is not enabled or no longer registered`,
          },
        });
        return;
      }
      const result = await manager.readResource(serverId, uri);
      post(port, { type: 'mcp_resource_result', requestId, result });
    } catch (err: any) {
      const message = err?.message ?? String(err);
      // Re-map the narrow race where the user disables / removes the
      // server between the pre-check and `readResource`. The MCPManager
      // throws `MCP server disabled: ...` / `MCP server not registered: ...`
      // for these — string-match is brittle but matches the established
      // error-classification style.
      const isServerGone =
        message.startsWith('MCP server disabled:') ||
        message.startsWith('MCP server not registered:');
      post(port, {
        type: 'mcp_resource_result',
        requestId,
        error: {
          code: isServerGone ? 'server_unavailable' : 'fetch_failed',
          message,
        },
      });
    }
  },
};

/**
 * 注册端口侧 handler，并挂上 sendMessage 侧的 `mcp_status` 一次性问答。
 * 在 `index.ts` 启动序列里、`setupPortRegistry()` 之前同步调用。
 */
function setupMcpBridge(): void {
  registerClientHandlers(mcpClientHandlers);

  // Observe live credential changes only in the worker. Settings already watches
  // the local config generation; it does not need session credentials or a poll.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !changes[qwennoteSessionKey]) return;
    const { oldValue, newValue } = changes[qwennoteSessionKey];
    const old = parseQwennoteCredential(oldValue), next = parseQwennoteCredential(newValue);
    if (!sameQwennoteCredential(old, next)) {
      const affected = [...new Set([old?.serverId, next?.serverId].filter(id => id !== undefined))];
      void withCatalogLock(() => clearVerifications(affected)).catch(() => console.warn('[mcp] Could not invalidate session verification'));
    }
    if (!old?.catalogGrant?.startsWith('oauth:')) return;
    if (next?.catalogGrant === old.catalogGrant && next.serverId === old.serverId && next.access === old.access) return;
    void invalidateCatalogGrant(old.serverId, old.catalogGrant).catch(() => console.warn('[mcp] Could not invalidate catalog grant'));
  });

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.type === 'mcp_session_status' || msg?.type === 'mcp_session_signout') {
      if (!isExtensionPageSender(sender) || typeof msg.serverId !== 'string' || typeof msg.version !== 'string') return false;
      void localMcpSession(msg.serverId, msg.version, msg.type === 'mcp_session_signout').then(respond, () => respond(false));
      return true;
    }
    if (msg?.type === 'mcp_verify_connection') {
      if (!isExtensionPageSender(sender) || typeof msg.serverId !== 'string' || typeof msg.version !== 'string') return false;
      void verifyMcpConnection(msg.serverId, msg.version).then(respond, () => respond(null));
      return true;
    }
    if (msg?.type === 'mcp_connect_qwennote' && isExtensionPageSender(sender)) {
      void connectQwennote(msg.reauthorize === true).then(respond, () => respond({status:'authorization_failed'}));
      return true;
    }
    if (msg?.type !== 'mcp_browser_config') return false;
    if (!isExtensionPageSender(sender)) return false;
    const patch: Partial<BrowserMcpConfig> = {};
    if (msg.extensions && typeof msg.extensions === 'object') {
      patch.extensions = Object.fromEntries(Object.entries(msg.extensions).slice(0, 64).filter(
        ([id, enabled]) => isMcpExtensionId(id) && id !== chrome.runtime.id && typeof enabled === 'boolean',
      )) as Record<string, boolean>;
    }
    if (typeof msg.web?.enabled === 'boolean' && Array.isArray(msg.web.origins)) {
      patch.web = {
        enabled: msg.web.enabled,
        origins: [...new Set<string>(msg.web.origins.filter(
          (origin: unknown) => typeof origin === 'string' && webMcpOrigin(origin) === origin,
        ))].slice(0, 64),
      };
    }
    const action = Object.keys(patch).length ? updateBrowserMcpConfig(patch) : getBrowserMcpConfig();
    void action.then(respond, () => respond(null));
    return true;
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'mcp_extension_status' || msg?.type === 'mcp_web_status' || msg?.type === 'mcp_web_tabs') {
      if (!isExtensionPageSender(_sender)) return false;
      const result = msg.type === 'mcp_extension_status'
        ? typeof msg.id === 'string' && isMcpExtensionId(msg.id)
          ? inspectExtensionMcp(msg.id, msg.authorize === true)
          : Promise.resolve({ status: 'unavailable' })
        : msg.type === 'mcp_web_status'
          ? inspectWebMcp(Number.isInteger(msg.tabId) ? msg.tabId : undefined)
          : chrome.tabs.query({}).then(tabs => tabs.flatMap(tab => {
              const origin = webMcpOrigin(tab.url);
              return tab.id !== undefined && origin ? [{ id: tab.id, origin, title: tab.title || origin, active: tab.active }] : [];
            }));
      void result.then(sendResponse, () => sendResponse({ status: 'error' }));
      return true;
    }
    if (msg?.type !== 'mcp_catalog' && msg?.type !== 'mcp_status') return false;
    if (!isExtensionPageSender(_sender)) return false;
    if (msg.type === 'mcp_catalog') {
      void readCatalog().then(sendResponse, () => sendResponse(null));
      return true;
    }
    // One-shot status query for the Settings UI. Returns a map keyed by
    // server id, only for currently-enabled servers (disabled ones never
    // connect, so the UI handles them via `!server.enabled` first).
    void (async () => {
      try {
        const mgr = getMCPManager();
        const servers = await mgr.getEnabledServers();
        const out: Record<string, ServerStatus> = Object.create(null);
        for (const s of servers) {
          const st = await mgr.getStatus(s.id);
          if (!st) continue;
          out[s.id] = st;
        }
        sendResponse(out);
      } catch (err) {
        console.warn('[background] mcp_status query failed:', err);
        sendResponse({});
      }
    })();
    return true; // async response
  });
}

// ─── 公开 API ───

export { setupMcpBridge, mcpClientHandlers };
