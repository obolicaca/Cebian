const openedAtKey = (id: number) => `cebian.tabOpenedAt.${id}`;

/** Session storage preserves opening times when the extension worker goes idle. */
export function trackTabOpeningOrder(): void {
  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.id === undefined || tab.incognito) return;
    void chrome.storage.session.set({ [openedAtKey(tab.id)]: Date.now() }).catch(() => {});
  });
  chrome.tabs.onRemoved.addListener((id) => {
    void chrome.storage.session.remove(openedAtKey(id)).catch(() => {});
  });
}

export async function listTabsNewestFirst(): Promise<chrome.tabs.Tab[]> {
  const tabs = (await chrome.tabs.query({ windowType: 'normal' })).filter((tab) => !tab.incognito);
  const keys = tabs.flatMap((tab) => tab.id === undefined ? [] : [openedAtKey(tab.id)]);
  const stored = await chrome.storage.session.get(keys).catch(() => ({} as Record<string, unknown>));
  const openedAt = (tab: chrome.tabs.Tab) => {
    const value: unknown = tab.id === undefined ? undefined : stored[openedAtKey(tab.id)];
    return typeof value === 'number' ? value : 0;
  };
  // Older tabs have no recorded time. Tab IDs give a stable fallback in this browser session.
  return tabs.sort((a, b) => openedAt(b) - openedAt(a) || (b.id ?? -1) - (a.id ?? -1));
}
