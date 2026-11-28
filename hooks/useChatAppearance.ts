import { useEffect, useState } from 'react';
import type { ChatAppearance } from '@/lib/persistence/storage';
import { watchChatAppearance } from '@/lib/ui/chat-appearance';

/**
 * 订阅对话区外观（已规范化）。首次读出前返回 null，调用方据此推迟渲染，避免先按默认字号
 * 画一帧再跳变。
 *
 * 先挂 watch 再读初值：若初读返回前已有更新推送进来，丢弃迟到的初读，免得旧值覆盖新值。
 * 读失败时按默认外观放行，不让对话区永远空白。
 */
export function useChatAppearance(): ChatAppearance | null {
  const [value, setValue] = useState<ChatAppearance | null>(null);

  useEffect(() => watchChatAppearance(setValue), []);

  return value;
}
