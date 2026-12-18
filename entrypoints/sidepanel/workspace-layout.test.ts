import { describe, expect, it } from 'vitest';
import {
  MAIN_PANE_DEFAULT_ID,
  MAX_PANES,
  MIN_PANE_WIDTH_PX,
  createDefaultWorkspaceLayout,
  findPaneBySessionId,
  getMainPane,
  isMainPane,
  normalizeWorkspaceLayout,
  collectOpenSessionIds,
  parseWorkspaceLayoutParam,
  resolveExternalTargetPaneId,
  serializeWorkspaceLayoutParam,
  workspaceLayoutReducer,
  type WorkspaceLayoutState,
} from '@/entrypoints/sidepanel/workspace-layout';

function sumRatios(layout: WorkspaceLayoutState): number {
  return layout.panes.reduce((sum, pane) => sum + pane.widthRatio, 0);
}

describe('entrypoints/sidepanel/workspace-layout 纯布局状态机', () => {
  it('1→2→3 左侧新增分栏、等分宽度、聚焦新栏并在满 3 栏时锁定上限', () => {
    const s1 = createDefaultWorkspaceLayout('s-main');
    expect(s1.panes).toHaveLength(1);
    expect(getMainPane(s1).id).toBe(MAIN_PANE_DEFAULT_ID);
    expect(isMainPane(s1, MAIN_PANE_DEFAULT_ID)).toBe(true);
    expect(s1.activePaneId).toBe(MAIN_PANE_DEFAULT_ID);

    // 1 → 2：新栏插在最左侧，主栏保持在最右
    const s2 = workspaceLayoutReducer(s1, { type: 'addPane', id: 'pane-left-1' });
    expect(s2.panes.map((p) => p.id)).toEqual(['pane-left-1', MAIN_PANE_DEFAULT_ID]);
    expect(s2.activePaneId).toBe('pane-left-1');
    expect(s2.panes[0].sessionId).toBeNull();
    expect(s2.panes[1].sessionId).toBe('s-main');
    expect(s2.panes.map((p) => p.widthRatio)).toEqual([0.5, 0.5]);

    // 2 → 3：继续插在最左侧，宽度等分为 1/3
    const s3 = workspaceLayoutReducer(s2, { type: 'addPane', id: 'pane-left-2', sessionId: 's-extra' });
    expect(s3.panes.map((p) => p.id)).toEqual(['pane-left-2', 'pane-left-1', MAIN_PANE_DEFAULT_ID]);
    expect(s3.panes[0].sessionId).toBe('s-extra');
    expect(s3.activePaneId).toBe('pane-left-2');
    expect(sumRatios(s3)).toBeCloseTo(1, 6);
    expect(s3.panes[0].widthRatio).toBeCloseTo(1 / 3, 6);

    // 满 3 栏再新增应被拦截（引用不变）
    const s4 = workspaceLayoutReducer(s3, { type: 'addPane', id: 'pane-overflow' });
    expect(s4).toBe(s3);
    expect(s4.panes).toHaveLength(MAX_PANES);
  });

  it('关闭左侧扩展栏并按剩余比例重算宽度，永不关闭最右侧主栏或唯一分栏', () => {
    const s1 = createDefaultWorkspaceLayout('s-main');
    expect(workspaceLayoutReducer(s1, { type: 'closePane', paneId: MAIN_PANE_DEFAULT_ID })).toBe(s1);

    const s3: WorkspaceLayoutState = {
      panes: [
        { id: 'p1', sessionId: 's1', widthRatio: 0.2 },
        { id: 'p2', sessionId: 's2', widthRatio: 0.3 },
        { id: 'main', sessionId: 's-main', widthRatio: 0.5 },
      ],
      activePaneId: 'p1',
    };

    // 尝试关闭最右侧主栏被拒绝
    expect(workspaceLayoutReducer(s3, { type: 'closePane', paneId: 'main' })).toBe(s3);

    // 关闭激活的左侧栏 p1：焦点顺移至相邻的 p2，剩余比例按 3:5 归一化
    const s2 = workspaceLayoutReducer(s3, { type: 'closePane', paneId: 'p1' });
    expect(s2.panes.map((p) => p.id)).toEqual(['p2', 'main']);
    expect(s2.activePaneId).toBe('p2');
    expect(s2.panes[0].widthRatio).toBeCloseTo(0.3 / 0.8, 6);
    expect(s2.panes[1].widthRatio).toBeCloseTo(0.5 / 0.8, 6);
    expect(sumRatios(s2)).toBeCloseTo(1, 6);

    // 关闭非激活栏 p2：先聚焦 main 再关 p2，保持焦点在 main 且宽度归一化为 1
    const focusedMain = workspaceLayoutReducer(s2, { type: 'focusPane', paneId: 'main' });
    const backToOne = workspaceLayoutReducer(focusedMain, { type: 'closePane', paneId: 'p2' });
    expect(backToOne.panes).toEqual([{ id: 'main', sessionId: 's-main', widthRatio: 1 }]);
    expect(backToOne.activePaneId).toBe('main');
  });

  it('直接拖拽换位重排分栏并保持最右侧位置为主栏锚点', () => {
    const s3: WorkspaceLayoutState = {
      panes: [
        { id: 'p1', sessionId: 's1', widthRatio: 0.25 },
        { id: 'p2', sessionId: 's2', widthRatio: 0.35 },
        { id: 'p3', sessionId: 's3', widthRatio: 0.4 },
      ],
      activePaneId: 'p1',
    };

    // 把最右的 p3 拖到 p1 左侧 → [p3, p1, p2]，新的最右栏 p2 自动成为主栏锚点
    const moved = workspaceLayoutReducer(s3, {
      type: 'reorderPanes',
      fromId: 'p3',
      toId: 'p1',
      side: 'left',
    });
    expect(moved.panes.map((p) => p.id)).toEqual(['p3', 'p1', 'p2']);
    expect(moved.activePaneId).toBe('p3');
    expect(isMainPane(moved, 'p2')).toBe(true);
    expect(isMainPane(moved, 'p3')).toBe(false);
    expect(sumRatios(moved)).toBeCloseTo(1, 6);

    // 拖到 p2 右侧 → [p1, p2, p3]
    const movedRight = workspaceLayoutReducer(moved, {
      type: 'reorderPanes',
      fromId: 'p3',
      toId: 'p2',
      side: 'right',
    });
    expect(movedRight.panes.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);

    // 原地无变化不产生冗余移动（焦点已在 p1 时返回原引用）
    const noOp = workspaceLayoutReducer(s3, {
      type: 'reorderPanes',
      fromId: 'p1',
      toId: 'p2',
      side: 'left',
    });
    expect(noOp).toBe(s3);
  });

  it('拖动垂直分割线调宽受 280px 最小栏宽夹逼且不漂移总和，双击重置等宽', () => {
    const s3: WorkspaceLayoutState = {
      panes: [
        { id: 'p1', sessionId: null, widthRatio: 1 / 3 },
        { id: 'p2', sessionId: null, widthRatio: 1 / 3 },
        { id: 'p3', sessionId: null, widthRatio: 1 / 3 },
      ],
      activePaneId: 'p3',
    };

    // 1200px 容器下最小比例为 280/1200；大幅左拖分割线 0（-500px）时 p1 被夹到 280px，p3 宽度不变
    const resized = workspaceLayoutReducer(s3, {
      type: 'resizeDivider',
      dividerIndex: 0,
      deltaPx: -500,
      containerWidth: 1200,
    });
    expect(resized.panes[0].widthRatio).toBeCloseTo(MIN_PANE_WIDTH_PX / 1200, 6);
    expect(resized.panes[0].widthRatio + resized.panes[1].widthRatio).toBeCloseTo(2 / 3, 6);
    expect(resized.panes[2].widthRatio).toBeCloseTo(1 / 3, 6);
    expect(sumRatios(resized)).toBeCloseTo(1, 6);

    // 窄容器（600px < 3 * 280px）下拖动不会让比例反转或小于 0
    const narrow = workspaceLayoutReducer(s3, {
      type: 'resizeDivider',
      dividerIndex: 1,
      deltaPx: 900,
      containerWidth: 600,
    });
    expect(narrow.panes.every((p) => p.widthRatio > 0)).toBe(true);
    expect(sumRatios(narrow)).toBeCloseTo(1, 6);

    // 双击等宽重置
    const reset = workspaceLayoutReducer(resized, { type: 'resetWidths' });
    expect(reset.panes[0].widthRatio).toBeCloseTo(1 / 3, 6);
    expect(reset.panes[1].widthRatio).toBeCloseTo(1 / 3, 6);
    expect(reset.panes[2].widthRatio).toBeCloseTo(1 / 3, 6);
    expect(workspaceLayoutReducer(reset, { type: 'resetWidths' })).toBe(reset);
  });

  it('防重复会话守卫与删除会话安全回退空白页', () => {
    const s2: WorkspaceLayoutState = {
      panes: [
        { id: 'p1', sessionId: 's1', widthRatio: 0.5 },
        { id: 'main', sessionId: 's-main', widthRatio: 0.5 },
      ],
      activePaneId: 'main',
    };

    // 在 main 栏打开已被 p1 占用的 s1：不重复挂载，改为聚焦 p1
    const dedupedSet = workspaceLayoutReducer(s2, {
      type: 'setPaneSession',
      paneId: 'main',
      sessionId: 's1',
    });
    expect(dedupedSet.panes[0].sessionId).toBe('s1');
    expect(dedupedSet.panes[1].sessionId).toBe('s-main');
    expect(dedupedSet.activePaneId).toBe('p1');

    // 从历史「在新分栏打开」已被 main 占用的 s-main：不新增第 3 栏，改为聚焦 main
    const dedupedAdd = workspaceLayoutReducer(dedupedSet, {
      type: 'addPane',
      sessionId: 's-main',
    });
    expect(dedupedAdd.panes).toHaveLength(2);
    expect(dedupedAdd.activePaneId).toBe('main');

    // 已打开会话集合与定位
    expect(collectOpenSessionIds(s2)).toEqual(new Set(['s1', 's-main']));
    expect(findPaneBySessionId(s2, 's1')?.id).toBe('p1');

    // 删除 s1：p1 安全回退 null，main 不受影响
    const afterDelete = workspaceLayoutReducer(s2, { type: 'clearDeletedSession', sessionId: 's1' });
    expect(afterDelete.panes[0].sessionId).toBeNull();
    expect(afterDelete.panes[1].sessionId).toBe('s-main');
    expect(workspaceLayoutReducer(afterDelete, { type: 'clearDeletedSession', sessionId: 'nonexistent' })).toBe(
      afterDelete,
    );
  });

  it('外部入口目标解析：侧边栏打开走激活栏，关闭或激活栏失效回落最右侧主栏', () => {
    const s2: WorkspaceLayoutState = {
      panes: [
        { id: 'left', sessionId: 's1', widthRatio: 0.5 },
        { id: 'main', sessionId: 's-main', widthRatio: 0.5 },
      ],
      activePaneId: 'left',
    };

    expect(resolveExternalTargetPaneId(s2, true)).toBe('left');
    expect(resolveExternalTargetPaneId(s2, false)).toBe('main');
    expect(resolveExternalTargetPaneId({ ...s2, activePaneId: 'ghost' }, true)).toBe('main');
  });

  it('持久化恢复与 URL 交接归一化：修复损坏结构、截断超限、去重会话并清理已删除会话', () => {
    expect(normalizeWorkspaceLayout(null)).toEqual(createDefaultWorkspaceLayout());
    expect(normalizeWorkspaceLayout({ panes: [] })).toEqual(createDefaultWorkspaceLayout());

    const corrupted = {
      panes: [
        { id: 'drop-me', sessionId: 's0', widthRatio: 1 },
        { id: 'p1', sessionId: 'dup', widthRatio: -5 },
        { id: 'p1', sessionId: 'dup', widthRatio: 2 },
        { id: 'main', sessionId: 'deleted-session', widthRatio: 3 },
      ],
      activePaneId: 'missing-id',
    };
    const recovered = normalizeWorkspaceLayout(corrupted, new Set(['dup']));
    // 截断保留最后 3 栏，去重 pane id 与 sessionId，过滤不在 existingSessionIds 中的会话
    expect(recovered.panes).toHaveLength(3);
    expect(new Set(recovered.panes.map((p) => p.id)).size).toBe(3);
    expect(recovered.panes[0].sessionId).toBe('dup');
    expect(recovered.panes[1].sessionId).toBeNull();
    expect(recovered.panes[2].sessionId).toBeNull();
    expect(recovered.panes[2].id).toBe('main');
    expect(recovered.activePaneId).toBe('main');
    expect(sumRatios(recovered)).toBeCloseTo(1, 6);

    // URL 参数往返与脏输入兜底
    const layout: WorkspaceLayoutState = {
      panes: [
        { id: 'p1', sessionId: 's1', widthRatio: 0.35 },
        { id: 'main', sessionId: 's2', widthRatio: 0.65 },
      ],
      activePaneId: 'p1',
    };
    const serialized = serializeWorkspaceLayoutParam(layout);
    const parsed = parseWorkspaceLayoutParam(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed!.panes.map((p) => ({ id: p.id, sessionId: p.sessionId }))).toEqual([
      { id: 'p1', sessionId: 's1' },
      { id: 'main', sessionId: 's2' },
    ]);
    expect(parsed!.panes[0].widthRatio).toBeCloseTo(0.35, 3);
    expect(parsed!.activePaneId).toBe('p1');
    expect(parseWorkspaceLayoutParam('{broken json')).toBeNull();
    expect(parseWorkspaceLayoutParam(null)).toBeNull();
    expect(parseWorkspaceLayoutParam('{"panes":[]}')).toBeNull();
    expect(parseWorkspaceLayoutParam('{"panes":[null,123,[]]}')).toBeNull();
    expect(parseWorkspaceLayoutParam('{}')).toBeNull();
    expect(parseWorkspaceLayoutParam('[]')).toBeNull();
    expect(parseWorkspaceLayoutParam('x'.repeat(9000))).toBeNull();
  });

  it('边界输入守卫：setPaneSession、replaceLayout、非法 divider 参数与极端比例归一化', () => {
    const s2: WorkspaceLayoutState = {
      panes: [
        { id: 'left', sessionId: null, widthRatio: 0.5 },
        { id: 'main', sessionId: 's-main', widthRatio: 0.5 },
      ],
      activePaneId: 'main',
    };

    // setPaneSession 正常赋值不抢走其它栏焦点，且 'new' / 非法路径字符串均归为 null
    const assigned = workspaceLayoutReducer(s2, {
      type: 'setPaneSession',
      paneId: 'left',
      sessionId: 's-left',
    });
    expect(assigned.panes[0].sessionId).toBe('s-left');
    expect(assigned.activePaneId).toBe('main');

    const resetToNew = workspaceLayoutReducer(assigned, {
      type: 'setPaneSession',
      paneId: 'left',
      sessionId: 'new',
    });
    expect(resetToNew.panes[0].sessionId).toBeNull();

    const rejectedTraversal = workspaceLayoutReducer(assigned, {
      type: 'setPaneSession',
      paneId: 'left',
      sessionId: '../settings',
    });
    expect(rejectedTraversal.panes[0].sessionId).toBeNull();

    // replaceLayout 同步执行归一化
    const replaced = workspaceLayoutReducer(s2, {
      type: 'replaceLayout',
      layout: {
        panes: [
          { id: ' a ', sessionId: 's1', widthRatio: 1e308 },
          { id: ' b ', sessionId: 's2', widthRatio: 1e308 },
        ],
        activePaneId: ' a ',
      },
    });
    expect(replaced.panes.map((p) => p.id)).toEqual(['a', 'b']);
    expect(replaced.activePaneId).toBe('a');
    expect(replaced.panes.map((p) => p.widthRatio)).toEqual([0.5, 0.5]);

    // 极端比例下溢、数组脏项与尾部 null 不挤掉有效分栏
    const underflow = normalizeWorkspaceLayout({
      panes: [
        { id: 'p1', sessionId: 's1', widthRatio: 1e200 },
        { id: 'p2', sessionId: 's2', widthRatio: 1e-200 },
        [],
        null,
        null,
      ],
      activePaneId: 'p1',
    });
    expect(underflow.panes.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(underflow.panes.every((p) => p.widthRatio > 0)).toBe(true);
    expect(sumRatios(underflow)).toBeCloseTo(1, 6);

    // resizeDivider 非法参数（非整数索引 / 越界 / NaN / Infinity / 非正容器宽）安全无操作不崩溃
    for (const action of [
      { type: 'resizeDivider' as const, dividerIndex: -1, deltaPx: 50, containerWidth: 1000 },
      { type: 'resizeDivider' as const, dividerIndex: 1, deltaPx: 50, containerWidth: 1000 },
      { type: 'resizeDivider' as const, dividerIndex: Number.NaN, deltaPx: 50, containerWidth: 1000 },
      { type: 'resizeDivider' as const, dividerIndex: 0.5, deltaPx: 50, containerWidth: 1000 },
      { type: 'resizeDivider' as const, dividerIndex: 0, deltaPx: 0, containerWidth: 1000 },
      { type: 'resizeDivider' as const, dividerIndex: 0, deltaPx: Number.NaN, containerWidth: 1000 },
      { type: 'resizeDivider' as const, dividerIndex: 0, deltaPx: Number.POSITIVE_INFINITY, containerWidth: 1000 },
      { type: 'resizeDivider' as const, dividerIndex: 0, deltaPx: 50, containerWidth: 0 },
      { type: 'resizeDivider' as const, dividerIndex: 0, deltaPx: 50, containerWidth: Number.NaN },
    ]) {
      expect(workspaceLayoutReducer(s2, action)).toBe(s2);
    }
  });
});
