import { isExtensionPageSender } from '@/lib/ipc/sender';
import {
  cancelMcpDraft,
  createMcpDraft,
  mcpDraftExpiryAlarm,
  McpSetupError,
  reviseMcpDraft,
  saveMcpDraft,
  sweepMcpDrafts,
  type McpDraftSelection,
  type McpDraftRevision,
  type McpDraftSource,
} from '@/lib/mcp/setup';

type SetupMessage = { type: 'mcp_setup_preview'; source: McpDraftSource }
  | { type: 'mcp_setup_revise'; draftId: string; key: string; patch: McpDraftRevision }
  | { type: 'mcp_setup_save'; draftId: string; selections?: McpDraftSelection[] }
  | { type: 'mcp_setup_cancel'; draftId: string };

async function runSetup(message: SetupMessage) {
  switch (message.type) {
    case 'mcp_setup_preview': return createMcpDraft(message.source);
    case 'mcp_setup_revise': return reviseMcpDraft(message.draftId, message.key, message.patch);
    case 'mcp_setup_save': return saveMcpDraft(message.draftId, message.selections);
    case 'mcp_setup_cancel': return cancelMcpDraft(message.draftId);
  }
}

function setupMcpConfiguration(): void {
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.type !== 'mcp_setup_preview' && msg?.type !== 'mcp_setup_revise' && msg?.type !== 'mcp_setup_save' && msg?.type !== 'mcp_setup_cancel') return false;
    if (!isExtensionPageSender(sender)) return false;
    void runSetup(msg).then(
      value => respond({ ok: true, value }),
      error => respond({ ok: false, error: error instanceof McpSetupError ? error.code : 'storage_error' }),
    );
    return true;
  });

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === mcpDraftExpiryAlarm) void sweepMcpDrafts().catch(() => {});
  });
  void sweepMcpDrafts().catch(() => {});
}

export { setupMcpConfiguration };
