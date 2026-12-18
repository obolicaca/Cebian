// 侧边栏多栏工作区的纯布局状态机与归一化契约（无 React / DOM / Chrome 依赖）。
//
// 不变量：
// - 栏数始终维持在 1..3 之间（`MAX_PANES = 3`）；
// - 数组最后一项 `panes[panes.length - 1]` 恒为最右侧主栏，不可关闭；
// - 新增分栏始终插在最左侧（index 0），所有分栏宽度比例之和恒为 1；
// - 同一 `sessionId` 不允许在两个分栏同时打开；
// - 外部触发（划词引用 / 悬浮球）在侧边栏已打开时优先投递给当前激活栏，关闭或未聚焦时回落最右侧主栏。

const MAX_PANES = 3;
const MIN_PANE_WIDTH_PX = 280;
const MAIN_PANE_DEFAULT_ID = 'pane-main';
const RATIO_EPSILON = 1e-6;
const MAX_LAYOUT_PARAM_LENGTH = 8_192;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

interface PaneState {
  id: string;
  /** `null` 表示该栏当前是空白新对话（对应 `/chat/new`）。 */
  sessionId: string | null;
  /** 归一化后的正宽度比例，全部分栏之和为 1。 */
  widthRatio: number;
}

interface WorkspaceLayoutState {
  /** 1–3 个分栏；最后一项 `panes[panes.length - 1]` 始终为最右侧主栏。 */
  panes: PaneState[];
  activePaneId: string;
}

type WorkspaceLayoutAction =
  | { type: 'addPane'; id?: string; sessionId?: string | null }
  | { type: 'closePane'; paneId: string }
  | { type: 'focusPane'; paneId: string }
  | { type: 'reorderPanes'; fromId: string; toId: string; side: 'left' | 'right' }
  | { type: 'resizeDivider'; dividerIndex: number; deltaPx: number; containerWidth: number }
  | { type: 'resetWidths' }
  | { type: 'setPaneSession'; paneId: string; sessionId: string | null }
  | { type: 'clearDeletedSession'; sessionId: string }
  | { type: 'replaceLayout'; layout: WorkspaceLayoutState };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveWeight(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function normalizeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'new' || !SAFE_SESSION_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function equalWidthPanes(panes: PaneState[]): PaneState[] {
  if (panes.length === 0) return panes;
  const equal = 1 / panes.length;
  return panes.map((pane) => ({ ...pane, widthRatio: equal }));
}

function normalizeRatios(panes: PaneState[]): PaneState[] {
  if (panes.length === 0) return panes;
  const weights = panes.map((pane) => positiveWeight(pane.widthRatio));
  const sum = weights.reduce((acc, value) => acc + value, 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    return equalWidthPanes(panes);
  }
  const ratios = weights.map((weight) => weight / sum);
  if (ratios.some((ratio) => !Number.isFinite(ratio) || ratio <= 0)) {
    return equalWidthPanes(panes);
  }
  return panes.map((pane, index) => ({ ...pane, widthRatio: ratios[index] }));
}

function createPaneId(existingIds: ReadonlySet<string>, preferred?: string): string {
  if (preferred && preferred.trim() && !existingIds.has(preferred.trim())) {
    return preferred.trim();
  }
  let candidate = `pane-${crypto.randomUUID().slice(0, 8)}`;
  while (existingIds.has(candidate)) {
    candidate = `pane-${crypto.randomUUID().slice(0, 8)}`;
  }
  return candidate;
}

function createDefaultWorkspaceLayout(initialSessionId: string | null = null): WorkspaceLayoutState {
  return {
    panes: [
      {
        id: MAIN_PANE_DEFAULT_ID,
        sessionId: normalizeSessionId(initialSessionId),
        widthRatio: 1,
      },
    ],
    activePaneId: MAIN_PANE_DEFAULT_ID,
  };
}

function getMainPane(layout: WorkspaceLayoutState): PaneState {
  return layout.panes[layout.panes.length - 1];
}

function isMainPane(layout: WorkspaceLayoutState, paneId: string): boolean {
  return layout.panes[layout.panes.length - 1]?.id === paneId;
}

function findPaneBySessionId(
  layout: WorkspaceLayoutState,
  sessionId: string | null | undefined,
): PaneState | undefined {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized) return undefined;
  return layout.panes.find((pane) => pane.sessionId === normalized);
}

/** 返回当前已在工作区任意分栏中打开的会话 id 集合。 */
function collectOpenSessionIds(layout: WorkspaceLayoutState): Set<string> {
  const ids = new Set<string>();
  for (const pane of layout.panes) {
    if (pane.sessionId) ids.add(pane.sessionId);
  }
  return ids;
}

/**
 * 解析外部入口（网页划词引用 / 悬浮球总结）应投递的目标分栏 id：
 * - 侧边栏已打开且 `activePaneId` 有效时，投递给当前聚焦/激活的分栏；
 * - 侧边栏原为关闭或当前无有效聚焦栏时，回落到最右侧主栏。
 */
function resolveExternalTargetPaneId(
  layout: WorkspaceLayoutState,
  sidepanelOpen: boolean,
): string {
  if (sidepanelOpen && layout.panes.some((pane) => pane.id === layout.activePaneId)) {
    return layout.activePaneId;
  }
  return getMainPane(layout).id;
}

/**
 * 归一化持久化或交接传入的工作区布局：
 * - 损坏 / 缺失 / 空结构自动回退单栏默认布局；
 * - 超过 3 栏时截断保留最右侧 3 栏以保住主栏；
 * - 去重分栏 id 与重复打开的 `sessionId`；
 * - 传入 `existingSessionIds` 时，把已被删除的旧 `sessionId` 安全回退为 `null`（空白新对话）；
 * - 重新归一化宽度比例与合法的 `activePaneId`。
 */
function normalizeWorkspaceLayout(
  raw: unknown,
  existingSessionIds?: ReadonlySet<string>,
): WorkspaceLayoutState {
  if (!isRecord(raw) || !Array.isArray(raw.panes)) {
    return createDefaultWorkspaceLayout();
  }

  // 先过滤掉无效元素再截取最右侧 MAX_PANES 栏，避免尾部脏项把前排有效分栏挤掉。
  const validItems = raw.panes.filter(isRecord);
  if (validItems.length === 0) {
    return createDefaultWorkspaceLayout();
  }

  const sliced = validItems.slice(-MAX_PANES);
  const seenPaneIds = new Set<string>();
  const seenSessions = new Set<string>();
  const panes: PaneState[] = [];

  for (const rawPane of sliced) {
    const id = createPaneId(seenPaneIds, typeof rawPane.id === 'string' ? rawPane.id : undefined);
    seenPaneIds.add(id);

    let sessionId = normalizeSessionId(rawPane.sessionId);
    if (sessionId && existingSessionIds && !existingSessionIds.has(sessionId)) {
      sessionId = null;
    }
    if (sessionId) {
      if (seenSessions.has(sessionId)) {
        sessionId = null;
      } else {
        seenSessions.add(sessionId);
      }
    }

    panes.push({ id, sessionId, widthRatio: positiveWeight(rawPane.widthRatio) });
  }

  const normalizedPanes = normalizeRatios(panes);
  const rawActiveId = typeof raw.activePaneId === 'string' ? raw.activePaneId.trim() : '';
  const activePaneId = normalizedPanes.some((pane) => pane.id === rawActiveId)
    ? rawActiveId
    : normalizedPanes[normalizedPanes.length - 1].id;

  return {
    panes: normalizedPanes,
    activePaneId,
  };
}

function workspaceLayoutReducer(
  state: WorkspaceLayoutState,
  action: WorkspaceLayoutAction,
): WorkspaceLayoutState {
  switch (action.type) {
    case 'addPane': {
      const targetSessionId = normalizeSessionId(action.sessionId);
      if (targetSessionId) {
        const existing = findPaneBySessionId(state, targetSessionId);
        if (existing) {
          return state.activePaneId === existing.id
            ? state
            : { ...state, activePaneId: existing.id };
        }
      }
      if (state.panes.length >= MAX_PANES) return state;

      const existingIds = new Set(state.panes.map((pane) => pane.id));
      const newPane: PaneState = {
        id: createPaneId(existingIds, action.id),
        sessionId: targetSessionId,
        widthRatio: 1,
      };
      return {
        panes: equalWidthPanes([newPane, ...state.panes]),
        activePaneId: newPane.id,
      };
    }

    case 'closePane': {
      if (state.panes.length <= 1) return state;
      const index = state.panes.findIndex((pane) => pane.id === action.paneId);
      // 最右侧主栏不可关闭
      if (index < 0 || index === state.panes.length - 1) return state;

      const remaining = state.panes.filter((pane) => pane.id !== action.paneId);
      const nextPanes = normalizeRatios(remaining);
      const nextActivePaneId =
        state.activePaneId === action.paneId
          ? nextPanes[Math.min(index, nextPanes.length - 1)].id
          : state.activePaneId;

      return {
        panes: nextPanes,
        activePaneId: nextActivePaneId,
      };
    }

    case 'focusPane': {
      if (state.activePaneId === action.paneId) return state;
      if (!state.panes.some((pane) => pane.id === action.paneId)) return state;
      return {
        ...state,
        activePaneId: action.paneId,
      };
    }

    case 'reorderPanes': {
      if (action.fromId === action.toId) return state;
      const fromIndex = state.panes.findIndex((pane) => pane.id === action.fromId);
      const toIndex = state.panes.findIndex((pane) => pane.id === action.toId);
      if (fromIndex < 0 || toIndex < 0) return state;

      const moved = state.panes[fromIndex];
      const rest = state.panes.filter((pane) => pane.id !== action.fromId);
      const targetIndex = rest.findIndex((pane) => pane.id === action.toId);
      const insertIndex = action.side === 'left' ? targetIndex : targetIndex + 1;
      const nextPanes = [...rest.slice(0, insertIndex), moved, ...rest.slice(insertIndex)];

      const unchanged = nextPanes.every((pane, index) => pane.id === state.panes[index].id);
      if (unchanged) {
        return state.activePaneId === moved.id ? state : { ...state, activePaneId: moved.id };
      }

      return {
        panes: nextPanes,
        activePaneId: moved.id,
      };
    }

    case 'resizeDivider': {
      const { dividerIndex, deltaPx, containerWidth } = action;
      if (
        state.panes.length < 2 ||
        !Number.isInteger(dividerIndex) ||
        dividerIndex < 0 ||
        dividerIndex >= state.panes.length - 1 ||
        !Number.isFinite(deltaPx) ||
        deltaPx === 0 ||
        !Number.isFinite(containerWidth) ||
        containerWidth <= 0
      ) {
        return state;
      }

      const left = state.panes[dividerIndex];
      const right = state.panes[dividerIndex + 1];
      const pairSum = left.widthRatio + right.widthRatio;
      // 窄容器允许横向滚动，换算基准不小于 N * MIN_PANE_WIDTH_PX，避免最小比例超过 pairSum/2 导致反转。
      const effectiveWidth = Math.max(containerWidth, state.panes.length * MIN_PANE_WIDTH_PX);
      const minRatio = Math.min(MIN_PANE_WIDTH_PX / effectiveWidth, pairSum / 2);
      const rawLeft = left.widthRatio + deltaPx / effectiveWidth;
      const nextLeft = Math.min(pairSum - minRatio, Math.max(minRatio, rawLeft));
      const nextRight = pairSum - nextLeft;

      if (Math.abs(nextLeft - left.widthRatio) < RATIO_EPSILON) return state;

      const nextPanes = state.panes.map((pane, index) => {
        if (index === dividerIndex) return { ...pane, widthRatio: nextLeft };
        if (index === dividerIndex + 1) return { ...pane, widthRatio: nextRight };
        return pane;
      });
      return {
        ...state,
        panes: normalizeRatios(nextPanes),
      };
    }

    case 'resetWidths': {
      const equal = 1 / state.panes.length;
      if (state.panes.every((pane) => Math.abs(pane.widthRatio - equal) < RATIO_EPSILON)) {
        return state;
      }
      return {
        ...state,
        panes: equalWidthPanes(state.panes),
      };
    }

    case 'setPaneSession': {
      const targetSessionId = normalizeSessionId(action.sessionId);
      const targetPane = state.panes.find((pane) => pane.id === action.paneId);
      if (!targetPane) return state;

      if (targetSessionId) {
        const duplicate = state.panes.find(
          (pane) => pane.id !== action.paneId && pane.sessionId === targetSessionId,
        );
        if (duplicate) {
          return state.activePaneId === duplicate.id
            ? state
            : { ...state, activePaneId: duplicate.id };
        }
      }

      if (targetPane.sessionId === targetSessionId) return state;
      return {
        ...state,
        panes: state.panes.map((pane) =>
          pane.id === action.paneId ? { ...pane, sessionId: targetSessionId } : pane,
        ),
      };
    }

    case 'clearDeletedSession': {
      const targetSessionId = normalizeSessionId(action.sessionId);
      if (!targetSessionId) return state;
      if (!state.panes.some((pane) => pane.sessionId === targetSessionId)) return state;
      return {
        ...state,
        panes: state.panes.map((pane) =>
          pane.sessionId === targetSessionId ? { ...pane, sessionId: null } : pane,
        ),
      };
    }

    case 'replaceLayout':
      return normalizeWorkspaceLayout(action.layout);
  }
}

/** 序列化工作区布局以便通过「展开到独立标签页」URL 查询参数无损传递。 */
function serializeWorkspaceLayoutParam(layout: WorkspaceLayoutState): string {
  return JSON.stringify({
    panes: layout.panes.map((pane) => ({
      id: pane.id,
      sessionId: pane.sessionId,
      widthRatio: Number(pane.widthRatio.toFixed(4)),
    })),
    activePaneId: layout.activePaneId,
  });
}

/** 解析 URL 查询参数中的工作区布局；缺失、超长、无有效分栏或损坏时返回 `null`。 */
function parseWorkspaceLayoutParam(raw: string | null): WorkspaceLayoutState | null {
  if (!raw || raw.length > MAX_LAYOUT_PARAM_LENGTH) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.panes) || !parsed.panes.some(isRecord)) {
      return null;
    }
    return normalizeWorkspaceLayout(parsed);
  } catch {
    return null;
  }
}

// ─── 公开 API ───

export {
  MAX_PANES,
  MIN_PANE_WIDTH_PX,
  MAIN_PANE_DEFAULT_ID,
  createDefaultWorkspaceLayout,
  getMainPane,
  isMainPane,
  findPaneBySessionId,
  collectOpenSessionIds,
  resolveExternalTargetPaneId,
  normalizeWorkspaceLayout,
  workspaceLayoutReducer,
  serializeWorkspaceLayoutParam,
  parseWorkspaceLayoutParam,
};
export type {
  PaneState,
  WorkspaceLayoutAction,
  WorkspaceLayoutState,
};
