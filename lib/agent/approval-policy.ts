type ApprovalPolicy = 'ask' | 'assist' | 'full';

function normalizeApprovalPolicy(value: unknown): ApprovalPolicy {
  return value === 'assist' || value === 'full' ? value : 'ask';
}

type ApprovalAction =
  | { kind: 'blocked'; reason: string }
  | {
      kind: 'ordinary' | 'offlineScript' | 'workspaceEdit' | 'publicRequest' | 'browserNetwork' | 'manual' | 'delete';
      title: string;
      permissions: string[];
      /** 可选在审批卡中展示的命令/代码预览（需先经 {@link sanitizeApprovalCode} 清洗并截断）。 */
      sourceCode?: string;
      /** 稳定的执行身份，包含展示文案无法完整表达的目标或版本。 */
      grantScope?: readonly unknown[];
      /** 可复用的权限范围，由工具按实际操作和目标定义。 */
      conversationScope?: readonly string[];
      conversationFamily?: 'page-interaction';
    };

/**
 * 统一审批规则（见 docs/features/permission-unification-plan.md）：
 * - `ordinary`（查看类）任何档位都自动放行；
 * - 请求批准（ask）：其余全部询问；
 * - 帮我批准（assist）：仅「删除」类（含无法预先看懂的动态命令）询问；
 * - 完全访问（full）：全部自动放行。
 */
function requiresApproval(action: Exclude<ApprovalAction, { kind: 'blocked' }>, policy: ApprovalPolicy): boolean {
  if (policy === 'full' || action.kind === 'ordinary') return false;
  if (policy === 'assist') return action.kind === 'delete';
  return true;
}

/** 展示目标名称，剔除控制字符和双向文本标记。正文、凭证和脚本源码不进入审批卡。 */
function approvalLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 200);
}

const MAX_APPROVAL_CODE_BYTES = 4096;

function utf8CodePointBytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/**
 * 清洗并截断审批卡中展示的命令/代码文本：
 * - 剔除控制字符与双向文本格式化字符（`[\p{Cc}\p{Cf}]`），仅保留换行 `\n` 与制表符 `\t`；
 * - 按 UTF-8 字节上限 4 KiB 截断，永不撕裂 UTF-16 代理对。
 */
function sanitizeApprovalCode(code: string): string {
  const cleaned = code.replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '');
  let bytes = 0;
  let end = 0;
  while (end < cleaned.length) {
    const cp = cleaned.codePointAt(end)!;
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = utf8CodePointBytes(cp);
    if (bytes + cpBytes > MAX_APPROVAL_CODE_BYTES) {
      let cutEnd = 0;
      let cutBytes = 0;
      const limit = MAX_APPROVAL_CODE_BYTES - 3;
      while (cutEnd < cleaned.length) {
        const c = cleaned.codePointAt(cutEnd)!;
        const s = c > 0xffff ? 2 : 1;
        const cb = utf8CodePointBytes(c);
        if (cutBytes + cb > limit) break;
        cutBytes += cb;
        cutEnd += s;
      }
      return `${cleaned.slice(0, cutEnd)}…`;
    }
    bytes += cpBytes;
    end += step;
  }
  return cleaned;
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
export { approvalLabel, approvalOrigin, normalizeApprovalPolicy, requiresApproval, sanitizeApprovalCode };
