import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { t } from '@/lib/i18n';
import { connectQwennote } from '@/lib/mcp/qwennote';
import { qwennoteEndpoint } from '@/lib/mcp/qwennote-constants';

const parameters = Type.Object({ url: Type.String() }, { additionalProperties: false });
export const requestMcpConnection: AgentTool<typeof parameters> = {
  name: 'request_mcp_connection', get label() { return t('tools.connectMcpService'); }, parameters,
  description: `Connect a user-requested MCP service to Cebian and list its discovered tools. Currently supports ${qwennoteEndpoint} with read-only OAuth. Never ask for credentials or construct a login URL.`,
  async execute(_id, { url }) {
    if (url.trim() !== qwennoteEndpoint) throw new Error(t('errors.qwennote.unsupportedUrl'));
    let result;
    try { result = await connectQwennote(); }
    catch { throw new Error(t('errors.qwennote.notAuthorized')); }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
  },
};
