import React from 'react';
import ReactDOM from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import App from './App.tsx';
import '@/assets/tailwind.css';
import { LocaleRoot } from '@/components/common/LocaleRoot';
import { loadNativeFallback, initI18n, t } from '@/lib/i18n';
import { browser } from 'wxt/browser';

// Register all interactive tool UI components (side-effect)
import '@/components/chat/ui-registrations';

const requestedSession = new URLSearchParams(location.search).get('session');
const initialChatPath = requestedSession && /^[a-zA-Z0-9_-]{1,128}$/.test(requestedSession)
  ? `/chat/${requestedSession}`
  : '/chat/new';

async function getStandaloneTab() {
  const tab = await browser.tabs.getCurrent();
  if (tab?.id === undefined) return;

  // Vivaldi 会为原生侧栏返回一个 tab 对象，但它不在浏览器窗口的标签页列表中。
  // 只有真正的聊天标签页按 tabId 接收划词引用，原生侧栏按 windowId 接收。
  const tabs = await browser.tabs.query({ windowId: tab.windowId }).catch(() => undefined);
  return !tabs || tabs.some((candidate) => candidate.id === tab.id) ? tab : undefined;
}

// 先装好界面语言字典再渲染，免得首帧按浏览器语言画完再跳变（initI18n 永不 reject）。
// LocaleRoot 在 MemoryRouter 内层：切换语言 remount App 时路由位置保留（仍停在设置页）。
async function initPanelLanguage() {
  await initI18n();
  if (!t('chat.message.usageDetails') || !t('chat.message.usageDuration')) {
    await loadNativeFallback();
  }
}

void Promise.all([initPanelLanguage(), getStandaloneTab().catch(() => undefined)]).then(([, standaloneTab]) => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <MemoryRouter initialEntries={[initialChatPath]}>
        <LocaleRoot>
          <App standaloneTab={standaloneTab} />
        </LocaleRoot>
      </MemoryRouter>
    </React.StrictMode>,
  );
});
