/**
 * SelectionToolbar — VFS 文件内容区的划词工具条。
 *
 * 与网页版同一套动作与配置（pageInteractionSettings / pageActionsConfig）：复制 +
 * 解释 / 翻译 / 总结 / 引用 / 搜索 / 对话 + 收藏。选区必须完整落在带
 * `data-quote-source` 的文件内容块内（目录 / 页头 / 终端不标记，故不弹）。
 * 引用 / 对话 / 收藏携带 VFS 文件路径上下文；HTML 沙箱内的划词由沙箱中继交付。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { Bookmark, Check, Copy, GripVertical, Languages, MessageSquare, Quote, ScrollText, Search, Sparkles, Wand2 } from 'lucide-react';
import { toast } from 'sonner';
import { favoritePageSelection, openSearchEngine, quotePageSelection } from '@/lib/page-actions/channel';
import { visibleToolbarActions } from '@/lib/page-actions/actions';
import { matchesPageScope } from '@/lib/page-actions/match';
import type { PageActionId } from '@/lib/page-actions/types';
import { pageActionsConfig, pageInteractionSettings, resolvePageActionsConfig, resolvePageInteractionSettings } from '@/lib/persistence/storage';
import { useStorageItem } from '@/hooks/useStorageItem';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { useToolbarDrag } from '@/hooks/useToolbarDrag';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { copyText } from '@/lib/ui/clipboard';
import { selectionToMarkdown } from '@/lib/ui/selection-markdown';
import { windowAroundSelection } from '@/lib/ui/selection-context';
import { setupToolbarTooltips } from '@/lib/ui/toolbar-tooltip.js';
import { clampToViewport } from '@/lib/ui/viewport-clamp';
import { truncate } from '@/lib/utils';
import { t } from '@/lib/i18n';
import type { PreviewRect } from '@/lib/ui/vfs-preview-protocol';
import { ResultCard, SelectionChatCard, type SelectionLines } from '@/components/chat/SelectionActionCard';

/** 选区锚点：文本 + 所在内容块 + 首末行视口矩形。 */
interface SelectionAnchor extends SelectionLines {
  text: string;
  range?: Range;
  block?: Element;
}

const GAP = 8;
const MAX_CONTEXT = 800;

const gripStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  paddingInline: 2,
  color: 'var(--st-muted, #9aa0aa)',
  cursor: 'grab',
  touchAction: 'none',
};

/** 内置动作图标（与网页版一致；自定义动作统一魔杖）。 */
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

/** 选区完整落在同一内容块内才算数（跨块 / 目录 / 工具栏划词不弹）。 */
function anchorFromSelection(root: HTMLElement | null): SelectionAnchor | null {
  const selection = window.getSelection();
  if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const blockAt = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('[data-quote-source]');
  const block = blockAt(range.startContainer);
  const text = selection.toString();
  if (!block || !root.contains(block) || block !== blockAt(range.endContainer) || !text.trim()) return null;
  const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0);
  const fallback = range.getBoundingClientRect();
  return {
    text,
    range: range.cloneRange(),
    block,
    first: rects[0] ?? fallback,
    last: rects[rects.length - 1] ?? fallback,
  };
}

/** 沙箱中继矩形的兜底 DOMRect（linkedom 等环境没有 DOMRect 构造器）。 */
function toDomRect(rect: PreviewRect): DOMRect {
  if (typeof DOMRect === 'function') return new DOMRect(rect.left, rect.top, rect.width, rect.height);
  return {
    x: rect.left, y: rect.top, left: rect.left, top: rect.top,
    width: rect.width, height: rect.height, right: rect.left + rect.width, bottom: rect.top + rect.height,
    toJSON: () => ({}),
  } as DOMRect;
}

function ToolButton({ icon, label, onClick }: {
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

interface SelectionToolbarProps {
  /** 文件内容区的滚动容器（main）；选区监听与内容块判定都以它为根。 */
  root: RefObject<HTMLElement | null>;
  /** 当前 VFS 文件路径；目录 / 附件快照 / 错误态为 undefined（整条不渲染）。 */
  path?: string;
  /** 内容区当前是否为 HTML 预览（其划词走沙箱中继，宿主选区监听停用避免双弹）。 */
  htmlPreview?: boolean;
  /** HTML 预览沙箱中继来的选区（宿主视口坐标）；null 收起。 */
  previewSelection?: { text: string; first: PreviewRect; last: PreviewRect } | null;
}

function SelectionToolbar({ root, path, htmlPreview, previewSelection }: SelectionToolbarProps) {
  const [stored] = useStorageItem(pageInteractionSettings, undefined);
  const [storedActions] = useStorageItem(pageActionsConfig, undefined);
  const appearance = useChatAppearance();
  const settings = resolvePageInteractionSettings(stored);
  const url = location.href;
  const enabled = Boolean(path) && settings.showSelectionToolbar && matchesPageScope(url, settings.toolbarPages);
  const actions = useMemo(
    () => visibleToolbarActions(resolvePageActionsConfig(storedActions), url),
    [storedActions, url],
  );
  const fileName = path ? path.split('/').pop() || path : '';

  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const dragPosRef = useRef<{ left: number; top: number } | null>(null);
  const draggingRef = useRef<boolean>(false);
  const { startDrag, dragCleanupRef } = useToolbarDrag({
    barRef,
    dragPosRef,
    draggingRef,
    gap: GAP,
    basePosition: () => position,
    onMove: setPosition,
  });
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [favorite, setFavorite] = useState<{ text: string; status: 'saving' | 'saved' | 'failed' }>();
  const quotingRef = useRef(false);
  const [card, setCard] = useState<{
    id: PageActionId;
    label: string;
    text: string;
    vars: Record<string, string>;
    lines: SelectionLines;
    quoteRequestId?: string;
  } | null>(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);

  useEffect(() => {
    if (favorite?.status !== 'saved') return;
    const timer = setTimeout(() => setFavorite(undefined), 1600);
    return () => clearTimeout(timer);
  }, [favorite]);

  // 文件切换 / 工具条被关时收起卡片与选区（卡片卸载即断流式端口）。
  useEffect(() => {
    setAnchor(null);
    setCard(null);
    setFavorite(undefined);
  }, [path, enabled]);

  // HTML 预览的沙箱选区中继：矩形已在 HtmlPreview 换算成宿主视口坐标。
  useEffect(() => {
    if (!enabled || !htmlPreview) return;
    dragCleanupRef.current?.();
    dragPosRef.current = null;
    setCopied(false);
    if (!previewSelection) {
      setAnchor(null);
      return;
    }
    setAnchor({
      text: previewSelection.text,
      first: toDomRect(previewSelection.first),
      last: toDomRect(previewSelection.last),
    });
  }, [previewSelection, enabled, htmlPreview]);

  useEffect(() => {
    setCard(prev => (prev && !actions.some(action => action.id === prev.id) ? null : prev));
  }, [actions]);

  // 选区监听：pointerup / keyup 结算，selectionchange 折叠即收起，Escape 忽略当前选区。
  // HTML 预览时停用（沙箱中继负责），避免两套监听对同一划词各弹一条。
  useEffect(() => {
    if (!enabled || htmlPreview) {
      setAnchor(null);
      return;
    }
    const dismissedRef = { text: null as string | null };
    const resetDrag = () => {
      dragCleanupRef.current?.();
      dragPosRef.current = null;
    };
    const show = () => {
      if (draggingRef.current) return;
      const next = anchorFromSelection(root.current);
      if (next && next.text === dismissedRef.text) {
        setAnchor(null);
        return;
      }
      dismissedRef.text = null;
      if (!next) resetDrag();
      setAnchor(next);
      setCopied(false);
    };
    const dismiss = () => {
      resetDrag();
      setAnchor(null);
    };
    const onSelectionChange = () => {
      if (window.getSelection()?.isCollapsed) dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      dismissedRef.text = anchorFromSelection(root.current)?.text ?? null;
      dismiss();
      setCard(null);
    };
    const onScroll = () => setAnchor(prev => (prev ? anchorFromSelection(root.current) : prev));
    document.addEventListener('pointerup', show);
    document.addEventListener('keyup', show);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('pointerup', show);
      document.removeEventListener('keyup', show);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [enabled, htmlPreview, root]);

  // 锚定定位：居中于选区首行上方（放不下翻到末行下方），夹在视口内；拖拽位优先。
  const { toolbarPlacement } = settings;
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!anchor || !bar) {
      setPosition(null);
      return;
    }
    const place = () => {
      const width = bar.offsetWidth;
      const height = bar.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const custom = dragPosRef.current;
      if (custom) {
        setPosition({
          left: clampToViewport(custom.left, width, vw, GAP),
          top: clampToViewport(custom.top, height, vh, GAP),
        });
        return;
      }
      const leftFor = (rect: DOMRect) => clampToViewport(rect.left + rect.width / 2 - width / 2, width, vw, GAP);
      const above = { left: leftFor(anchor.first), top: anchor.first.top - height - GAP };
      const below = { left: leftFor(anchor.last), top: anchor.last.bottom + GAP };
      const fitsAbove = above.top >= GAP;
      const fitsBelow = below.top <= vh - height - GAP;
      const pos = toolbarPlacement === 'below' ? (fitsBelow ? below : above) : fitsAbove ? above : below;
      setPosition({ left: pos.left, top: clampToViewport(pos.top, height, vh, GAP) });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(bar);
    // 视口变化（窗口缩放 / 侧栏开合）时重排：沙箱中继锚点不随 resize 刷新，
    // 不重排会沿用旧视口坐标，窄窗下右侧按钮被裁掉点不到。
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchor, toolbarPlacement, card]);

  const showBar = enabled && !card && Boolean(anchor);
  useEffect(() => {
    const bar = barRef.current;
    if (!showBar || !bar) return;
    const scope = new AbortController();
    setupToolbarTooltips(bar, bar, scope.signal);
    return () => scope.abort();
  }, [showBar]);

  const handleCopy = useCallback(() => {
    if (!anchor) return;
    void copyText(anchor.text).then(ok => {
      if (!ok) return;
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1400);
    });
  }, [anchor]);

  const startAction = useCallback((id: PageActionId, label: string) => {
    if (!anchor || !path) return;
    const lines = { first: anchor.first, last: anchor.last };
    if (id === 'search') {
      void pageInteractionSettings.getValue().then(async value => {
        if (resolvePageInteractionSettings(value).searchMode === 'engine') {
          const result = await openSearchEngine(anchor.text);
          if (result !== 'opened') {
            toast.error(t(result === 'disabled' ? 'settings.chat.search.allDisabled' : 'errors.openTabFailed'));
          }
        } else {
          setCard({ id, label, text: anchor.text, vars: {}, lines });
        }
      }).catch(() => toast.error(t('errors.openTabFailed')));
      return;
    }
    if (id === 'quote') {
      if (quotingRef.current) return;
      quotingRef.current = true;
      const quoteRequestId = crypto.randomUUID();
      void quotePageSelection(anchor.text, quoteRequestId, false, { title: fileName, path })
        .then(ok => {
          // 投递失败（侧边栏打不开等）就地展示重试卡，与网页版一致。
          if (!ok) setCard({ id, label, quoteRequestId, text: anchor.text, vars: {}, lines });
        })
        .finally(() => { quotingRef.current = false; });
      return;
    }
    const surrounding = anchor.block && anchor.range ? windowAroundSelection(anchor.block, anchor.range) : '';
    const context = truncate([`VFS file: ${path}`, surrounding].filter(Boolean).join('\n'), MAX_CONTEXT);
    setCard({
      id,
      label,
      text: anchor.text,
      vars: { context, page_url: url, page_title: fileName },
      lines,
    });
  }, [anchor, path, fileName, url]);

  const saveFavorite = useCallback(() => {
    if (!anchor || !path || favorite?.status === 'saving') return;
    const text = anchor.text;
    setFavorite({ text, status: 'saving' });
    let markdown: string | undefined;
    try {
      if (anchor.range && anchor.block) markdown = selectionToMarkdown(anchor.range, anchor.block, true);
    } catch {
      // 转换失败仍可收藏原始文本。
    }
    void favoritePageSelection(text, fileName, markdown, path)
      .then(saved => setFavorite(current => current?.text === text
        ? { text, status: saved ? 'saved' : 'failed' } : current))
      .catch(() => setFavorite(current => current?.text === text ? { text, status: 'failed' } : current));
  }, [anchor, path, fileName, favorite]);

  if (!enabled) return null;

  if (card) {
    if (card.id === 'chat') {
      return <SelectionChatCard text={card.text} lines={card.lines} copyText={copyText}
        source={path ? { title: fileName, path } : undefined} onClose={() => setCard(null)} />;
    }
    return <ResultCard copyText={copyText} actionId={card.id} quoteRequestId={card.quoteRequestId}
      title={card.label} text={card.text} vars={card.vars} lines={card.lines} onClose={() => setCard(null)} />;
  }

  if (!anchor) return null;

  const favoriteStatus = favorite?.text === anchor.text ? favorite.status : undefined;
  const style: CSSProperties = {
    ...(appearance && chatAppearanceStyle(appearance)),
    zIndex: 60,
    left: position?.left ?? 0,
    top: position?.top ?? 0,
    // 首帧尚未测量出位置时先隐藏，避免闪到 (0,0)。
    visibility: position ? 'visible' : 'hidden',
  };

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t('chat.selectionActions')}
      className="cebian-selection-toolbar z-50"
      style={style}
      // 按下工具条不清空选区（保住已选文本给动作与收藏用）。
      onMouseDown={event => event.preventDefault()}
      onPointerUp={event => event.stopPropagation()}
    >
      <div style={gripStyle} onPointerDown={startDrag} aria-hidden="true">
        <GripVertical size={14} />
      </div>
      <ToolButton
        icon={copied ? <Check /> : <Copy />}
        label={copied ? t('common.copied') : t('common.copy')}
        onClick={handleCopy}
      />
      <div className="cebian-toolbar-separator" aria-hidden="true" />
      {actions.map(action => (
        <ToolButton
          key={action.id}
          icon={actionIcon(action.id)}
          label={action.label}
          onClick={event => { if (event.nativeEvent.isTrusted) startAction(action.id, action.label); }}
        />
      ))}
      <ToolButton
        icon={favoriteStatus === 'saved' ? <Check /> : <Bookmark />}
        label={t(favoriteStatus === 'saved' ? 'vfs.library.saved' : 'vfs.library.favorite')}
        onClick={event => { if (event.nativeEvent.isTrusted) saveFavorite(); }}
      />
      {favoriteStatus === 'failed' && <span role="alert">{t('vfs.library.actionFailed')}</span>}
    </div>
  );
}

export { SelectionToolbar };
