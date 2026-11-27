import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';

export function useEmbeddedBrowserPanel() {
  const [embedded, setEmbedded] = useState(false);
  useEffect(() => {
    let disposed = false;
    const refresh = async () => {
      const current = await browser.tabs.getCurrent();
      if (current?.id === undefined) return;
      // Vivaldi web panels have a tab ID that differs from the active page.
      const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
      if (!disposed) setEmbedded(active?.id !== current.id);
    };
    const detect = () => { void refresh().catch(() => {}); };
    detect();
    document.addEventListener('visibilitychange', detect);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', detect);
    };
  }, []);
  return embedded;
}
