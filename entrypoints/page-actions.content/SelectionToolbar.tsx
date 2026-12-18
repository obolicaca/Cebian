import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Bookmark, Copy, Check, Sparkles, Languages, ScrollText, Wand2, GripVertical, Quote, Search, MessageSquare } from 'lucide-react';
import { favoritePageSelection, openSearchEngine, quotePageSelection } from '@/lib/page-actions/channel';
import { selectionToMarkdown } from '@/lib/ui/selection-markdown';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { setupToolbarTooltips } from '@/lib/ui/toolbar-tooltip.js';
import { useStorageItem } from '@/hooks/useStorageItem';
import { useIsDark } from '@/hooks/useIsDark';
import { useThemePreset } from '@/hooks/useThemePreset';
import {
  pageActionsConfig,
  pageInteractionSettings,
  resolvePageActionsConfig,
  resolvePageInteractionSettings,
} from '@/lib/persistence/storage';
import { visibleToolbarActions } from '@/lib/page-actions/actions';
import type { PageActionId } from '@/lib/page-actions/types';
import { matchesPageScope } from '@/lib/page-actions/match';
import { getDisplayLanguage, t } from '@/lib/i18n';
import { copyText } from './clipboard';
import { gatherPageVars } from './context';
import { ResultCard, SelectionChatCard, type SelectionLines } from '@/components/chat/SelectionActionCard';
import { useCurrentUrl } from './useCurrentUrl';

/** 选区锚点：选中的文本 + 其首末行在视口中的矩形。 */
interface SelectionAnchor extends SelectionLines {
  text: string;
  range?: Range;
}

/** 工具条相对视口的固定位置。 */
interface Position {
  left: number;
  top: number;
}

const GAP = 8;
const SELECTION_DEBOUNCE_MS = 180;

// 复用一个离屏 canvas 量文本宽度（估算 <input> 内选区的像素位置）。
let measureCanvas: HTMLCanvasElement | null = null;

/**
 * 估算单行 <input> 内选区的矩形（视口坐标）：用 canvas 按输入框字体量出选区前文本与
 * 选中文本的宽度，推出选中字符的水平位置。<textarea> 多行定位成本高，退回整体包围盒。
 */
function getInputSelectionRect(
  el: HTMLInputElement | HTMLTextAreaElement,
  start: number,
  end: number,
): DOMRect {
  const rect = el.getBoundingClientRect();
  if (el instanceof HTMLTextAreaElement) return rect;
  const style = getComputedStyle(el);
  // 只支持常规 LTR / 左对齐 / 正常字距的单行输入；RTL / 居中右对齐 / letter-spacing
  // 精确定位成本高，退回整体包围盒。
  const align = style.textAlign;
  if (
    style.direction !== 'ltr' ||
    (align !== 'left' && align !== 'start') ||
    (style.letterSpacing !== 'normal' && parseFloat(style.letterSpacing) !== 0)
  ) {
    return rect;
  }
  const ctx = (measureCanvas ??= document.createElement('canvas')).getContext('2d');
  if (!ctx) return rect;
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const value = el.value;
  const startX = ctx.measureText(value.slice(0, start)).width;
  const selWidth = ctx.measureText(value.slice(start, end)).width;
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const borderLeft = parseFloat(style.borderLeftWidth) || 0;
  const borderRight = parseFloat(style.borderRightWidth) || 0;
  // 选区在视口的左 / 右边界（含水平滚动），再与输入框可见文本区求交，
  // 避免选区滚出可视范围时锚点飞出框外。
  const textLeft = rect.left + borderLeft + padLeft - el.scrollLeft;
  const visibleLeft = rect.left + borderLeft + padLeft;
  const visibleRight = rect.right - borderRight - padRight;
  const clampedLeft = Math.max(visibleLeft, Math.min(textLeft + startX, visibleRight));
  const clampedRight = Math.max(visibleLeft, Math.min(textLeft + startX + selWidth, visibleRight));
  return new DOMRect(clampedLeft, rect.top, Math.max(0, clampedRight - clampedLeft), rect.height);
}

/** 读取当前活动选区：优先 input/textarea 内选区，否则取文档选区。 */
function getActiveSelection(): SelectionAnchor | null {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const { selectionStart, selectionEnd } = active;
    if (selectionStart != null && selectionEnd != null && selectionEnd > selectionStart) {
      const text = active.value.slice(selectionStart, selectionEnd);
      if (text.trim()) {
        // 输入框内只估算出一个矩形，首末行共用。
        const rect = getInputSelectionRect(active, selectionStart, selectionEnd);
        return { text, first: rect, last: rect };
      }
    }
  }
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
    const text = sel.toString();
    if (text.trim()) {
      // 取首末行（第一个 / 最后一个 client rect）：放上方对齐首行、放下方对齐末行，
      // 多行选区时才不会盖住中间选中的文字。三击选段落时末尾常带一个落在下一行行首的
      // 零宽矩形，选区跨过空的块元素（如 clearfix）时还会带零高矩形，按它们对齐会偏到
      // 没选中的位置，故先滤掉宽或高为 0 的矩形。
      const range = sel.getRangeAt(0);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (rects.length > 0) {
        return { text, range: range.cloneRange(), first: rects[0], last: rects[rects.length - 1] };
      }
      const rect = range.getBoundingClientRect();
      return { text, range: range.cloneRange(), first: rect, last: rect };
    }
  }
  return null;
}

/**
 * 监听文档选区变化，产出当前锚点（无选区时为 null）。selectionchange 做去抖，
 * mouseup / keyup 立即刷新；scroll / resize 时刷新锚点位置（选区仍在则更新首末行矩形，
 * 消失则清空 → 隐藏）。
 */
function useSelectionAnchor(enabled: boolean): SelectionAnchor | null {
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null);
  // Escape 主动忽略的选区文本：直到选区文本变化前都不再弹出，避免 keyup /
  // selectionchange 立刻把同一选区重新显示出来。
  const dismissedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setAnchor(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 鼠标拖拽选择进行中：selectionchange 会连续触发，此时只隐藏、不显示，等 mouseup
    // 结算后再显示，避免拖选途中工具条乱跳（点 / 拖工具条本身已 preventDefault，不产生
    // 选区变化，故不受影响）。
    let pointerDown = false;
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const show = () => {
      const next = getActiveSelection();
      // 被 Escape 忽略的同一选区不再弹出；选区文本变化即解除忽略。
      if (next && next.text === dismissedRef.current) {
        setAnchor(null);
        return;
      }
      dismissedRef.current = null;
      setAnchor(next);
    };
    const onSelectionChange = () => {
      clearTimer();
      if (pointerDown) {
        setAnchor(null);
        return;
      }
      timer = setTimeout(show, SELECTION_DEBOUNCE_MS);
    };
    const onMouseDown = () => {
      pointerDown = true;
    };
    const onMouseUp = () => {
      pointerDown = false;
      show();
    };
    // 鼠标在文档外释放 / 窗口失焦时兼底复位标志，避免 pointerDown 卡在 true。
    const onWindowBlur = () => {
      pointerDown = false;
    };
    const onScroll = () => setAnchor((prev) => (prev ? getActiveSelection() : prev));
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      clearTimer();
      dismissedRef.current = getActiveSelection()?.text ?? null;
      setAnchor(null);
    };

    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('mousedown', onMouseDown, true);
    // mouseup 用捕获相（与 mousedown 一致）：document 捕获早于任何子元素，页面在子元素
    // 上 stopPropagation 也不会拦住它，确保 pointerDown 能被清。
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('keyup', show);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('keydown', onKeyDown);

    return () => {
      clearTimer();
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('mouseup', onMouseUp, true);
      document.removeEventListener('keyup', show);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [enabled]);

  return anchor;
}

const gripStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  paddingInline: 2,
  color: 'var(--st-muted, #9aa0aa)',
  cursor: 'grab',
  touchAction: 'none',
};

function ToolButton({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    <button type="button" className="cebian-toolbar-button" data-tooltip={label} onClick={onClick}>
      {icon}
      {label}
    </button>
  );
}

/** 内置动作的图标（UI 关切，故留在内容脚本；自定义动作统一用魔杖图标）。 */
const BUILTIN_ICONS: Record<string, typeof Sparkles> = {
  explain: Sparkles,
  translate: Languages,
  summarize: ScrollText,
  quote: Quote,
  search: Search,
  chat: MessageSquare,
};

function actionIcon(id: string) {
  const Icon = Object.hasOwn(BUILTIN_ICONS, id) ? BUILTIN_ICONS[id] : Wand2;
  return <Icon />;
}

/**
 * SelectionToolbar — 划词工具条：选中文本时锚定在选区附近，提供复制 + 一组可配置动作
 * （内置解释 / 翻译 / 总结，加用户自定义动作），左侧把手可拖拽移动。
 * 受 `pageInteractionSettings`（总开关 + 页面生效范围）与 `pageActionsConfig`（动作启停 /
 * 改名 / 页面范围 / 排序）实时控制。点动作后展开内联结果卡（ResultCard）。
 */
export function SelectionToolbar() {
  const [stored] = useStorageItem(pageInteractionSettings, undefined);
  const [storedActions] = useStorageItem(pageActionsConfig, undefined);
  const isDark = useIsDark();
  const preset = useThemePreset();
  const settings = resolvePageInteractionSettings(stored);
  const url = useCurrentUrl();
  const appearance = useChatAppearance();

  // 不在生效范围时连选区监听一起停掉（enabled=false 会清空锚点），不只是不渲染。
  // 工具条整条不渲染，故动作各自的范围天然是在这之内再收窄。
  const enabled =
    settings.showSelectionToolbar && matchesPageScope(url, settings.toolbarPages);
  const actions = useMemo(
    () => visibleToolbarActions(resolvePageActionsConfig(storedActions), url),
    [storedActions, url],
  );
  const anchor = useSelectionAnchor(enabled);
  const barRef = useRef<HTMLDivElement>(null);
  const [computed, setComputed] = useState<Position | null>(null);
  const [dragPos, setDragPos] = useState<Position | null>(null);
  const [copied, setCopied] = useState(false);
  const [favorite, setFavorite] = useState<{ url: string; text: string; status: 'saving' | 'saved' | 'failed' }>();
  useEffect(() => {
    if (favorite?.status !== 'saved') return;
    const timer = window.setTimeout(() => setFavorite(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [favorite]);
  const [engineError, setEngineError] = useState<'disabled' | 'failed'>();
  // 当前打开的结果卡（解释 / 翻译 / 总结）；非 null 时展示卡片、隐藏工具条。
  // text / context / lines 在点击时捕获，卡片独立于后续选区变化。
  const [action, setAction] = useState<{
    id: PageActionId;
    quoteRequestId?: string;
    label: string;
    text: string;
    /** 点击那刻的页面侧模板变量（context / page_url / page_title）。 */
    vars: Record<string, string>;
    lines: SelectionLines;
  } | null>(null);
  const quoting = useRef(false);
  // 拖拽 / 复制反馈的清理句柄：组件卸载（含拖拽中途）时统一收尾，避免残留监听 / 定时器。
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  // 工具条被关掉 / 移出生效范围时，关掉已打开的结果卡：留着它会继续跑流式请求，
  // 也让「工具条不在范围就整条不渲染」这个约定不成立。卸载 ResultCard 即断端口取消。
  useEffect(() => {
    if (!enabled) setAction(null);
  }, [enabled]);

  // 当前动作因 URL 变化不再命中自己的页面范围（或被删 / 被关）时，同样关掉卡片。
  useEffect(() => {
    setAction((prev) => (prev && !actions.some((a) => a.id === prev.id) ? null : prev));
  }, [actions]);

  // 新选区（文本变化）时重置拖拽位置，让工具条重新锚定选区。
  const selectionText = anchor?.text ?? null;
  useEffect(() => {
    setDragPos(null);
    setCopied(false);
    setEngineError(undefined);
  }, [selectionText]);

  // 锚定定位：测量工具条尺寸，按设置居中于选区首行上方或末行下方（放不下则翻到另一侧），
  // 并夹在视口内。依赖 toolbarPlacement，设置改了已显示的工具条也立即挪位置。
  const { toolbarPlacement } = settings;
  useLayoutEffect(() => {
    if (!anchor || !barRef.current) {
      setComputed(null);
      return;
    }
    const el = barRef.current;
    const position = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const leftFor = (rect: DOMRect) =>
        Math.max(GAP, Math.min(rect.left + rect.width / 2 - w / 2, vw - w - GAP));
      const above = { left: leftFor(anchor.first), top: anchor.first.top - h - GAP };
      const below = { left: leftFor(anchor.last), top: anchor.last.bottom + GAP };
      const fitsAbove = above.top >= GAP;
      const fitsBelow = below.top <= vh - h - GAP;
      // 首选一侧放得下就用它，否则翻到另一侧；两侧都放不下时落在另一侧并夹进视口。
      const pos =
        toolbarPlacement === 'below' ? (fitsBelow ? below : above) : fitsAbove ? above : below;
      setComputed({ left: pos.left, top: Math.max(GAP, Math.min(pos.top, vh - h - GAP)) });
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(el);
    return () => observer.disconnect();
  }, [anchor, toolbarPlacement, action, enabled]);

  const showToolbar = enabled && !action && Boolean(anchor);
  useEffect(() => {
    const bar = barRef.current;
    if (!showToolbar || !bar) return;
    const scope = new AbortController();
    setupToolbarTooltips(bar, bar, scope.signal);
    return () => scope.abort();
  }, [showToolbar]);

  const startDrag = useCallback(
    (e: ReactPointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragCleanupRef.current?.();
      const base = dragPos ?? computed;
      if (!base) return;
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      const el = e.currentTarget as HTMLElement;
      try {
        el.setPointerCapture(pointerId);
      } catch {
        // 某些环境下 setPointerCapture 可能抛（指针已释放），不影响 window 级拖拽监听
      }
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const bar = barRef.current;
        const maxLeft = Math.max(GAP, window.innerWidth - (bar?.offsetWidth ?? 0) - GAP);
        const maxTop = Math.max(GAP, window.innerHeight - (bar?.offsetHeight ?? 0) - GAP);
        setDragPos({
          left: Math.min(maxLeft, Math.max(GAP, base.left + (ev.clientX - startX))),
          top: Math.min(maxTop, Math.max(GAP, base.top + (ev.clientY - startY))),
        });
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        window.removeEventListener('blur', cleanup);
        el.removeEventListener('lostpointercapture', onLostCapture);
        dragCleanupRef.current = null;
      };
      const onEnd = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
      };
      const onLostCapture = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        queueMicrotask(() => {
          if (dragCleanupRef.current === cleanup) cleanup();
        });
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
      window.addEventListener('blur', cleanup);
      el.addEventListener('lostpointercapture', onLostCapture);
      dragCleanupRef.current = cleanup;
    },
    [dragPos, computed],
  );

  const handleCopy = useCallback(() => {
    if (!anchor) return;
    void copyText(anchor.text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1400);
    });
  }, [anchor]);

  const startAction = useCallback(
    (id: PageActionId, label: string) => {
      if (!anchor) return;
      if (id === 'search') {
        setEngineError(undefined);
        void pageInteractionSettings.getValue().then(async (value) => {
          if (resolvePageInteractionSettings(value).searchMode === 'engine') {
            const result = await openSearchEngine(anchor.text);
            if (result !== 'opened') setEngineError(result);
          } else {
            setAction({ id, label, text: anchor.text, vars: {}, lines: { first: anchor.first, last: anchor.last } });
          }
        }).catch(() => setEngineError('failed'));
        return;
      }
      if (id === 'quote') {
        if (quoting.current) return;
        quoting.current = true;
        const quoteRequestId = crypto.randomUUID();
        void quotePageSelection(anchor.text, quoteRequestId).then((ok) => {
          if (!ok) setAction({ id, label, quoteRequestId, text: anchor.text, vars: {}, lines: { first: anchor.first, last: anchor.last } });
        }).finally(() => { quoting.current = false; });
        return;
      }
      // 点击时选区仍在（onMouseDown preventDefault），此刻采集页面侧变量。
      setAction({
        id,
        label,
        text: anchor.text,
        vars: gatherPageVars(),
        lines: { first: anchor.first, last: anchor.last },
      });
    },
    [anchor],
  );

  // 不在生效范围时整条都不渲染——包括已打开的结果卡。放在所有 hooks 之后，
  // 与下面清空 action 的 effect 一起保证卡片不会在范围外残留、后台流式也随卸载取消。
  if (!enabled) return null;

  // 结果卡打开时只展示卡片（隐藏工具条）；关闭后若选区仍在则工具条重现。
  if (action) {
    if (action.id === 'chat') return <SelectionChatCard text={action.text} lines={action.lines}
      copyText={copyText} onClose={() => setAction(null)} />;
    return (
      <ResultCard
        copyText={copyText}
        actionId={action.id}
        quoteRequestId={action.quoteRequestId}
        title={action.label}
        text={action.text}
        vars={action.vars}
        lines={action.lines}
        onClose={() => setAction(null)}
      />
    );
  }

  if (!anchor) return null;

  const favoriteStatus = favorite?.url === url && favorite.text === anchor.text ? favorite.status : undefined;
  async function saveFavorite() {
    if (!anchor || favoriteStatus === 'saving') return;
    const selection = { url, text: anchor.text };
    setFavorite({ ...selection, status: 'saving' });
    let markdown: string | undefined;
    try {
      if (anchor.range?.toString() === anchor.text && document.body) markdown = selectionToMarkdown(anchor.range, document.body, true);
    } catch {
      // 使用原始选中文本。
    }
    let saved = false;
    try {
      saved = await favoritePageSelection(anchor.text, document.title, markdown);
    } catch {
      // 页面切换或扩展重载时也通过工具条提示保存失败。
    }
    setFavorite(current => current?.url === selection.url && current.text === selection.text
      ? { ...selection, status: saved ? 'saved' : 'failed' } : current);
  }

  const pos = dragPos ?? computed;
  const style: CSSProperties = {
    ...(appearance && chatAppearanceStyle(appearance)),
    zIndex: 2147483647,
    pointerEvents: 'auto',
    left: pos?.left ?? 0,
    top: pos?.top ?? 0,
    // 首帧尚未测量出位置时先隐藏，避免闪到 (0,0)。
    visibility: pos ? 'visible' : 'hidden',
  };

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t('chat.selectionActions')}
      className="cebian-selection-toolbar"
      data-theme={isDark ? 'dark' : 'light'}
      data-theme-preset={preset}
      lang={getDisplayLanguage()}
      style={style}
      // 按下工具条不清空页面选区（保住已选文本给解释 / 翻译用）。
      onMouseDown={(e) => e.preventDefault()}
    >
      <div style={gripStyle} onPointerDown={startDrag} title="">
        <GripVertical size={14} />
      </div>
      <ToolButton
        icon={copied ? <Check /> : <Copy />}
        label={copied ? t('common.copied') : t('common.copy')}
        onClick={handleCopy}
      />
      <div className="cebian-toolbar-separator" aria-hidden="true" />
      {actions.map((a) => (
        <ToolButton
          key={a.id}
          icon={actionIcon(a.id)}
          label={a.label}
          onClick={(event) => { if (event.nativeEvent.isTrusted) startAction(a.id, a.label); }}
        />
      ))}
      <ToolButton icon={favoriteStatus === 'saved' ? <Check /> : <Bookmark />}
        label={t(favoriteStatus === 'saved' ? 'vfs.library.saved' : 'vfs.library.favorite')}
        onClick={event => { if (event.nativeEvent.isTrusted) void saveFavorite(); }} />
      {favoriteStatus === 'failed' && <span role="alert">{t('vfs.library.actionFailed')}</span>}
      {engineError && <span role="alert">{engineError === 'disabled'
        ? t('settings.chat.search.allDisabled') : t('errors.openTabFailed')}</span>}
    </div>
  );
}
