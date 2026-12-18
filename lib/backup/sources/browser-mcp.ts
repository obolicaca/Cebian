// 浏览器 MCP（`cebian-browser-mcp` IndexedDB）备份源：涵盖 WebMCP 开关/站点白名单与扩展 MCP 源。
//
// 归属 `settings` 分类（无密钥，不含运行时连接或工具缓存）。写入时优先经由后台
// `mcp_browser_config` IPC 通道落库，确保后台进程内存中的 `watchBrowserMcpConfig` 监听同步刷新；
// 单测或无后台监听器环境回退直写 IndexedDB。

import { getBrowserMcpConfig, updateBrowserMcpConfig } from '@/lib/mcp/browser-source-store';
import {
  defaultBrowserMcpConfig,
  isMcpExtensionId,
  webMcpOrigin,
  type BrowserMcpConfig,
} from '@/lib/mcp/browser-sources';
import type { RestoreStrategy } from '../types';

const MAX_BROWSER_MCP_ENTRIES = 64;

function currentExtensionId(): string | undefined {
  return globalThis.chrome?.runtime?.id;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 清洗浏览器 MCP 配置：只保留合法 32 位扩展 ID（排除当前扩展自身，上限 64）
 * 与合法 `http:` / `https:` WebMCP origin（去重，上限 64）。
 */
function normalizeBrowserMcpConfig(
  raw: BrowserMcpConfig,
  selfExtensionId?: string,
): BrowserMcpConfig {
  const extensions: Record<string, boolean> = {};
  for (const [id, enabled] of Object.entries(raw.extensions)) {
    if (Object.keys(extensions).length >= MAX_BROWSER_MCP_ENTRIES) break;
    if (!isMcpExtensionId(id) || (selfExtensionId && id === selfExtensionId) || typeof enabled !== 'boolean') {
      continue;
    }
    extensions[id] = enabled;
  }

  const origins: string[] = [];
  const seen = new Set<string>();
  for (const origin of raw.web.origins) {
    if (origins.length >= MAX_BROWSER_MCP_ENTRIES) break;
    if (typeof origin !== 'string' || webMcpOrigin(origin) !== origin || seen.has(origin)) continue;
    seen.add(origin);
    origins.push(origin);
  }

  return {
    extensions,
    web: {
      enabled: raw.web.enabled === true,
      origins,
    },
  };
}

/** 校验不可信备份 JSON 是否满足 `BrowserMcpConfig` 结构，防止畸形配置静默写库。 */
function validateBrowserMcp(value: unknown): value is BrowserMcpConfig {
  if (!isPlainRecord(value)) return false;
  const { extensions, web } = value;
  if (!isPlainRecord(extensions) || !isPlainRecord(web)) return false;
  if (typeof web.enabled !== 'boolean' || !Array.isArray(web.origins)) return false;
  if (!web.origins.every((origin) => typeof origin === 'string')) return false;
  return Object.values(extensions).every((enabled) => typeof enabled === 'boolean');
}

/**
 * 规划浏览器 MCP 恢复结果（纯函数，便于单测）：
 * - `replace`：以清洗后的备份配置整体覆盖（仍排除目标端自身扩展 ID）；
 * - `merge`：
 *   - `extensions`：按扩展 ID 补缺（本地已有 ID 保留本地开关，备份新增 ID 补入，上限 64）；
 *   - `web.origins`：本地优先，追加备份中缺失的站点 origin 并去重（上限 64）；
 *   - `web.enabled`：本地从未启用且无站点（默认空状态）时采用备份值，否则保留本地开关。
 */
function planBrowserMcpRestore(
  local: BrowserMcpConfig,
  incoming: BrowserMcpConfig,
  strategy: RestoreStrategy,
  selfExtensionId?: string,
): BrowserMcpConfig {
  const cleanLocal = normalizeBrowserMcpConfig(local ?? defaultBrowserMcpConfig, selfExtensionId);
  const cleanIncoming = normalizeBrowserMcpConfig(incoming, selfExtensionId);
  if (strategy === 'replace') return cleanIncoming;

  const extensions: Record<string, boolean> = { ...cleanLocal.extensions };
  for (const [id, enabled] of Object.entries(cleanIncoming.extensions)) {
    if (Object.keys(extensions).length >= MAX_BROWSER_MCP_ENTRIES) break;
    if (!Object.hasOwn(extensions, id)) extensions[id] = enabled;
  }

  const origins = [...cleanLocal.web.origins];
  const seen = new Set(origins);
  for (const origin of cleanIncoming.web.origins) {
    if (origins.length >= MAX_BROWSER_MCP_ENTRIES) break;
    if (seen.has(origin)) continue;
    seen.add(origin);
    origins.push(origin);
  }

  const localUnconfigured = !cleanLocal.web.enabled && cleanLocal.web.origins.length === 0;
  return {
    extensions,
    web: {
      enabled: localUnconfigured ? cleanIncoming.web.enabled : cleanLocal.web.enabled,
      origins,
    },
  };
}

/** 采集当前浏览器 MCP 配置（WebMCP 开关/站点白名单 + 扩展 MCP 源）。 */
async function collectBrowserMcp(): Promise<BrowserMcpConfig> {
  const current = await getBrowserMcpConfig();
  return normalizeBrowserMcpConfig(current, currentExtensionId());
}

/** 按策略写回浏览器 MCP 配置；在扩展运行时优先走后台桥接通道以同步内存监听器。 */
async function restoreBrowserMcp(
  incoming: BrowserMcpConfig,
  strategy: RestoreStrategy,
): Promise<BrowserMcpConfig> {
  const selfId = currentExtensionId();
  const local = await getBrowserMcpConfig();
  const next = planBrowserMcpRestore(local, incoming, strategy, selfId);

  if (typeof globalThis.chrome?.runtime?.sendMessage === 'function') {
    try {
      // 必须以 chrome.runtime 为 receiver 做方法调用，不能先解构再调（会触发 Illegal invocation）。
      const updated = (await globalThis.chrome.runtime.sendMessage({
        type: 'mcp_browser_config',
        extensions: next.extensions,
        web: next.web,
      })) as BrowserMcpConfig | null | undefined;
      if (updated && validateBrowserMcp(updated)) return updated;
    } catch {
      // 无后台监听（例如独立单测环境）时回退直写 IndexedDB。
    }
  }
  return updateBrowserMcpConfig(next);
}

export {
  collectBrowserMcp,
  normalizeBrowserMcpConfig,
  planBrowserMcpRestore,
  restoreBrowserMcp,
  validateBrowserMcp,
};
