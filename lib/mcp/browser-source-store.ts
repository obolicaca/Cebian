import Dexie, { type Table } from 'dexie';
import { defaultBrowserMcpConfig, type BrowserMcpConfig } from './browser-sources';

type ConfigPatch = Partial<BrowserMcpConfig>;
type ConfigRow = { id: string; config: BrowserMcpConfig };

const db = new Dexie('cebian-browser-mcp');
db.version(1).stores({ config: 'id' });
const configs: Table<ConfigRow, string> = db.table('config');
const key = 'browser-sources';
let version = 0;
const listeners = new Set<() => void>();

export async function getBrowserMcpConfig(): Promise<BrowserMcpConfig> {
  return (await configs.get(key))?.config ?? defaultBrowserMcpConfig;
}

export async function updateBrowserMcpConfig(patch: ConfigPatch): Promise<BrowserMcpConfig> {
  const config = await db.transaction('rw', configs, async () => {
    const current = await getBrowserMcpConfig();
    const next = { ...current, ...patch };
    await configs.put({ id: key, config: next });
    return next;
  });
  version++;
  for (const listener of listeners) listener();
  return config;
}

export function watchBrowserMcpConfig(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function browserMcpConfigVersion(): number {
  return version;
}
