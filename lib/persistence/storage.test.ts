import { describe, it, expect, beforeEach } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  autoTitleSettings,
  followUpSettings,
  resolveFollowUpSettings,
  chatAppearance,
  FILE_ICON_STYLES,
  resolveChatAppearance,
  memorySettings,
  memoryOrganizeState,
  resolveAutoTitleSettings,
  resolveOrganizeSettings,
  resolvePageInteractionSettings,
  pageInteractionSettings,
  sidepanelCloseBehavior,
  resolveSidePanelCloseBehavior,
  workspaceLayout,
} from '@/lib/persistence/storage';

// organize 配置的回填：早期只存 { enabled }，后续加了 organize 子结构。WXT 的 fallback
// 只在 key 整体缺失时生效、不补「已存在但缺字段」的旧值，故读整理配置统一走
// resolveOrganizeSettings。运行结果态另存 memoryOrganizeState（与用户配置分离，防读改写覆盖）。
const DEFAULTS = { auto: false, intervalDays: 14, minNewMemories: 30 };

describe('resolveAutoTitleSettings', () => {
  it('缺失 / 空对象 → 默认开、跟随主模型', () => {
    expect(resolveAutoTitleSettings(undefined)).toEqual({ enabled: true, model: null });
    expect(resolveAutoTitleSettings({})).toEqual({ enabled: true, model: null });
  });

  it('部分字段 → 缺的补默认、有的保留', () => {
    expect(resolveAutoTitleSettings({ enabled: false })).toEqual({ enabled: false, model: null });
    const model = { provider: 'p', modelId: 'm' };
    expect(resolveAutoTitleSettings({ model })).toEqual({ enabled: true, model });
  });

  it('storage fallback 与默认值一致', async () => {
    fakeBrowser.reset();
    expect(await autoTitleSettings.getValue()).toEqual({ enabled: true, model: null });
  });
});

it('keeps follow-up generation and its selected model independent of automatic titles', async () => {
  fakeBrowser.reset();
  expect(await followUpSettings.getValue()).toEqual({ enabled: true, model: null });
  const model = { provider: 'custom:magpie', modelId: 'reading' };
  await followUpSettings.setValue({ enabled: false, model });
  expect(resolveFollowUpSettings(await followUpSettings.getValue())).toEqual({ enabled: false, model });
  expect(await autoTitleSettings.getValue()).toEqual({ enabled: true, model: null });
});

describe('resolveOrganizeSettings', () => {
  it('organize 缺失 → 全默认', () => {
    expect(resolveOrganizeSettings({ enabled: true })).toEqual(DEFAULTS);
  });

  it('organize 部分字段（仅 auto） → 缺的补默认、有的保留', () => {
    const r = resolveOrganizeSettings({ enabled: true, organize: { auto: true } as never });
    expect(r.auto).toBe(true);
    expect(r.intervalDays).toBe(14);
    expect(r.minNewMemories).toBe(30);
  });

  it('organize 含 model 配置 → 一并保留', () => {
    const model = { provider: 'p', modelId: 'm' };
    const r = resolveOrganizeSettings({
      enabled: true,
      organize: { auto: true, intervalDays: 3, minNewMemories: 20, model },
    });
    expect(r.intervalDays).toBe(3);
    expect(r.model).toEqual(model);
  });
});

describe('memorySettings 存储项', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('新装机 → fallback 含完整 organize 默认配置', async () => {
    const v = await memorySettings.getValue();
    expect(v.enabled).toBe(false);
    expect(resolveOrganizeSettings(v)).toEqual(DEFAULTS);
  });

  it('旧值 { enabled } → 读出仍能规范化出 organize 默认（不炸）', async () => {
    await fakeBrowser.storage.local.set({ memorySettings: { enabled: true } });
    const v = await memorySettings.getValue();
    expect(v.enabled).toBe(true);
    expect(resolveOrganizeSettings(v)).toEqual(DEFAULTS);
  });
});

describe('memoryOrganizeState 存储项', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('新装机 → 空对象（无上次整理记录）', async () => {
    expect(await memoryOrganizeState.getValue()).toEqual({});
  });
});

describe('悬浮球外观', () => {
  it('旧设置默认显示当前页任务状态，独立开关随页面交互设置保存', async () => {
    fakeBrowser.reset();
    const settings = resolvePageInteractionSettings({ showFloatingBall: false });
    expect(settings.ball.showTaskStatus).toBe(true);
    settings.ball.showTaskStatus = false;
    await pageInteractionSettings.setValue(settings);
    const saved = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
    expect(saved.ball.showTaskStatus).toBe(false);
    expect(resolveChatAppearance(undefined).showTaskRunningDots).toBe(true);
    expect(resolvePageInteractionSettings({ ...saved, showFloatingBall: true }).ball.showTaskStatus).toBe(false);
  });

  it('恢复异常备份时限制尺寸和透明度', () => {
    expect(resolvePageInteractionSettings({ ballSize: 99, ballOpacity: -1 } as never))
      .toMatchObject({ ballSize: 40, ballOpacity: 20 });
    expect(resolvePageInteractionSettings({ ballSize: 48, ballOpacity: 140 }))
      .toMatchObject({ ballSize: 48, ballOpacity: 100 });
    expect(resolvePageInteractionSettings({ ballSize: 32, ballOpacity: NaN }))
      .toMatchObject({ ballSize: 32, ballOpacity: 60 });
  });

  it('旧设置补齐默认外观，保留关闭状态、排除规则和划词偏好', () => {
    expect(resolvePageInteractionSettings({
      showFloatingBall: false,
      ballPages: { include: [], exclude: ['*://example.org/*'] },
      toolbarPlacement: 'below',
    })).toMatchObject({
      ballSize: 40, ballOpacity: 60, showFloatingBall: false,
      ballPages: { include: [], exclude: ['*://example.org/*'] },
      toolbarPlacement: 'below',
    });
  });
});

describe('resolvePageInteractionSettings — 页面生效范围', () => {
  it('缺省补成两个空范围（= 所有页面生效）', () => {
    const s = resolvePageInteractionSettings(undefined);
    expect(s.ballPages).toEqual({ include: [], exclude: [] });
    expect(s.toolbarPages).toEqual({ include: [], exclude: [] });
  });

  it('未发布旧形状的「隐藏页面」按 exclude 读进来（开发期配过的规则不静默失效）', () => {
    const s = resolvePageInteractionSettings({
      ballHiddenPages: ['https://a.com/*'],
      toolbarHiddenPages: ['https://b.com/*'],
    } as never);
    expect(s.ballPages).toEqual({ include: [], exclude: ['https://a.com/*'] });
    expect(s.toolbarPages).toEqual({ include: [], exclude: ['https://b.com/*'] });
  });

  it('新字段一旦存在就以它为准——哪怕是空范围，旧规则不会复活', () => {
    // 关键回归：用户在新 UI 里清空了规则。若按「空就回读旧列表」处理，旧规则会被一次次
    // 兜回来、永远删不掉。
    const s = resolvePageInteractionSettings({
      toolbarPages: { include: [], exclude: [] },
      toolbarHiddenPages: ['https://old.com/*'],
    } as never);
    expect(s.toolbarPages).toEqual({ include: [], exclude: [] });
  });

  it('返回值不带旧字段（主面板整体写回时不会把它再存一遍）', () => {
    const s = resolvePageInteractionSettings({
      toolbarHiddenPages: ['https://old.com/*'],
    } as never);
    expect(Object.hasOwn(s, 'toolbarHiddenPages')).toBe(false);
    expect(s.toolbarPages).toEqual({ include: [], exclude: ['https://old.com/*'] });
  });

  it('已用新 UI 配过范围时以新配置为准，不再拿旧字段兜', () => {
    const s = resolvePageInteractionSettings({
      toolbarPages: { include: ['https://new.com/*'], exclude: [] },
      toolbarHiddenPages: ['https://old.com/*'],
    } as never);
    expect(s.toolbarPages).toEqual({ include: ['https://new.com/*'], exclude: [] });
  });

  it('范围是复制的，改动结果不污染入参', () => {
    const stored = { toolbarPages: { include: ['https://a.com/*'], exclude: [] } };
    const s = resolvePageInteractionSettings(stored);
    s.toolbarPages.include.push('https://b.com/*');
    expect(stored.toolbarPages.include).toEqual(['https://a.com/*']);
  });
});

describe('resolvePageInteractionSettings — 工具条位置', () => {
  it('defaults selection search to AI and preserves the direct engine option', () => {
    expect(resolvePageInteractionSettings(undefined).searchMode).toBe('ai');
    expect(resolvePageInteractionSettings({ searchMode: 'engine' }).searchMode).toBe('engine');
  });
  it('旧装机缺字段时回退选区上方', () => {
    expect(resolvePageInteractionSettings(undefined).toolbarPlacement).toBe('above');
    expect(resolvePageInteractionSettings({ showSelectionToolbar: true }).toolbarPlacement).toBe('above');
  });

  it('合法值原样保留', () => {
    expect(resolvePageInteractionSettings({ toolbarPlacement: 'below' }).toolbarPlacement).toBe('below');
    expect(resolvePageInteractionSettings({ toolbarPlacement: 'above' }).toolbarPlacement).toBe('above');
  });

  it('非法值（如备份里的脏数据）回退选区上方', () => {
    expect(resolvePageInteractionSettings({ toolbarPlacement: 'left' } as never).toolbarPlacement).toBe('above');
  });
});

describe('resolveChatAppearance', () => {
  const DEFAULT = { fontScalePercent: 100, fontPreset: 'default', customFontName: '', linkStyle: 'underline', fileIconStyle: 'layered', showTaskRunningDots: true };

  it('缺失 / 空对象 → 默认值（100%、默认字体）', () => {
    expect(resolveChatAppearance(undefined)).toEqual(DEFAULT);
    expect(resolveChatAppearance(null)).toEqual(DEFAULT);
    expect(resolveChatAppearance({})).toEqual(DEFAULT);
  });

  it('合法值原样保留', () => {
    const v = {
      fontScalePercent: 120, fontPreset: 'custom' as const, customFontName: 'LXGW WenKai',
      linkStyle: 'outline' as const, fileIconStyle: 'solid' as const, showTaskRunningDots: false,
    };
    expect(resolveChatAppearance(v)).toEqual(v);
  });

  it('defaults the link style for legacy or invalid preferences and keeps the saved font', () => {
    const legacy = { fontScalePercent: 125, fontPreset: 'serif' as const, customFontName: '' };
    expect(resolveChatAppearance(legacy)).toEqual({ ...DEFAULT, ...legacy });
    expect(resolveChatAppearance({ ...legacy, linkStyle: 'invalid' as never }))
      .toEqual({ ...DEFAULT, ...legacy });
  });

  it('旧配置或无效图标回退到分层线框，保留已有链接样式', () => {
    const saved = { linkStyle: 'outline' as const, fontScalePercent: 120 };
    expect(resolveChatAppearance(saved)).toEqual({ ...DEFAULT, ...saved });
    expect(resolveChatAppearance({ ...saved, fileIconStyle: 'unknown' as never })).toEqual({ ...DEFAULT, ...saved });
  });

  it.each(FILE_ICON_STYLES)('保存并读回文件图标 %s', async fileIconStyle => {
    fakeBrowser.reset();
    const saved = resolveChatAppearance({ fileIconStyle, linkStyle: 'soft' });
    await chatAppearance.setValue(saved);
    expect(resolveChatAppearance(await chatAppearance.getValue())).toEqual({ ...DEFAULT, fileIconStyle, linkStyle: 'soft' });
  });

  it('字号夹到 80–150 并吸附到 5 的倍数', () => {
    expect(resolveChatAppearance({ fontScalePercent: 10 }).fontScalePercent).toBe(80);
    expect(resolveChatAppearance({ fontScalePercent: 999 }).fontScalePercent).toBe(150);
    expect(resolveChatAppearance({ fontScalePercent: 112 }).fontScalePercent).toBe(110);
    expect(resolveChatAppearance({ fontScalePercent: 113 }).fontScalePercent).toBe(115);
  });

  it('非有限数字的字号退回默认，而不是被夹成最小值', () => {
    for (const bad of [null, '', '120', Number.NaN, Number.POSITIVE_INFINITY, [], {}]) {
      expect(resolveChatAppearance({ fontScalePercent: bad as never }).fontScalePercent).toBe(100);
    }
  });

  it('未知字体预设退回默认', () => {
    expect(resolveChatAppearance({ fontPreset: 'comic' as never }).fontPreset).toBe('default');
    expect(resolveChatAppearance({ fontPreset: 42 as never }).fontPreset).toBe('default');
  });

  it('自定义字体名去首尾空白、截断到 64 字符，非字符串退回空串', () => {
    expect(resolveChatAppearance({ customFontName: '  Inter  ' }).customFontName).toBe('Inter');
    expect(resolveChatAppearance({ customFontName: 'x'.repeat(100) }).customFontName).toHaveLength(64);
    expect(resolveChatAppearance({ customFontName: 7 as never }).customFontName).toBe('');
    // 截断点落在空格上时不留尾部空白（否则加引号后匹配不到字体）
    expect(resolveChatAppearance({ customFontName: 'a'.repeat(63) + ' b' }).customFontName).toBe('a'.repeat(63));
  });

  it('storage fallback 与默认值一致', async () => {
    fakeBrowser.reset();
    expect(await chatAppearance.getValue()).toEqual(DEFAULT);
    // 读 fallback 不落盘：原始 key 仍缺失，备份 merge 才能把整个对象补进来
    expect(await fakeBrowser.storage.local.get('chatAppearance')).toEqual({});
  });
});

describe('sidepanelCloseBehavior 存储项', () => {
  it('默认后台继续运行，且非法值回退 continue', async () => {
    fakeBrowser.reset();
    expect(await sidepanelCloseBehavior.getValue()).toBe('continue');
    expect(resolveSidePanelCloseBehavior(undefined)).toBe('continue');
    expect(resolveSidePanelCloseBehavior('continue')).toBe('continue');
    expect(resolveSidePanelCloseBehavior('abort')).toBe('abort');
    expect(resolveSidePanelCloseBehavior('unexpected')).toBe('continue');

    await sidepanelCloseBehavior.setValue('abort');
    expect(await sidepanelCloseBehavior.getValue()).toBe('abort');
  });
});

describe('workspaceLayout 存储项', () => {
  it('默认返回 null，并支持本地持久化读写工作区布局', async () => {
    fakeBrowser.reset();
    expect(await workspaceLayout.getValue()).toBeNull();
    const layout = {
      panes: [
        { id: 'pane-1', sessionId: 's1', widthRatio: 0.4 },
        { id: 'pane-main', sessionId: 's2', widthRatio: 0.6 },
      ],
      activePaneId: 'pane-1',
    };
    await workspaceLayout.setValue(layout);
    expect(await workspaceLayout.getValue()).toEqual(layout);
  });
});
