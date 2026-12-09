import { useState, useEffect, useCallback } from 'react';
import { browser } from 'wxt/browser';

export type StorageItem<T> = {
  getValue(): Promise<T>;
  setValue(value: T): Promise<void>;
  watch(cb: (newValue: T, oldValue: T) => void): () => void;
};

export function useStorageItem<T>(item: StorageItem<T>, fallback: T): [T, (value: T) => Promise<void>, boolean, boolean] {
  const [value, setValueState] = useState<T>(fallback);
  const [readFailed, setReadFailed] = useState(false);
  const [loadedItem, setLoadedItem] = useState<StorageItem<T>>();

  useEffect(() => {
    if (!browser.runtime?.id) return;
    let mounted = true;
    let receivedChange = false;
    let unwatch: () => void;
    try {
      unwatch = item.watch((newVal) => {
        if (!mounted) return;
        receivedChange = true;
        setReadFailed(false);
        setValueState(newVal);
        setLoadedItem(item);
      });
    } catch (error) {
      if (!browser.runtime?.id) return;
      throw error;
    }
    item.getValue().then((val) => {
      if (!mounted || receivedChange) return; // A watch event supersedes an in-flight initial read.
      setReadFailed(false);
      setValueState(val);
      setLoadedItem(item);
    }).catch((error: unknown) => {
      if (mounted && !receivedChange && browser.runtime?.id) {
        setReadFailed(true);
        setLoadedItem(item);
        console.error('Failed to read storage item', error);
      }
    });
    return () => {
      mounted = false;
      // 扩展重载会清除旧上下文的监听器，WXT 退订时重新访问 storage 会抛错。
      if (browser.runtime?.id) unwatch();
    };
  }, [item]);

  const setValue = useCallback(
    async (newValue: T) => {
      setValueState(newValue);
      await item.setValue(newValue);
    },
    [item],
  );

  return [value, setValue, readFailed, loadedItem !== item];
}
