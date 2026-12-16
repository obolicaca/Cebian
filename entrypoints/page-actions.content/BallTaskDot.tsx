import { useEffect, useState } from 'react';
import type { TaskStatus } from '@/lib/agent/task-activity';
import { taskStatusLabel } from '@/components/common/TaskStatusDot';
import { BALL_TASK_PORT } from '@/lib/page-actions/types';

function BallTaskDot() {
  const [status, setStatus] = useState<TaskStatus>();
  useEffect(() => {
    let current: chrome.runtime.Port | undefined;
    let hidden = false;
    const announce = async () => {
      try {
        await chrome.runtime.sendMessage(BALL_TASK_PORT);
      } catch {
        // 扩展重载时旧文档可能已经失效。
      }
    };
    const clear = () => {
      const previous = current;
      current = undefined;
      try {
        previous?.disconnect();
      } catch {
        // 扩展上下文失效时端口可能已销毁。
      }
      setStatus(undefined);
    };
    const connect = (port: chrome.runtime.Port) => {
      if (port.name !== BALL_TASK_PORT) return;
      if (hidden) return port.disconnect();
      clear();
      current = port;
      port.onMessage.addListener(message => {
        if (current !== port) return;
        if (message === 'running' || message === 'approval' || message === 'answer') setStatus(message);
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (current !== port) return;
        current = undefined;
        setStatus(undefined);
      });
      try {
        port.postMessage('ready');
      } catch {
        // 短任务可能在页面收到连接前已经结束。
        clear();
      }
    };
    const hide = () => {
      hidden = true;
      clear();
    };
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      hidden = false;
      void announce();
    };
    if (!chrome.runtime?.id) return;
    chrome.runtime.onConnect.addListener(connect);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    void announce();
    return () => {
      hide();
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      if (chrome.runtime?.id) chrome.runtime.onConnect.removeListener(connect);
    };
  }, []);

  return (
    <span id="cb-task-status" role="status" data-status={status}>
      <span>{status && taskStatusLabel(status)}</span>
    </span>
  );
}

export { BallTaskDot };
