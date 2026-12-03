type ApprovalPolicy = 'ask' | 'assist' | 'full';

function normalizeApprovalPolicy(value: unknown): ApprovalPolicy {
  return value === 'assist' || value === 'full' ? value : 'ask';
}

type ApprovalAction =
  | { kind: 'blocked'; reason: string }
  | {
      kind: 'ordinary' | 'offlineScript' | 'workspaceEdit' | 'publicRequest' | 'browserNetwork' | 'manual';
      title: string;
      permissions: string[];
      /** 稳定的执行身份，包含展示文案无法完整表达的目标或版本。 */
      grantScope?: readonly unknown[];
      /** 可复用的权限范围，由工具按实际操作和目标定义。 */
      conversationScope?: readonly string[];
      conversationFamily?: 'page-interaction';
    };

function requiresApproval(action: Exclude<ApprovalAction, { kind: 'blocked' }>, policy: ApprovalPolicy): boolean {
  if (policy === 'full') return false;
  switch (action.kind) {
    case 'ordinary': return false;
    case 'offlineScript':
    case 'publicRequest': return policy === 'ask';
    case 'workspaceEdit':
    case 'browserNetwork':
    case 'manual': return true;
  }
}

/** 展示目标名称，剔除控制字符和双向文本标记。正文、凭证和脚本源码不进入审批卡。 */
function approvalLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 200);
}

/** URL 只展示 origin，路径、查询、片段都可能包含用户数据或密钥。 */
function approvalOrigin(value: unknown): string {
  if (typeof value !== 'string') return 'unknown destination';
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : url.protocol;
  } catch {
    return 'unknown destination';
  }
}

export type { ApprovalAction, ApprovalPolicy };
export { approvalLabel, approvalOrigin, normalizeApprovalPolicy, requiresApproval };
