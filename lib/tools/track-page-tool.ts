import { taskActivity } from '@/lib/agent/task-activity';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { safePageUrl, type ConversationPage } from '@/lib/agent/conversation-pages';
import { recordConversationPage } from '@/lib/persistence/db';
import { waitForNavigation } from '@/lib/browser/tab-actions';
import { TOOL_CHROME_API, TOOL_EXECUTE_JS, TOOL_INTERACT, TOOL_TAB } from './names';
import { bindPageTarget, pageTarget, tracked } from './page-target';

/** Observe only the tab identified by this session's actual tool invocation. */
export function trackPageTool(sessionId: string, tool: AgentTool<any>, targetTabId?: number, documentId?: string): AgentTool<any> {
  if (targetTabId === undefined && !tracked.has(tool.name)) return tool;
  const wrapped: AgentTool<any> = { ...tool, async execute(callId, params, ...rest) {
    const run = taskActivity.current(sessionId);
    const started = performance.timeOrigin + performance.now();
    const opening = tool.name === TOOL_TAB && params.action === 'open';
    const chromeTabs = tool.name === TOOL_CHROME_API && params.namespace === 'tabs';
    const operation = tool.name === TOOL_TAB ? `tab.${params.action}` : chromeTabs ? `tabs.${params.method}` : tool.name;
    const snapshot = async (id: number | undefined, fallback?: string): Promise<ConversationPage | undefined> => {
      if (id === undefined) return;
      const tab = await chrome.tabs.get(id).catch(() => undefined);
      const url = tab?.pendingUrl || tab?.url || fallback;
      if (safePageUrl(url)) return { tabId: id, url, title: tab?.title || new URL(url).hostname,
        ...(safePageUrl(tab?.favIconUrl) && { icon: tab.favIconUrl }),
        operation, started, callId, status: 'active' };
    };
    const record = (page: ConversationPage) => recordConversationPage(sessionId, page)
      .catch(() => console.warn('[conversation-pages] Could not save page activity'));
    const target = targetTabId ?? pageTarget(tool.name, params);
    const page = opening ? undefined : await snapshot(target);
    let finish = page && run?.open(page.tabId);
    if (page) await record(page);
    try {
      const result = await tool.execute(callId, params, ...rest);
      if (page) await record({ ...page, status: 'done' });
      const openedId = result.details?.openedTabId;
      if (typeof openedId === 'number') {
        finish?.();
        finish = run?.open(openedId);
        const initial = await snapshot(openedId, opening ? params.url : undefined);
        if (initial) await record(initial);
        // Observe the first completed navigation, including server redirects. Bound the wait on slow sites.
        await waitForNavigation(openedId, 2500).catch(() => undefined);
        const destination = await snapshot(openedId, opening ? params.url : undefined);
        if (initial && destination?.url !== initial.url) await record({ ...initial, status: 'done' });
        if (destination) await record({ ...destination, status: 'done' });
      } else if (page && (tool.name === TOOL_INTERACT || tool.name === TOOL_EXECUTE_JS || chromeTabs)) {
        const destination = await snapshot(target);
        if (destination && destination.url !== page.url) await record({ ...destination, status: 'done' });
      }
      return result;
    } catch (error) {
      finish?.(false);
      finish = undefined;
      if (page) await record({ ...page, status: 'failed' });
      throw error;
    } finally {
      finish?.();
    }
  } };
  if (targetTabId !== undefined) bindPageTarget(wrapped, targetTabId, documentId);
  return wrapped;
}
