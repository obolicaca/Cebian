import type {
  McpDraft, McpDraftRevision, McpDraftSaveResult, McpDraftSelection, McpDraftSource, McpSetupErrorCode,
} from '@/lib/mcp/setup';

type SetupReply<T> = { ok: true; value: T } | { ok: false; error: McpSetupErrorCode };

function previewSetup(source: McpDraftSource): Promise<SetupReply<McpDraft> | undefined> {
  return chrome.runtime.sendMessage({ type: 'mcp_setup_preview', source });
}

function saveSetup(draftId: string, selections: McpDraftSelection[]): Promise<SetupReply<McpDraftSaveResult> | undefined> {
  return chrome.runtime.sendMessage({ type: 'mcp_setup_save', draftId, selections });
}

function reviseSetup(draftId: string, key: string, patch: McpDraftRevision): Promise<SetupReply<McpDraft> | undefined> {
  return chrome.runtime.sendMessage({ type: 'mcp_setup_revise', draftId, key, patch });
}

async function cancelSetup(draftId: string) {
  try {
    await chrome.runtime.sendMessage({ type: 'mcp_setup_cancel', draftId });
  } catch {
    // 后台不可用时草稿会按有效期清理。
  }
}

export { previewSetup, reviseSetup, saveSetup, cancelSetup };
