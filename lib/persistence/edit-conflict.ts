/**
 * 编辑视图对外部文件变更的处置判定（纯决策，无 IO）。
 * 调用方负责读取外部最新内容；本模块只回答"该刷新、该提示冲突、还是可忽略"。
 */

interface ExternalChange {
  /** 本地是否有未保存改动。 */
  dirty: boolean;
  /** 外部最新内容；读取失败（文件被删/不可读）时为 null。 */
  externalContent: string | null;
  /** 本地最近一次已保存的基线内容，用于识别自写回声。 */
  savedContent: string;
}

type ExternalChangeAction = 'reload' | 'conflict' | 'ignore' | 'missing';

function resolveExternalChange(change: ExternalChange): ExternalChangeAction {
  if (change.externalContent === null) return 'missing';
  if (change.externalContent === change.savedContent) return 'ignore';
  return change.dirty ? 'conflict' : 'reload';
}

export { resolveExternalChange };
export type { ExternalChange, ExternalChangeAction };
