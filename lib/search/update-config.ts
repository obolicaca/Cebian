import { resolveSearchEnginesConfig, searchEnginesConfig } from '@/lib/persistence/storage';
import type { SearchEnginesConfig } from './types';

let pending = Promise.resolve();

/** 列表和编辑页跨窗口串行读改写，失败时不回写旧快照。 */
export async function updateSearchEngines(edit: (current: SearchEnginesConfig) => SearchEnginesConfig): Promise<boolean> {
  const save = async () => {
    const current = resolveSearchEnginesConfig(await searchEnginesConfig.getValue());
    const next = edit(current);
    if (next === current) return false;
    await searchEnginesConfig.setValue(next);
    return true;
  };
  if (globalThis.navigator?.locks) return navigator.locks.request('cebian:search-engines', save);
  // 不支持 Web Locks 时至少串行处理本页内的连续操作。
  const result = pending.then(save);
  pending = result.then(() => {}, () => {});
  return result;
}
