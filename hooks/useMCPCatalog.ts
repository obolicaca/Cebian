import { useEffect, useReducer, useState } from 'react';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import type { MCPCatalog } from '@/lib/mcp/catalog';
import { browser } from 'wxt/browser';
import type { VerificationResult } from '@/lib/mcp/catalog-storage';

interface MCPConnectionStatus {
  state?: 'connecting' | 'connected' | 'reconnecting' | 'needs_attention' | 'disconnected' | 'incomplete';
  connected?: boolean;
  error?: Exclude<VerificationResult, 'ok'>;
  lastValidatedAt?: number;
  retryAt?: number;
}

type MCPConnectionStatuses = Record<string, MCPConnectionStatus>;
const empty: MCPCatalog = {};
const emptyStatuses: MCPConnectionStatuses = {};

function useMCPCatalog(servers: MCPServerConfig[]) {
  const [version, reload] = useReducer(n => n + 1, 0);
  const [result, setResult] = useState<{
    servers: MCPServerConfig[];
    catalog: MCPCatalog | null;
    statuses: MCPConnectionStatuses | null;
  }>();

  useEffect(() => {
    if (!servers.length) return;
    let generation = 0;
    async function read() {
      const current = ++generation;
      const [catalog, statuses] = await Promise.allSettled([
        (async (): Promise<MCPCatalog | undefined> => chrome.runtime.sendMessage({ type: 'mcp_catalog' }))(),
        (async (): Promise<MCPConnectionStatuses | undefined> => chrome.runtime.sendMessage({ type: 'mcp_status' }))(),
      ]);
      if (current !== generation) return;
      setResult({
        servers,
        catalog: catalog.status === 'fulfilled' ? catalog.value ?? null : null,
        statuses: statuses.status === 'fulfilled' ? statuses.value ?? null : null,
      });
    }

    void read();
    // 只读取后台状态和本地目录。打开设置、搜索和展开服务器不会发起 MCP 探测。
    const readIfVisible = () => { if (!document.hidden) void read(); };
    const catalogChanged = (changes: Record<string, unknown>) => {
      if (servers.some(({ id }) => Object.hasOwn(changes, `mcp.catalog:${id}`) ||
          Object.hasOwn(changes, `mcp.verification:${id}`))) readIfVisible();
    };
    const timer = window.setInterval(readIfVisible, 5_000);
    browser.storage.onChanged.addListener(catalogChanged);
    window.addEventListener('focus', readIfVisible);
    document.addEventListener('visibilitychange', readIfVisible);
    return () => {
      ++generation;
      window.clearInterval(timer);
      if (browser.runtime?.id) browser.storage.onChanged.removeListener(catalogChanged);
      window.removeEventListener('focus', readIfVisible);
      document.removeEventListener('visibilitychange', readIfVisible);
    };
  }, [servers, version]);

  const current = result?.servers === servers ? result : undefined;
  return {
    catalog: current?.catalog ?? empty,
    statuses: current?.statuses ?? emptyStatuses,
    loading: Boolean(servers.length && !current),
    failed: current?.catalog === null,
    statusFailed: current?.statuses === null,
    reload,
  };
}

export { useMCPCatalog, type MCPConnectionStatuses, type MCPConnectionStatus };
