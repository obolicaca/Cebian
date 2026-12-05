import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';

export function useEmbeddedBrowserPanel(enabled = true) {
  const [embedded, setEmbedded] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const refresh = async () => {
      const current = await browser.tabs.getCurrent().catch(() => undefined);
      if (current?.id === undefined) {
        if (!disposed) setEmbedded(false);
        return;
      }
      // Vivaldi web panels have a tab ID outside their window's tab list.
      const tabs = await browser.tabs.query({ windowId: current.windowId }).catch(() => undefined);
      if (!disposed) setEmbedded(!tabs?.some((tab) => tab.id === current.id));
    };
    void refresh();
    return () => { disposed = true; };
  }, [enabled]);
  return embedded;
}
