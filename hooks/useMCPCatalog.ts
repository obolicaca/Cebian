import { useEffect, useReducer, useState } from 'react';
import type { MCPServerConfig } from '@/lib/persistence/storage';

/** Local, credential-free view returned by the background's mcp_catalog query. */
interface MCPCatalogEntry {
  fetchedAt: number;
  stale: boolean;
  tools: { name: string; description: string; modelVisible: boolean }[];
}

type MCPCatalog = Record<string, MCPCatalogEntry | undefined>;
const empty: MCPCatalog = {};

function useMCPCatalog(servers: MCPServerConfig[]) {
  const [version, reload] = useReducer(n => n + 1, 0);
  const [result, setResult] = useState<{ servers: MCPServerConfig[]; version: number; catalog: MCPCatalog | null }>();

  useEffect(() => {
    if (!servers.length) return;
    let generation = 0;
    async function read() {
      const current = ++generation;
      try {
        const catalog = await chrome.runtime.sendMessage({ type: 'mcp_catalog' }) as MCPCatalog | undefined;
        if (current === generation) setResult({ servers, version, catalog: catalog ?? null });
      } catch {
        if (current === generation) setResult({ servers, version, catalog: null });
      }
    }
    void read();
    // A local read updates verification age and discoveries made in other tabs.
    const readIfVisible = () => { if (!document.hidden) void read(); };
    const timer = window.setInterval(readIfVisible, 60_000);
    window.addEventListener('focus', readIfVisible);
    return () => {
      ++generation;
      window.clearInterval(timer);
      window.removeEventListener('focus', readIfVisible);
    };
  }, [servers, version]);

  // Never show the previous configuration's tools under a newly edited source.
  const current = result?.servers === servers && result.version === version ? result : undefined;
  return { catalog: current?.catalog ?? empty, loading: !current, failed: current?.catalog === null, reload };
}

export { useMCPCatalog, type MCPCatalog, type MCPCatalogEntry };
