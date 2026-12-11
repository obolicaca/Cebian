import { describe, expect, it } from 'vitest';
import { quoteToken } from '@/lib/agent/quote-tokens';
import { tabReferenceToken } from '@/lib/agent/tab-references';
import { getMcpSetupSource } from './chat-source';

const activePage = { tabId: 3, origin: 'https://docs.example', documentId: 'doc-1' };

describe('MCP setup requested in chat', () => {
  it('captures the active document at the time of the request', () => {
    expect(getMcpSetupSource('帮我把这个页面里的 MCP 配到 Cebian', [], activePage))
      .toEqual({ kind: 'page', page: activePage });
  });

  it('treats quoted text as configuration data only when the user requests setup', () => {
    const text = 'URL: https://service.example/mcp\nToken: virtual-token';
    expect(getMcpSetupSource(quoteToken('Configure this MCP'), [], activePage)).toBeUndefined();
    expect(getMcpSetupSource(`请帮我配置这个 MCP ${quoteToken(text)}`, [], activePage))
      .toEqual({ kind: 'text', text });
  });

  it('uses an explicitly pasted configuration before the active page', () => {
    const text = 'Configure this MCP\n```json\n{"url":"https://service.example/mcp"}\n```';
    expect(getMcpSetupSource(text, [], activePage)).toEqual({ kind: 'text', text });
  });

  it('routes a pasted configuration table to the private draft parser', () => {
    const text = '帮我配置这个 MCP\n\n| 字段 | 值 |\n| --- | --- |\n| URL | `https://service.example/mcp` |';
    expect(getMcpSetupSource(text, [], activePage)).toEqual({ kind: 'text', text });
  });

  it('distinguishes an explicitly supplied MCP endpoint from a configuration page', () => {
    const url = 'https://service.example/custom-endpoint';
    expect(getMcpSetupSource(`Add this MCP endpoint ${url}`, [], activePage))
      .toEqual({ kind: 'text', text: `URL: ${url}` });
    expect(getMcpSetupSource(`Add this MCP ${url}`, [], activePage))
      .toEqual({ kind: 'link', url });
    expect(getMcpSetupSource(`Add this MCP from the configuration page ${url}`, [], activePage))
      .toEqual({ kind: 'url', url });
  });

  it('never substitutes the active document for an explicitly referenced tab', () => {
    const url = 'https://docs.example/configuration';
    const reference = tabReferenceToken({ id: 'ref', tabId: 9, url, title: 'Setup' });
    expect(getMcpSetupSource(`Configure the MCP in ${reference}`, [], activePage))
      .toEqual({ kind: 'reference', tabId: 9, url });
  });

  it('keeps discussions and the existing dedicated OAuth flow in ordinary chat', () => {
    expect(getMcpSetupSource('为什么你不能配置这个 MCP？', [], activePage)).toBeUndefined();
    expect(getMcpSetupSource('帮我连接千问听记 MCP', [], activePage)).toBeUndefined();
    expect(getMcpSetupSource('Add MCP tests for this repo', [], activePage)).toBeUndefined();
    expect(getMcpSetupSource('Please do not configure this MCP', [], activePage)).toBeUndefined();
  });
});
