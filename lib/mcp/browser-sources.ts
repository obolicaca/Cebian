import type { MCPTool } from './client';

export type PageTarget = { tabId: number; windowId?: number; origin: string; documentId: string };
export type WebMcpSettings = { enabled: boolean; origins: string[] };
export type BrowserMcpConfig = { extensions: Record<string, boolean>; web: WebMcpSettings };
export const defaultBrowserMcpConfig: BrowserMcpConfig = { extensions: {}, web: { enabled: false, origins: [] } };

export function isMcpExtensionId(id: string): boolean {
  return /^[a-p]{32}$/.test(id);
}

export function webMcpOrigin(url: string | undefined): string | undefined {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin;
  } catch {
    // 忽略无效 URL。
  }
}

export type ExtensionMcpState = {
  name?: string;
  status: 'connected' | 'approval' | 'unavailable' | 'error' | 'disabled';
  tools?: MCPTool[];
  error?: string;
};

export type WebMcpState = {
  origin?: string;
  status: 'noPage' | 'disabled' | 'approval' | 'unsupported' | 'available' | 'error';
  tools?: MCPTool[];
  error?: string;
};
