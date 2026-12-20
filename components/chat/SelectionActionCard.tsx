import { SelectionSourcePicker } from '@/components/common/SelectionSourcePicker';
import { label } from '@/lib/page-actions/ball-labels';
import type { SelectionSource } from '@/lib/page-actions/selection-translation';
import { selectionSource, translateLocally } from './selection-translation';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Copy, Check, Files, Loader2, Mic, RotateCcw, Send, X, PanelRight, Quote } from 'lucide-react';
import { Tooltip as TooltipPrimitive } from 'radix-ui';
import { clampToViewport } from '@/lib/ui/viewport-clamp';
import Markdown from 'react-markdown';
import type { Root, PhrasingContent } from 'mdast';
import { visit, SKIP } from 'unist-util-visit';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { useSelectionDictation } from '@/hooks/useSelectionDictation';
import { useIsDark } from '@/hooks/useIsDark';
import { useThemePreset } from '@/hooks/useThemePreset';
import { runPageAction, continueSelectionChat, continueInSidePanel, openSearchEngine, quotePageSelection } from '@/lib/page-actions/channel';
import { searchResultMarkdown } from '@/lib/page-actions/search-markdown';
import { NO_PAGE_ACTION_MODEL, PAGE_ACTION_MODEL_ACCESS_DENIED, SEARCH_BLOCKED, SEARCH_FAILED, SEARCH_NOT_CONFIGURED, SEARCH_NO_RESULTS, type PageActionId, type PageSearchSource, type VfsSelectionSource } from '@/lib/page-actions/types';
import { oneLine, truncate } from '@/lib/utils';
import { t } from '@/lib/i18n';
import type { ModelIdentity } from '@/lib/persistence/storage';

const GAP = 8;
const CARD_WIDTH = 360;
/** 卡片的最小可用高度：锚定位与 maxHeight 都按它保底，保证卡片至少这么高露在视口里。 */
const MIN_CARD_HEIGHT = 140;

type Status = 'streaming' | 'done' | 'error';

function pageActionErrorLabel(error?: string): string {
  switch (error) {
    case NO_PAGE_ACTION_MODEL: return t('pageActions.result.noModel');
    case PAGE_ACTION_MODEL_ACCESS_DENIED: return t('pageActions.result.modelAccessDenied');
    case SEARCH_NO_RESULTS: return t('pageActions.result.searchNoResults');
    case SEARCH_BLOCKED: return t('pageActions.result.searchBlocked');
    case SEARCH_NOT_CONFIGURED: return t('pageActions.result.searchNotConfigured');
    case SEARCH_FAILED: return t('pageActions.result.searchFailed');
    default: return t('pageActions.result.error');
  }
}

interface Position {
  left: number;
  top: number;
}

const cardStyle: CSSProperties = {
  position: 'fixed',
  zIndex: 2147483647,
  pointerEvents: 'auto',
  width: CARD_WIDTH,
  maxWidth: 'calc(100vw - 16px)',
  maxHeight: 'calc(100vh - 16px)',
  display: 'flex',
  flexDirection: 'column',
  background: 'var(--surface, #ffffff)',
  border: '1px solid var(--line, rgba(0, 0, 0, 0.08))',
  borderRadius: 12,
  boxShadow: 'var(--card-shadow, 0 8px 28px rgba(0, 0, 0, 0.18))',
  color: 'var(--ink, #1c1917)',
  font: "13px/1.55 system-ui, -apple-system, 'Segoe UI', sans-serif",
  overflow: 'hidden',
};

const headerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '8px 10px',
  borderBottom: '1px solid var(--line, rgba(0, 0, 0, 0.06))',
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--ink, #3a3d47)',
  cursor: 'move',
  userSelect: 'none',
  touchAction: 'none',
};

const bodyStyle: CSSProperties = {
  padding: '10px 12px',
  flex: '1 1 auto',
  minHeight: 0,
  overflowY: 'auto',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
};

// 后处理结果整段替换原文时的淡入（keyframes 在内容脚本的 Shadow DOM 样式里声明）。
const fadeInStyle: CSSProperties = {
  animation: 'cebian-fade-in 0.18s ease-out',
};

// 后处理失败的提示：展示已降级为原始输出，这行带上失败原因（可能折行）供用户排查。
const transformErrorStyle: CSSProperties = {
  marginTop: 8,
  paddingTop: 6,
  borderTop: '1px solid var(--line, rgba(0, 0, 0, 0.06))',
  color: 'var(--chat-muted, #57514c)',
  fontSize: 11,
};

const footerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  padding: 6,
  borderTop: '1px solid var(--line, rgba(0, 0, 0, 0.06))',
};

const iconBtnStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 5,
  padding: '5px 8px',
  border: 'none',
  borderRadius: 7,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
};

function HeaderIcon({ status }: { status: Status }) {
  if (status === 'streaming') {
    return <Loader2 size={14} style={{ animation: 'cebian-spin 1s linear infinite' }} />;
  }
  return null;
}

/**
 * 选区首行与末行的视口矩形（单行选区两者相同）。贴着选区放 UI 时，放上方对齐首行、
 * 放下方对齐末行，才不会盖住多行选区中间的文字。
 */
export interface SelectionLines {
  first: DOMRect;
  last: DOMRect;
}

const CHAT_WIDTH = 480;
const selectionChatCss = `
  .cebian-selection-chat { --surface: #fff; --ink: #1c1917; --line: #d6d3d1; --subtle: #f5f5f4;
    --chat-muted: #57514c; --accent: #e95a0e; --accent-fg: #fff; --send-bg: #e95a0e; --send-fg: #fff;
    --link-color: #255ed1; --err-color: #c82828; --tip-bg: #1c1917; --tip-fg: #fafaf9; --brand-bg: #fff;
    --card-shadow: 0 8px 28px rgb(0 0 0 / 16%); color-scheme: light; }
  .cebian-selection-chat[data-theme='dark'] { --surface: #22201e; --ink: #eeece9; --line: #3b3632; --subtle: #292624;
    --chat-muted: #b0a9a1; --accent: #eb7b34; --accent-fg: #1a0b02; --send-bg: #eb7b34; --send-fg: #1a0b02;
    --link-color: #6fa5ec; --err-color: #ec7772; --tip-bg: #eeece9; --tip-fg: #111010; --brand-bg: rgba(238,236,233,.90);
    --card-shadow: 0 10px 32px rgb(0 0 0 / 44%); color-scheme: dark; }
  .cebian-selection-chat[data-theme-preset='apple'] { --surface: #fff; --ink: #1d1d1f; --line: #d2d2d7; --subtle: #f0f0f3;
    --chat-muted: #515157; --accent: #1d1d1f; --accent-fg: #fff; --send-bg: #1d1d1f; --send-fg: #fff;
    --link-color: #28599c; --err-color: #c42e2e; --tip-bg: #1d1d1f; --tip-fg: #f5f5f7; --brand-bg: #fff; }
  .cebian-selection-chat[data-theme='dark'][data-theme-preset='apple'] { --surface: #1e1e21; --ink: #f5f5f7; --line: #323236; --subtle: #222226;
    --chat-muted: #aeaeb5; --accent: #e6e6eb; --accent-fg: #0c0c0e; --send-bg: #e6e6eb; --send-fg: #0c0c0e;
    --link-color: #7cb0e6; --err-color: #ea7373; --tip-bg: #f5f5f7; --tip-fg: #0c0c0e; --brand-bg: rgba(245,245,247,.90); }
  .cebian-selection-chat[data-theme-preset='parchment'] { --surface: #fdfbf5; --ink: #2f261d; --line: #d8ccb7; --subtle: #eee7d7;
    --chat-muted: #574b3d; --accent: #85512c; --accent-fg: #fdfaf4; --send-bg: #85512c; --send-fg: #fdfaf4;
    --link-color: #315b80; --err-color: #aa3a30; --tip-bg: #2f261d; --tip-fg: #fbf8f0; --brand-bg: #fdfbf5; }
  .cebian-selection-chat[data-theme='dark'][data-theme-preset='parchment'] { --surface: #2a231c; --ink: #e9dfd1; --line: #3d332a; --subtle: #332a22;
    --chat-muted: #b6a897; --accent: #c99460; --accent-fg: #1b130c; --send-bg: #c99460; --send-fg: #1b130c;
    --link-color: #8ab0cc; --err-color: #e27f74; --tip-bg: #e9dfd1; --tip-fg: #17130f; --brand-bg: rgba(233,223,209,.88); }
  .cebian-selection-chat[data-theme-preset='frosted'] { --surface: rgba(244,246,249,.90); --ink: #171c24; --line: rgba(98,108,124,.25); --subtle: rgba(223,228,235,.72);
    --chat-muted: #3f4856; --accent: #33485f; --accent-fg: #f7f9fc; --send-bg: #33485f; --send-fg: #f7f9fc;
    --link-color: #2b4eb0; --err-color: #bd3336; --tip-bg: #171c24; --tip-fg: #f5f7fa; --brand-bg: rgba(255,255,255,.92);
    --card-shadow: inset 0 1px 0 rgba(255,255,255,.72), 0 10px 28px rgb(15 23 42 / 15%); --picker-blur: blur(22px) saturate(145%);
    backdrop-filter: blur(22px) saturate(145%); -webkit-backdrop-filter: blur(22px) saturate(145%); }
  .cebian-selection-chat[data-theme='dark'][data-theme-preset='frosted'] { --surface: rgba(24,29,37,.90); --ink: #eef2f7; --line: rgba(255,255,255,.16); --subtle: rgba(39,46,57,.72);
    --chat-muted: #b0bccb; --accent: #a1b8d1; --accent-fg: #0e141c; --send-bg: #a1b8d1; --send-fg: #0e141c;
    --link-color: #829ff2; --err-color: #ec7a7a; --tip-bg: #eef2f7; --tip-fg: #101318; --brand-bg: rgba(238,242,247,.90);
    --card-shadow: inset 0 1px 0 rgba(255,255,255,.14), 0 12px 32px rgb(0 0 0 / 44%); }
  .cebian-selection-chat[data-theme-preset='slate'] { --surface: #fbfdff; --ink: #1b2633; --line: #cdd9e5; --subtle: #eaf0f6;
    --chat-muted: #445364; --accent: #3a5773; --accent-fg: #fff; --send-bg: #3a5773; --send-fg: #fff;
    --link-color: #2d50b2; --err-color: #bc383f; --tip-bg: #1b2633; --tip-fg: #f5f8fb; --brand-bg: #fff; }
  .cebian-selection-chat[data-theme='dark'][data-theme-preset='slate'] { --surface: #1c2530; --ink: #e4ebf2; --line: #2b3849; --subtle: #24303f;
    --chat-muted: #a1b2c4; --accent: #8daac7; --accent-fg: #0d141d; --send-bg: #8daac7; --send-fg: #0d141d;
    --link-color: #82a0f2; --err-color: #e67d83; --tip-bg: #e4ebf2; --tip-fg: #0e1319; --brand-bg: rgba(228,235,242,.90); }
  .cebian-selection-chat[data-theme-preset='sage'] { --surface: #fafcfa; --ink: #1d2721; --line: #cddad0; --subtle: #eaf0eb;
    --chat-muted: #445449; --accent: #486653; --accent-fg: #fff; --send-bg: #486653; --send-fg: #fff;
    --link-color: #2a5c8f; --err-color: #b53b3b; --tip-bg: #1d2721; --tip-fg: #f5f8f5; --brand-bg: #fff; }
  .cebian-selection-chat[data-theme='dark'][data-theme-preset='sage'] { --surface: #1e2722; --ink: #e4ece6; --line: #2c3a32; --subtle: #243029;
    --chat-muted: #a3b4a9; --accent: #96b59f; --accent-fg: #0d1611; --send-bg: #96b59f; --send-fg: #0d1611;
    --link-color: #78b0e2; --err-color: #e27f7b; --tip-bg: #e4ece6; --tip-fg: #0f1411; --brand-bg: rgba(228,236,230,.90); }
  .cebian-selection-chat.sidebar { --surface: var(--popover); --ink: var(--popover-foreground);
    --line: var(--border); --subtle: var(--muted); --chat-muted: var(--muted-foreground);
    --accent: var(--primary); --accent-fg: var(--primary-foreground);
    --send-bg: var(--primary); --send-fg: var(--primary-foreground);
    --link-color: var(--info); --err-color: var(--destructive);
    --tip-bg: var(--inverse); --tip-fg: var(--inverse-foreground);
    --brand-bg: var(--card); color-scheme: inherit; }
  [data-theme='dark'] .cebian-selection-chat.sidebar { --subtle: var(--sidebar-accent); --brand-bg: color-mix(in srgb, var(--foreground) 90%, transparent); --card-shadow: 0 10px 32px rgb(0 0 0 / 44%); }
  [data-theme-preset='frosted'] .cebian-selection-chat.sidebar { --picker-blur: blur(var(--surface-blur)) saturate(145%);
    --card-shadow: inset 0 1px 0 var(--glass-rim), 0 10px 28px rgb(15 23 42 / 16%);
    backdrop-filter: blur(var(--surface-blur)) saturate(145%); -webkit-backdrop-filter: blur(var(--surface-blur)) saturate(145%); }
  [data-theme='dark'][data-theme-preset='frosted'] .cebian-selection-chat.sidebar {
    --card-shadow: inset 0 1px 0 var(--glass-rim), 0 12px 32px rgb(0 0 0 / 44%); }
  @media (prefers-reduced-transparency: reduce) {
    .cebian-selection-chat[data-theme-preset='frosted'],
    [data-theme-preset='frosted'] .cebian-selection-chat.sidebar { --picker-blur: none; backdrop-filter: none; -webkit-backdrop-filter: none; }
    .cebian-selection-chat[data-theme-preset='frosted'] { --surface: #f1f3f6; --subtle: #dfe4eb; --card-shadow: 0 8px 28px rgb(0 0 0 / 16%); }
    .cebian-selection-chat[data-theme='dark'][data-theme-preset='frosted'] { --surface: #1d222c; --subtle: #262d39; --card-shadow: 0 10px 32px rgb(0 0 0 / 44%); }
  }
  .cebian-selection-chat :is(button,a) { cursor: pointer; }
  .cebian-selection-chat :is(blockquote,[data-selection-chat-reply],textarea) { cursor: text; }
  .cebian-selection-chat .selection-chat-icon { position: relative; display: inline-grid; place-items: center;
    width: 30px; height: 30px; border: 0; border-radius: 8px; padding: 0; background: transparent;
    color: var(--chat-muted); cursor: pointer; }
  .cebian-selection-chat .selection-chat-icon:hover { background: var(--subtle); color: var(--ink); }
  .cebian-selection-chat .selection-chat-icon:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .cebian-selection-chat .selection-chat-send { background: var(--send-bg); color: var(--send-fg); }
  .cebian-selection-chat .selection-chat-send:not(:disabled):hover { background: color-mix(in srgb, var(--send-bg) 88%, var(--send-fg)); color: var(--send-fg); }
  .cebian-selection-chat .selection-chat-icon:disabled { opacity: .35; cursor: default; }
  .cebian-selection-chat .selection-chat-tooltip { padding: 5px 9px; border-radius: 6px; white-space: nowrap;
    pointer-events: none; background: var(--tip-bg); color: var(--tip-fg); font: 12px/1.4 system-ui, sans-serif; }
  .cebian-selection-chat .selection-chat-tooltip svg { fill: var(--tip-bg); }
  .cebian-selection-chat .selection-chat-icon[aria-pressed="true"] { color: var(--accent); background: var(--subtle); }
  .cebian-selection-chat .selection-chat-icon[aria-pressed="true"] svg { animation: selection-chat-pulse 1.5s ease-in-out infinite; }
  @keyframes selection-chat-pulse { 50% { opacity: .55; } }
  .cebian-selection-chat .selection-chat-composer:focus-within { border-color: var(--accent) !important; }
  .cebian-selection-chat .selection-chat-markdown { overflow-wrap: anywhere; white-space: normal; }
  .cebian-selection-chat .selection-chat-markdown :is(p,ul,ol,pre,table,blockquote) { margin: 0 0 .75em; }
  .cebian-selection-chat .selection-chat-markdown :is(h1,h2,h3,h4,h5,h6) { font-weight: 650; margin: .8em 0 .35em; line-height: 1.3; }
  .cebian-selection-chat .selection-chat-markdown h1 { font-size: 1.35em; }
  .cebian-selection-chat .selection-chat-markdown h2 { font-size: 1.2em; }
  .cebian-selection-chat .selection-chat-markdown :is(ul,ol) { padding-inline-start: 1.6em; }
  .cebian-selection-chat .selection-chat-markdown ul { list-style: disc; }
  .cebian-selection-chat .selection-chat-markdown ol { list-style: decimal; }
  .cebian-selection-chat .selection-chat-markdown a { color: var(--link-color); text-decoration: underline; }
  .cebian-selection-chat .selection-chat-markdown pre { overflow: auto; border-radius: 8px; padding: 10px; background: var(--subtle); }
  .cebian-selection-chat .selection-chat-markdown :not(pre) > code { background: var(--subtle); border-radius: 4px; padding: 1px 4px; }
  .cebian-selection-chat .selection-chat-markdown :is(td,th) { border: 1px solid var(--line); padding: 4px 8px; }
  .cebian-selection-chat .selection-chat-markdown th { background: var(--subtle); }
`;
const selectionMarkdownComponents: React.ComponentProps<typeof Markdown>['components'] = {
  a: ({ href, children }) => /^https?:\/\//i.test(href ?? '')
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ children }) => <div style={{ overflowX: 'auto' }}><table>{children}</table></div>,
};

function remarkSearchCitations(sources: PageSearchSource[]) {
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (node.type === 'link' || node.type === 'linkReference') return SKIP;
      if (node.type !== 'text' || !parent || index === undefined) return;
      const parts = node.value.split(/(\[\d+\])/g);
      if (parts.length === 1) return;
      const children: PhrasingContent[] = parts.filter(Boolean).map((value) => {
        const source = /^\[\d+\]$/.test(value) && sources[Number(value.slice(1, -1)) - 1];
        const text = { type: 'text' as const, value };
        return source ? { type: 'link', url: source.url, title: source.title, children: [text] } : text;
      });
      parent.children.splice(index, 1, ...children);
      return index + children.length;
    });
  };
}

function SelectionActionIcon({ tooltip, container, ...button }: ComponentPropsWithoutRef<'button'> & {
  tooltip: string;
  container: HTMLDivElement | null;
}) {
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild><button className="selection-chat-icon" {...button} /></TooltipPrimitive.Trigger>
      {container && !button.disabled && <TooltipPrimitive.Portal container={container}>
        <TooltipPrimitive.Content className="selection-chat-tooltip" side="top" align="center" sideOffset={3}
          collisionPadding={4} hideWhenDetached>
          {tooltip}
          <TooltipPrimitive.Arrow width={10} height={5} />
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>}
    </TooltipPrimitive.Root>
  );
}

export function SelectionChatCard({ text, lines, onClose, copyText, inSidebar, model, source }: Pick<
  ResultCardProps, 'text' | 'lines' | 'onClose' | 'copyText' | 'inSidebar'
> & { model?: ModelIdentity | null; source?: VfsSelectionSource }) {
  const isDark = useIsDark();
  const preset = useThemePreset();
  const [sessionId] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0')).join(''));
  const [draft, setDraft] = useState('');
  const [turns, setTurns] = useState<{ instruction: string; answer: string; errorLabel?: string }[]>([]);
  const [handoff, setHandoff] = useState<'idle' | 'opening' | 'failed'>('idle');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string>();
  const [tooltipContainer, setTooltipContainer] = useState<HTMLDivElement | null>(null);
  const dictation = useSelectionDictation(draft, setDraft, model, Boolean(inSidebar));
  const cancel = useRef<(() => void) | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [dragPosition, setDragPosition] = useState<Position>();
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  useEffect(() => {
    input.current?.focus();
    return () => { cancel.current?.(); };
  }, []);
  useLayoutEffect(() => {
    const element = transcript.current;
    if (element && busy) element.scrollTop = element.scrollHeight;
  }, [turns, busy]);
  const send = (retry = false) => {
    const previousTurn = retry ? turns.at(-1) : undefined;
    const instruction = retry ? previousTurn?.instruction : draft.trim();
    if (handoff === 'opening' || !instruction || cancel.current || dictation.active) return;
    setHandoff('idle');
    if (!retry) {
      dictation.discardPolish();
      setDraft('');
    }
    setCopied(undefined);
    setBusy(true);
    setTurns((previous) => [...(retry ? previous.slice(0, -1) : previous), { instruction, answer: '' }]);
    const updateTurn = (update: (turn: typeof turns[number]) => typeof turns[number]) =>
      setTurns((previous) => [...previous.slice(0, -1), update(previous[previous.length - 1])]);
    const finish = () => {
      cancel.current = null;
      setBusy(false);
    };
    const fail = (message?: string) => {
      const errorLabel = pageActionErrorLabel(message);
      updateTurn((turn) => ({ ...turn, answer: previousTurn?.answer || turn.answer, errorLabel }));
      finish();
    };
    try {
      cancel.current = runPageAction({ actionId: 'chat', text: text.slice(0, 20_000), params: { sessionId, instruction, retry, ...model, ...(source && { vfsSource: source }) } }, {
        onDelta: (delta) => updateTurn((turn) => ({ ...turn, answer: turn.answer + delta })),
        onSources: () => {},
        onDone: finish,
        onError: fail,
      });
    } catch {
      fail();
    }
  };
  const title = t('pageActions.toolbar.chat');
  const [, setViewportTick] = useState(0);
  useEffect(() => {
    const onResize = () => setViewportTick(tick => tick + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const chatWidth = Math.min(CHAT_WIDTH, window.innerWidth - 2 * GAP);
  const left = clampToViewport(dragPosition?.left ?? lines.last.left, chatWidth, window.innerWidth, GAP);
  const top = clampToViewport(dragPosition?.top ?? lines.last.bottom + GAP, 440, window.innerHeight, GAP);
  const micLabel = t(dictation.active ? 'chat.composer.voiceStop' : 'chat.composer.voiceStart');
  const copyReply = (value: string, key: string) => {
    void copyText(value).then((ok) => { if (ok) setCopied(key); });
  };
  return (
    <TooltipPrimitive.Provider delayDuration={0} disableHoverableContent>
    <section role="dialog" aria-label={title}
      className={`cebian-selection-chat${inSidebar ? ' sidebar' : ''}`}
      data-theme={inSidebar ? undefined : isDark ? 'dark' : 'light'}
      data-theme-preset={inSidebar ? undefined : preset}
      style={{ ...cardStyle, width: chatWidth, left, top, maxHeight: `min(660px, calc(100dvh - ${top + GAP}px))`,
        background: 'var(--surface)', color: 'var(--ink)', borderColor: 'var(--line)', borderRadius: 16, cursor: 'move',
        overflow: 'visible' }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !(event.target instanceof Element) ||
            event.target.closest('button, a, textarea, blockquote, [data-selection-chat-reply]')) return;
        const rect = event.currentTarget.getBoundingClientRect();
        drag.current = { id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (active?.id !== event.pointerId) return;
        const rect = event.currentTarget.getBoundingClientRect();
        setDragPosition({
          left: clampToViewport(event.clientX - active.x, rect.width, window.innerWidth, GAP),
          top: clampToViewport(event.clientY - active.y, rect.height, window.innerHeight, GAP),
        });
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          onClose();
        }
      }}>
      <style>{selectionChatCss}</style>
      <div ref={setTooltipContainer} style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2 }} />
      <header style={{ ...headerStyle, padding: '8px 12px 8px 16px', borderColor: 'var(--line)',
        color: 'inherit', justifyContent: 'space-between', fontSize: 14 }}>
        <span>{title}</span>
        <button type="button" className="selection-chat-icon" aria-label={t('pageActions.result.close')} onClick={onClose}><X size={16} /></button>
      </header>
      <div ref={transcript} style={{ ...bodyStyle, padding: '14px 16px', minHeight: 48 }} aria-busy={busy}>
        <blockquote title={text} style={{ display: 'flex', gap: 8, margin: '0 0 14px', borderRadius: 8,
          background: 'var(--subtle)', color: 'var(--ink)', padding: '8px 10px' }}>
          <Quote size={14} style={{ flexShrink: 0, marginTop: 3 }} /><span>{truncate(text, 240)}</span>
        </blockquote>
        {turns.map(({ instruction, answer, errorLabel }, index) => (
          <div key={index} data-selection-chat-reply style={{ marginBottom: 14 }}>
            <p style={{ width: 'fit-content', maxWidth: '88%', margin: '0 0 12px auto', borderRadius: 12,
              background: 'var(--subtle)', padding: '7px 11px' }}>{instruction}</p>
            {answer && <div className="selection-chat-markdown">
              <Markdown skipHtml remarkPlugins={[remarkGfm, remarkCjkFriendly]} components={selectionMarkdownComponents}>{answer}</Markdown>
            </div>}
            {(!busy || index < turns.length - 1) && (answer || errorLabel) && <div style={{ display: 'flex', gap: 2 }}>
              {answer && <><SelectionActionIcon type="button" container={tooltipContainer} aria-label={t('chat.copyPlainText')}
                tooltip={copied === `plain-${index}` ? t('common.copied') : t('chat.copyPlainText')}
                onClick={(event) => {
                  if (!event.nativeEvent.isTrusted) return;
                  const body = event.currentTarget.closest('[data-selection-chat-reply]')?.querySelector('.selection-chat-markdown');
                  if (body instanceof HTMLElement) copyReply(body.innerText.trim(), `plain-${index}`);
                }}>{copied === `plain-${index}` ? <Check size={15} /> : <Copy size={15} />}</SelectionActionIcon>
              <SelectionActionIcon type="button" container={tooltipContainer} aria-label={t('chat.copySelectionMarkdown')}
                tooltip={copied === `markdown-${index}` ? t('common.copied') : t('chat.copySelectionMarkdown')}
                onClick={(event) => { if (event.nativeEvent.isTrusted) copyReply(answer, `markdown-${index}`); }}>
                {copied === `markdown-${index}` ? <Check size={15} /> : <Files size={15} />}
              </SelectionActionIcon></>}
              {index === turns.length - 1 && <SelectionActionIcon type="button" container={tooltipContainer}
                aria-label={t('pageActions.result.retry')} tooltip={t('pageActions.result.retry')}
                disabled={dictation.active || handoff === 'opening'}
                onClick={(event) => { if (event.nativeEvent.isTrusted) send(true); }}>
                <RotateCcw size={15} />
              </SelectionActionIcon>}
              {!inSidebar && index === turns.length - 1 && answer && !errorLabel &&
                <SelectionActionIcon type="button" container={tooltipContainer}
                  aria-label={t('pageActions.result.continue')} tooltip={t('pageActions.result.continue')}
                  disabled={handoff === 'opening'} onClick={async (event) => {
                  if (!event.nativeEvent.isTrusted) return;
                  setHandoff('opening');
                  if (await continueSelectionChat(sessionId)) onClose();
                  else setHandoff('failed');
                }}><PanelRight size={15} /></SelectionActionIcon>}
            </div>}
            {errorLabel && <p role="alert">{errorLabel}</p>}
            {index === turns.length - 1 && handoff === 'failed' && <p role="alert">{t('errors.openTabFailed')}</p>}
          </div>
        ))}
        {busy && <Loader2 size={14} aria-label={t('pageActions.toolbar.chat')} style={{ animation: 'cebian-spin 1s linear infinite' }} />}
      </div>
      <form className="selection-chat-composer" aria-busy={dictation.polishing} style={{ ...footerStyle, padding: '7px 8px', margin: '0 12px 12px',
        display: 'grid', gridTemplateColumns: '1fr auto auto', gap: 4, borderRadius: 12, border: '1px solid var(--line)' }}
        onSubmit={(event) => { event.preventDefault(); if (event.nativeEvent.isTrusted) send(); }}>
        <textarea ref={input} rows={2} maxLength={20_000} value={draft}
          placeholder={t('pageActions.chatInstruction')} aria-label={t('pageActions.chatInstruction')}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.metaKey && !event.ctrlKey && !event.altKey) {
              event.preventDefault();
              event.currentTarget.setRangeText('\n', event.currentTarget.selectionStart, event.currentTarget.selectionEnd, 'end');
              setDraft(event.currentTarget.value);
            } else if (!event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
              event.preventDefault();
              event.stopPropagation();
              if (event.nativeEvent.isTrusted) send();
            }
          }}
          style={{ gridColumn: '1 / -1', width: '100%', boxSizing: 'border-box', minWidth: 0, resize: 'none', font: 'inherit', background: 'transparent',
            color: 'inherit', border: 0, outline: 0, padding: 4 }} />
        <SelectionActionIcon type="button" container={tooltipContainer} style={{ gridColumn: 2 }} aria-label={micLabel} tooltip={micLabel}
          aria-pressed={dictation.active} onClick={(event) => { if (event.nativeEvent.isTrusted) void dictation.toggle(); }}>
          {dictation.state === 'preparing' ? <Loader2 size={16} /> : <Mic size={16} />}
        </SelectionActionIcon>
        <SelectionActionIcon type="submit" container={tooltipContainer} className="selection-chat-icon selection-chat-send" aria-label={t('common.send')}
          tooltip={t('common.send')} disabled={busy || handoff === 'opening' || dictation.active || !draft.trim()}><Send size={16} /></SelectionActionIcon>
      </form>
      {dictation.notice && <div role="status" style={{ padding: '0 14px 10px', color: 'var(--chat-muted)' }}>{t(`chat.composer.${dictation.notice}`)}</div>}
    </section>
    </TooltipPrimitive.Provider>
  );
}

interface ResultCardProps {
  copyText: (text: string) => Promise<boolean>;
  inSidebar?: boolean;
  actionId: PageActionId;
  quoteRequestId?: string;
  /** 卡片标题：发起方已解析好的动作显示名（内置跟随界面语言，自定义为用户起的名）。 */
  title: string;
  text: string;
  /** 点击那刻采集的页面侧模板变量（context / page_url / page_title）。 */
  vars: Record<string, string>;
  /** 触发时选区的首末行矩形，用于锚定卡片。 */
  lines: SelectionLines;
  onClose: () => void;
}

/**
 * ResultCard — 划词工具条的内联结果卡：对选中文本执行一个划词动作，流式显示结果。
 * 以纯文本（pre-wrap）呈现（内容脚本无法加载非 web_accessible 的动态 chunk，故不在
 * 页内渲染 markdown；富文本交给「在侧边栏继续」）。「短暂调用」：动作本身不落库、
 * 历史查不到；只有点「在侧边栏继续」才把本次交互固化成会话。
 */
export function ResultCard({ actionId, quoteRequestId, title, text, vars, lines, onClose, copyText, inSidebar }: ResultCardProps) {
  const isDark = useIsDark();
  const preset = useThemePreset();
  const [override, setOverride] = useState<SelectionSource>();
  const [translation, setTranslation] = useState<Awaited<ReturnType<typeof selectionSource>>>();
  const [content, setContent] = useState('');
  // 后处理脚本的产物：非 null 即替换展示与复制内容（原始输出仍用于「在侧边栏继续」，
  // 那是模型真正说过的话，固化成历史才不会错位）。
  const [transformed, setTransformed] = useState<string | null>(null);
  // 后处理脚本的失败原因。脚本是用户自己写的，看不到 "xxx is not a function" 这类消息
  // 基本没法调试，故如实显示（截断）而不是只给一句笼统提示。
  const [transformError, setTransformError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('streaming');
  const [error, setError] = useState<string>();
  const [sources, setSources] = useState<PageSearchSource[]>([]);
  const [attempt, setAttempt] = useState(0);
  const quoteRetrying = useRef(false);
  const [copied, setCopied] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const [tooltipContainer, setTooltipContainer] = useState<HTMLDivElement | null>(null);
  const [handoff, setHandoff] = useState<'idle' | 'opening' | 'failed'>('idle');
  const handoffSession = useRef<string | null>(null);
  // placement：按选区算一次的锚定位（top=向下生长 / bottom=向上生长）；dragPos：拖拽后
  // 的手动固定位（覆盖 placement）。分开使得流式增高时卡片不跳、拖过之后不再被重定位。
  const [placement, setPlacement] = useState<
    { left: number; top: number } | { left: number; bottom: number } | null
  >(null);
  const [dragPos, setDragPos] = useState<Position | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  // 发起流式动作；卸载即取消（断端口 → background abort）。
  useEffect(() => {
    if (actionId === 'quote') { setStatus('error'); return; }
    let acc = '';
    const fail = (message?: string) => {
      setError(message);
      setStatus((s) => (s === 'streaming' ? 'error' : s));
    };
    let cancel: (() => void) | undefined;
    const controller = new AbortController();
    const { signal } = controller;
    async function start() {
      const source = actionId === 'translate' ? await selectionSource(text, override) : undefined;
      if (signal.aborted) return;
      if (source) setTranslation(source);
      const localTranslation = source?.service === 'local'
        ? await translateLocally(text, source.sourceLanguage, source.target, signal) : undefined;
      if (signal.aborted) return;
      cancel = runPageAction({ actionId, text, params: vars, translationSource: source?.source, localTranslation }, {
        onTranslationModel: name => setTranslation(current => {
          if (!current) return current;
          return current.source === 'follow' ? { ...current, web: name } : { ...current, ai: name };
        }),
        onDelta: (delta) => {
          acc += delta;
          setContent(acc);
        },
        onSources: setSources,
        onDone: ({ transformed: out, transformError: failure }) => {
          if (out !== undefined) setTransformed(out);
          if (failure !== undefined) setTransformError(failure);
          setStatus('done');
        },
        onError: fail,
      });
    }
    void start().catch(error => {
      if (!signal.aborted) fail(error instanceof Error ? error.message : undefined);
    });
    return () => {
      controller.abort();
      cancel?.();
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, [actionId, text, vars, attempt, override]);

  const retry = () => {
    if (actionId === 'quote') {
      if (!quoteRequestId || quoteRetrying.current) return;
      quoteRetrying.current = true;
      void quotePageSelection(text, quoteRequestId).then((ok) => { if (ok) onClose(); })
        .finally(() => { quoteRetrying.current = false; });
      return;
    }
    setContent('');
    setTransformed(null);
    setTransformError(null);
    setSources([]);
    setError(undefined);
    setHandoff('idle');
    handoffSession.current = null;
    setCopied(false);
    setStatus('streaming');
    setAttempt((value) => value + 1);
  };

  const errorLabel = actionId === 'translate' && (error === 'unsupported' || error === 'quota')
    ? label(error) : pageActionErrorLabel(error);

  // 点击卡片外部关闭。卡片在 Shadow DOM 里，document 层的 event.target 会被重定向成
  // shadow host，无法区分内外；用 composedPath()（穿透 shadow、含真实点击节点）判断。
  // 空依赖 + ref 读最新 onClose，保持监听稳定；打开卡片那次点击早于本 effect 注册，不误触。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onDown = (e: Event) => {
      const el = cardRef.current;
      if (el && !e.composedPath().includes(el)) onCloseRef.current();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, []);

  // 按选区算一次锚定位（仅依赖 lines，不随 content / status 重算）：空间够就放末行下方
  // （top 固定、向下生长），否则放首行上方并锚底边（bottom 固定、向上生长）——流式增高不跳。
  // 选区首末行可能都在视口外（长选区自动滚动后），锚定边要夹在视口内，至少露出
  // MIN_CARD_HEIGHT；两侧都放不下时宁可盖住部分选区，也不能让卡片开到屏幕外。
  const placeCard = useCallback(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.min(CARD_WIDTH, vw - 2 * GAP);
    const { first, last } = lines;
    const leftFor = (rect: DOMRect) => clampToViewport(rect.left + rect.width / 2 - w / 2, w, vw, GAP);
    const clampEdge = (edge: number) => Math.max(GAP, Math.min(edge, vh - MIN_CARD_HEIGHT - GAP));
    const spaceBelow = vh - last.bottom - GAP;
    const spaceAbove = first.top - GAP;
    if (spaceBelow >= spaceAbove) {
      setPlacement({ left: leftFor(last), top: clampEdge(last.bottom + GAP) });
    } else {
      setPlacement({ left: leftFor(first), bottom: clampEdge(vh - first.top + GAP) });
    }
  }, [lines]);
  useLayoutEffect(() => {
    placeCard();
    window.addEventListener('resize', placeCard);
    return () => window.removeEventListener('resize', placeCard);
  }, [placeCard]);

  // 展示与复制都用后处理后的文本（没配脚本或脚本失败时就是原始输出）。
  const shown = transformed ?? content;
  // 「有没有可见内容」要单独判断：后处理脚本合法地返回空串时，状态已是 done，
  // 若沿用 truthy 判断正文会一直显示「思考中」、页脚也不出现。
  const hasContent = shown.trim().length > 0;

  const handleCopy = () => {
    const copiedText = actionId === 'search' ? searchResultMarkdown(shown, sources, t('pageActions.result.sources')) : shown;
    void copyText(copiedText).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1400);
    });
  };

  // 拖拽标题栏移动卡片（自由定位，夹在视口内）。卡片短暂，位置不持久。
  const startDrag = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    const card = cardRef.current;
    if (!card) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    const pointerId = e.pointerId;
    const rect = card.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;
    const w = rect.width;
    const h = rect.height;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(pointerId);
    } catch {
      // setPointerCapture 可能抛，不影响 window 级拖拽监听
    }
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = clampToViewport(ev.clientX - offsetX, w, vw, GAP);
      const top = clampToViewport(ev.clientY - offsetY, h, vh, GAP);
      setDragPos({ left, top });
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      dragCleanupRef.current = null;
    };
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    dragCleanupRef.current = cleanup;
  };

  const anchored = dragPos ?? placement;
  // 根据锚定边算可用高度上限，使卡片在长结果下先滚动而不至于长出视口。
  const vh = window.innerHeight;
  const anchorMaxHeight = dragPos
    ? vh - dragPos.top - GAP
    : placement
      ? 'top' in placement
        ? vh - placement.top - GAP
        : vh - placement.bottom - GAP
      : vh - 2 * GAP;
  const style: CSSProperties = {
    ...cardStyle,
    maxHeight: Math.max(MIN_CARD_HEIGHT, anchorMaxHeight),
    // 首帧尚未算出位置时先隐藏，避免闪到 (0,0)。
    visibility: anchored ? 'visible' : 'hidden',
    ...(dragPos
      ? {
          left: clampToViewport(dragPos.left, Math.min(CARD_WIDTH, window.innerWidth - 2 * GAP), window.innerWidth, GAP),
          top: clampToViewport(dragPos.top, MIN_CARD_HEIGHT, window.innerHeight, GAP),
        }
      : placement
        ? 'top' in placement
          ? { left: placement.left, top: placement.top }
          : { left: placement.left, bottom: placement.bottom }
        : {}),
  };

  return (
    <TooltipPrimitive.Provider delayDuration={0} disableHoverableContent>
    <div
      ref={cardRef}
      style={style}
      className={`cebian-selection-chat${inSidebar ? ' sidebar' : ''}`}
      data-theme={inSidebar ? undefined : isDark ? 'dark' : 'light'}
      data-theme-preset={inSidebar ? undefined : preset}
    >
      <style>{selectionChatCss}</style>
      <div ref={setTooltipContainer} style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2 }} />
      <div style={headerStyle} onPointerDown={startDrag}>
        <HeaderIcon status={status} />
        <span>{title}</span>
        {translation && <SelectionSourcePicker temporary value={translation.source} web={translation.web}
          ai={translation.ai} onChange={source => { setOverride(source); retry(); }}/> }
        <button
          type="button"
          style={{ ...iconBtnStyle, marginLeft: translation ? 0 : 'auto', padding: 4 }}
          title={t('pageActions.result.close')}
          aria-label={t('pageActions.result.close')}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onClose}
        >
          <X size={15} />
        </button>
      </div>

      <div style={bodyStyle}>
        {status === 'error' ? (
          <div>
            <p role="alert" style={{ color: 'var(--err-color, #b4432f)' }}>
              {errorLabel}
            </p>
            {actionId === 'quote' && <button type="button" style={iconBtnStyle} onClick={(event) => {
              if (event.nativeEvent.isTrusted) retry();
            }}>{t('pageActions.result.retry')}</button>}
            {actionId === 'search' && <button type="button" style={iconBtnStyle} onClick={(event) => {
              if (!event.nativeEvent.isTrusted) return;
              void openSearchEngine(text).then((result) => {
                if (result === 'opened') onClose();
                else setError(result === 'disabled' ? SEARCH_NOT_CONFIGURED : SEARCH_FAILED);
              });
            }}>{t('pageActions.result.openSearchEngine')}</button>}
          </div>
        ) : hasContent && actionId === 'search' ? (
          <div className="selection-chat-markdown"><Markdown skipHtml
            remarkPlugins={[remarkGfm, remarkCjkFriendly, [remarkSearchCitations, sources]]}
            components={selectionMarkdownComponents}>{shown}</Markdown></div>
        ) : hasContent ? (
          <span
            // 后处理结果是在流式结束后整段换掉的，淡入一下让这次跳变不突兀。
            key={transformed !== null ? 'transformed' : 'raw'}
            style={transformed !== null ? fadeInStyle : undefined}
          >
            {shown}
          </span>
        ) : status === 'streaming' ? (
          <span style={{ color: 'var(--chat-muted, #57514c)' }}>{t('pageActions.result.loading')}</span>
        ) : (
          <span style={{ color: 'var(--chat-muted, #57514c)' }}>{t('pageActions.result.empty')}</span>
        )}
        {transformError !== null && (
          <div style={transformErrorStyle}>
            {t('pageActions.result.transformFailed', [truncate(oneLine(transformError), 200)])}
          </div>
        )}
        {handoff === 'failed' && <p role="alert">{t('errors.openTabFailed')}</p>}
        {status !== 'error' && sources.length > 0 && (
          <div style={transformErrorStyle}>
            <strong>{t('pageActions.result.sources')}</strong>
            <ol role="list" style={{ listStyle: 'none', paddingLeft: 0 }}>
              {sources.map(({ title, url }, index) => (
                <li key={url + index}>
                  <a href={url} target="_blank" rel="noopener noreferrer"
                    style={{ display: 'flex', gap: 6, color: 'var(--link-color, #2657bd)', textDecoration: 'underline' }}>
                    <span style={{ flexShrink: 0 }}>[{index + 1}]</span>{' '}
                    <span>{title || url}</span>
                  </a>
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>

      {actionId !== 'quote' && status !== 'streaming' && (
        <div style={footerStyle}>
          {status === 'done' && hasContent && <SelectionActionIcon type="button" container={tooltipContainer}
            aria-label={t(copied ? 'common.copied' : 'common.copy')} tooltip={t(copied ? 'common.copied' : 'common.copy')} onClick={handleCopy}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </SelectionActionIcon>}
          <SelectionActionIcon type="button" container={tooltipContainer} aria-label={t('pageActions.result.retry')}
            tooltip={t('pageActions.result.retry')} disabled={handoff === 'opening'} onClick={(event) => {
              if (event.nativeEvent.isTrusted) retry();
            }}><RotateCcw size={15} /></SelectionActionIcon>
          {!inSidebar && status === 'done' && hasContent && <SelectionActionIcon type="button" container={tooltipContainer}
            aria-label={t('pageActions.result.continue')} tooltip={t('pageActions.result.continue')}
            disabled={handoff === 'opening'} onClick={async (event) => {
              if (!event.nativeEvent.isTrusted) return;
              setHandoff('opening');
              const result = actionId === 'search' ? searchResultMarkdown(shown, sources, t('pageActions.result.sources')) : content;
              const opened = handoffSession.current
                ? await continueSelectionChat(handoffSession.current)
                : await continueInSidePanel(actionId, text, result);
              if (opened === true) onClose();
              else {
                if (typeof opened === 'string') handoffSession.current = opened;
                setHandoff('failed');
              }
            }}><PanelRight size={15} /></SelectionActionIcon>}
        </div>
      )}
    </div>
    </TooltipPrimitive.Provider>
  );
}
