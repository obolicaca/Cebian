import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  CornerDownLeft,
  Eraser,
  FileText,
  Folder,
  Loader2,
  RotateCcw,
  ScrollText,
  ShieldAlert,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { browser } from 'wxt/browser';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { resolveVirtualShellSettings, virtualShellSettings } from '@/lib/persistence/storage';
import {
  hasForbiddenPathSegment,
  isWorkspacePathForSession,
  normalizePath,
  resolveSessionWorkspacePath,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import {
  SHELL_TERMINAL_MSG_KIND,
  type ShellTerminalExecResponse,
  type ShellTerminalRequest,
  type ShellTerminalResetResponse,
  type ShellTerminalState,
  type ShellTerminalStateResponse,
} from '@/lib/shell/terminal-protocol';
import type { ShellFileChange, ShellFileChangeKind } from '@/lib/shell/types';
import {
  completeTerminalPath,
  listWorkspaceDirEntries,
  type TerminalDirLister,
} from '../lib/terminal-completion';

const MIN_DRAWER_HEIGHT = 180;
const DEFAULT_DRAWER_HEIGHT = 280;
const MAX_DRAWER_VIEWPORT_RATIO = 0.65;
const MAX_HISTORY_ENTRIES = 200;
const MAX_VISIBLE_CANDIDATES = 24;

const EXAMPLE_COMMANDS = [
  'ls -la',
  'grep -rn "" .',
  'jq .',
  'office2txt',
  'pdf2txt',
  'emit',
] as const;

/** 匹配输出中的 URL / 邮箱（跳过不链接化）、工作区绝对路径或带扩展名/斜杠的相对路径。 */
const LINK_SCAN_RE =
  /(?:https?:\/\/|file:\/\/)[^\s'"`<>]+|[^\s'"`<>@]+@[^\s'"`<>]+\.[^\s'"`<>]+|\/workspaces\/[0-9a-fA-F-]{36}\/[^\s'"`<>|;,()[\]{}:]+|(?:\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_.-]+\.(?:md|markdown|txt|csv|tsv|json|jsonl|ndjson|yaml|yml|html|htm|xml|svg|js|mjs|cjs|ts|tsx|jsx|py|sh|css|log|pdf|docx|xlsx|pptx|png|jpg|jpeg|gif|webp|zip)(?=$|[\s:'"`<>|;,()[\]{}.!?])/gi;

const TRAILING_PUNCT_RE = /[.,;:!?)'"`\]]+$/;

interface TerminalDrawerProps {
  sessionId: string;
  onClose: () => void;
  onNavigate: (absPath: string) => void;
  onWorkspaceMutated: () => void;
  prefillCommand?: string;
  prefillCwd?: string;
  prefillNonce?: number;
  /** 外部预填被消费后回调（供上层清除一次性启动预填，避免关闭重开抽屉时反复回填旧命令）。 */
  onPrefillConsumed?: () => void;
  defaultHeight?: number;
  /** 可选自定义目录列举器（默认走 VFS，供测试注入确定性目录树）。 */
  listDir?: TerminalDirLister;
}

interface TerminalEntry {
  id: string;
  command: string;
  cwdLabel: string;
  baseCwd: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  exitCode?: number;
  stdout: string;
  stderr: string;
  durationMs?: number;
  truncated?: boolean;
  spillPath?: string;
  outputFilePath?: string;
  changedFiles?: ShellFileChange[];
  error?: string;
  securityBlocked?: boolean;
}

type OutputSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; absPath: string };

function clampDrawerHeight(rawHeight: number): number {
  const viewportHeight = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
    ? window.innerHeight
    : 800;
  const maxHeight = Math.max(MIN_DRAWER_HEIGHT, Math.floor(viewportHeight * MAX_DRAWER_VIEWPORT_RATIO));
  return Math.min(maxHeight, Math.max(MIN_DRAWER_HEIGHT, Math.round(rawHeight)));
}

function formatDuration(durationMs: number | undefined): string | undefined {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  const rounded = Math.round(durationMs);
  if (rounded < 1000) return `${rounded}ms`;
  if (rounded < 10_000) {
    return `${(rounded / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  }
  return `${Math.round(rounded / 1000)}s`;
}

function relativeLabelForPath(absPath: string, workspaceRoot: string): string {
  const norm = normalizePath(absPath);
  if (norm === workspaceRoot) return '/';
  if (norm.startsWith(`${workspaceRoot}/`)) {
    return norm.slice(workspaceRoot.length + 1);
  }
  return norm.split('/').pop() || norm;
}

function changeSymbol(kind: ShellFileChangeKind): string {
  if (kind === 'created') return '+';
  if (kind === 'modified') return '~';
  return '-';
}

function changeToneClass(kind: ShellFileChangeKind): string {
  if (kind === 'created') return 'text-success';
  if (kind === 'modified') return 'text-warning';
  return 'text-destructive';
}

/**
 * 将单段终端文本中的工作区路径切分为可点击链接与普通文本片段。
 * 严格校验每个候选路径必须落在当前会话 `/workspaces/<sessionId>/...` 之内，
 * 越界路径、URL、邮箱与其他会话路径一律保持纯文本。
 */
function tokenizeWorkspaceLinks(
  text: string,
  sessionId: string,
  baseCwd: string,
): OutputSegment[] {
  if (!text) return [];
  const workspaceRoot = workspaceRootForSession(sessionId);
  const segments: OutputSegment[] = [];
  let lastIndex = 0;

  LINK_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LINK_SCAN_RE.exec(text)) !== null) {
    const rawMatch = match[0];
    const matchStart = match.index;

    // 跳过 URL、邮箱或紧跟在路径/单词字符之后的部分命中（避免截断 URL 或路径中间段）
    if (
      /^(?:https?:\/\/|file:\/\/)/i.test(rawMatch)
      || rawMatch.includes('@')
    ) {
      continue;
    }
    if (matchStart > 0 && /[A-Za-z0-9_./:-]/.test(text[matchStart - 1])) {
      continue;
    }

    const core = rawMatch.replace(TRAILING_PUNCT_RE, '');

    if (!core || core === '.' || core === '..') continue;
    // 排除纯版本号片段（如 v1.2 或 1.0）以及纯数字日期/分数（如 2026/04/18、3/5）
    if (/^v?\d+(?:\.\d+)+$/i.test(core) || /^\d+(?:\/\d+)+$/.test(core)) continue;

    let resolved: string | undefined;
    try {
      const candidate = resolveSessionWorkspacePath(sessionId, core, baseCwd);
      if (candidate !== workspaceRoot && isWorkspacePathForSession(candidate, sessionId)) {
        resolved = candidate;
      }
    } catch {
      resolved = undefined;
    }
    if (!resolved) continue;

    if (matchStart > lastIndex) {
      segments.push({ kind: 'text', text: text.slice(lastIndex, matchStart) });
    }
    segments.push({ kind: 'link', text: core, absPath: resolved });
    lastIndex = matchStart + core.length;
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return segments;
}

function sendTerminalMessage<T>(request: ShellTerminalRequest): Promise<T> {
  return browser.runtime.sendMessage(request) as Promise<T>;
}

function resolveOptionalRelativeCwd(
  sessionId: string,
  rawCwd: string | undefined,
): string | undefined {
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) return undefined;
  const workspaceRoot = workspaceRootForSession(sessionId);
  const trimmed = rawCwd.trim();
  // 终端以全局作用域运行：工作区以外的绝对目录原样保留（以 `/` 开头），由后台校验。
  if (trimmed.startsWith('/')) {
    const norm = normalizePath(trimmed);
    if (hasForbiddenPathSegment(norm)) return undefined;
    if (norm === workspaceRoot) return undefined;
    if (norm.startsWith(`${workspaceRoot}/`)) return norm.slice(workspaceRoot.length + 1);
    return norm;
  }
  try {
    const resolved = resolveSessionWorkspacePath(sessionId, rawCwd.trim());
    if (resolved === workspaceRoot) return undefined;
    return resolved.startsWith(`${workspaceRoot}/`)
      ? resolved.slice(workspaceRoot.length + 1)
      : undefined;
  } catch {
    return undefined;
  }
}

/** 渲染带工作区路径自动链接化的终端输出块。 */
const LinkifiedOutput = memo(function LinkifiedOutput({
  text,
  sessionId,
  baseCwd,
  onNavigate,
}: {
  text: string;
  sessionId: string;
  baseCwd: string;
  onNavigate: (absPath: string) => void;
}) {
  const segments = useMemo(
    () => tokenizeWorkspaceLinks(text, sessionId, baseCwd),
    [text, sessionId, baseCwd],
  );
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'link' ? (
          <button
            key={`${index}:${segment.absPath}`}
            type="button"
            data-testid="terminal-output-link"
            data-target-path={segment.absPath}
            title={segment.absPath}
            className="text-info underline decoration-info/50 hover:decoration-info cursor-pointer font-mono"
            onClick={() => onNavigate(segment.absPath)}
          >
            {segment.text}
          </button>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
});

/**
 * VFS 文件管理器内嵌「工作区终端抽屉」：
 * - 全部命令执行经由 background IPC 共享当前会话的活 `SessionShellRunner`；
 * - 支持顶部拖拽调高、历史命令 ↑/↓、Tab 路径自动补全、本地 `clear`、`Ctrl+C` 中止、
 *   一键重置沙箱、工作区路径点击跳转预览，以及文件变更后自动通知 VFS 视图刷新。
 */
function TerminalDrawer({
  sessionId,
  onClose,
  onNavigate,
  onWorkspaceMutated,
  prefillCommand,
  prefillCwd,
  prefillNonce,
  onPrefillConsumed,
  defaultHeight = DEFAULT_DRAWER_HEIGHT,
  listDir = listWorkspaceDirEntries,
}: TerminalDrawerProps) {
  const workspaceRoot = workspaceRootForSession(sessionId);

  const [height, setHeight] = useState<number>(() => clampDrawerHeight(defaultHeight));
  const [isResizing, setIsResizing] = useState(false);
  const [terminalState, setTerminalState] = useState<ShellTerminalState | null>(null);
  const [entries, setEntries] = useState<TerminalEntry[]>([]);
  const [input, setInput] = useState('');
  const [candidates, setCandidates] = useState<string[]>([]);
  const [runningRequestId, setRunningRequestId] = useState<string | null>(null);
  const [isResetting, setIsResetting] = useState(false);
  const [pendingLaunchCwd, setPendingLaunchCwd] = useState<string | undefined>(() =>
    resolveOptionalRelativeCwd(sessionId, prefillCwd),
  );

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const outputRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number | null>(null);
  const draftRef = useRef('');
  const runningRequestIdRef = useRef<string | null>(null);
  const isResettingRef = useRef(false);
  const settingsWatchEpochRef = useRef(0);
  const latestWatchedSettingsRef = useRef<{ enabled: boolean; strictReadOnly: boolean } | null>(null);
  const stateEpochRef = useRef(0);
  const pendingCursorRef = useRef<number | null>(null);
  const inputValueRef = useRef(input);
  inputValueRef.current = input;
  const completionSeqRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const appliedPrefillKeyRef = useRef<string | null>(null);

  const isRunning = runningRequestId !== null;
  const isDisabled = terminalState !== null && !terminalState.enabled;
  const isStrictReadOnly = Boolean(terminalState?.strictReadOnly);
  const effectiveRelativeCwd = pendingLaunchCwd ?? terminalState?.relativeCwd ?? '';
  const effectiveCwd = effectiveRelativeCwd
    ? (effectiveRelativeCwd.startsWith('/') ? effectiveRelativeCwd : `${workspaceRoot}/${effectiveRelativeCwd}`)
    : workspaceRoot;

  // 挂载/卸载生命周期：卸载时清理拖拽监听并尽最大努力通知后台中止在途命令
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      const inflight = runningRequestIdRef.current;
      if (inflight) {
        runningRequestIdRef.current = null;
        void sendTerminalMessage({
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'cancel',
          requestId: inflight,
        }).catch(() => {});
      }
    };
  }, []);

  // 拉取后台当前会话沙箱状态，并监听设置变更实时更新停用/严格只读状态
  useEffect(() => {
    let active = true;
    const fetchEpoch = settingsWatchEpochRef.current;
    const fetchStateEpoch = stateEpochRef.current;
    void sendTerminalMessage<ShellTerminalStateResponse>({
      kind: SHELL_TERMINAL_MSG_KIND,
      action: 'state',
      sessionId,
    })
      .then((res) => {
        if (!active || !mountedRef.current) return;
        // 若拉取期间 exec / disabled / reset 已写入更新状态，跳过旧快照避免回退
        if (stateEpochRef.current !== fetchStateEpoch) return;
        if (res?.ok) {
          // 若拉取期间 watch 已收到更新的设置开关，保留 watch 的最新值避免旧快照回退
          const watched =
            settingsWatchEpochRef.current !== fetchEpoch
              ? latestWatchedSettingsRef.current
              : null;
          setTerminalState(
            watched
              ? { ...res.state, enabled: watched.enabled, strictReadOnly: watched.strictReadOnly }
              : res.state,
          );
        }
      })
      .catch(() => {});

    const unwatch = virtualShellSettings.watch((next) => {
      if (!active || !mountedRef.current) return;
      const resolved = resolveVirtualShellSettings(next);
      settingsWatchEpochRef.current += 1;
      latestWatchedSettingsRef.current = {
        enabled: resolved.enabled,
        strictReadOnly: resolved.strictReadOnly,
      };
      setTerminalState((prev) =>
        prev
          ? { ...prev, enabled: resolved.enabled, strictReadOnly: resolved.strictReadOnly }
          : {
              enabled: resolved.enabled,
              strictReadOnly: resolved.strictReadOnly,
              workspaceRoot,
              cwd: workspaceRoot,
              relativeCwd: '',
              envKeys: [],
            },
      );
    });

    return () => {
      active = false;
      unwatch();
    };
  }, [sessionId, workspaceRoot]);

  // 在 input 提交到 DOM 之后落定目标光标位置（Tab 补全与外部预填共用）
  useLayoutEffect(() => {
    const pos = pendingCursorRef.current;
    if (pos === null) return;
    pendingCursorRef.current = null;
    const el = inputRef.current;
    if (!el) return;
    try {
      el.setSelectionRange(pos, pos);
    } catch {
      // 某些测试 DOM 实现不支持 setSelectionRange
    }
  }, [input]);

  // 响应外部「在工作区终端中打开」预填命令与目录（仅填入并聚焦，绝不自动执行；支持多行脚本与仅 cwd 预填）
  useEffect(() => {
    const hasPrefillCommand = typeof prefillCommand === 'string' && prefillCommand.trim().length > 0;
    const resolvedCwd = resolveOptionalRelativeCwd(sessionId, prefillCwd);
    if (!hasPrefillCommand && !resolvedCwd) return;
    const key = `${prefillNonce ?? 0}:${prefillCommand ?? ''}:${prefillCwd ?? ''}`;
    if (appliedPrefillKeyRef.current === key) return;
    appliedPrefillKeyRef.current = key;
    completionSeqRef.current += 1;
    setPendingLaunchCwd(resolvedCwd);
    setCandidates([]);
    historyIndexRef.current = null;
    draftRef.current = '';
    const el = inputRef.current;
    el?.focus();
    if (hasPrefillCommand) {
      const targetPos = prefillCommand!.length;
      if (inputValueRef.current === prefillCommand!) {
        pendingCursorRef.current = null;
        if (el) {
          const domEnd = el.value.length;
          try {
            el.setSelectionRange(domEnd, domEnd);
          } catch {
            // 某些测试 DOM 实现不支持 setSelectionRange
          }
        }
      } else {
        pendingCursorRef.current = targetPos;
        setInput(prefillCommand!);
      }
    }
    onPrefillConsumed?.();
  }, [onPrefillConsumed, prefillCommand, prefillCwd, prefillNonce, sessionId]);

  // 输出更新时自动滚动到底部
  useEffect(() => {
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries]);

  // 窗口缩放时把抽屉高度重新钳制到合法视口范围内
  useEffect(() => {
    function handleWindowResize() {
      setHeight((prev) => clampDrawerHeight(prev));
    }
    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, []);

  // 顶部拖拽调高（同时兼容 Pointer 事件与 Mouse 事件；指针模式捕获指针防止拖过 iframe 断链）
  const beginResizeDrag = useCallback((
    startY: number,
    mode: 'pointer' | 'mouse',
    pointerTarget?: { handle: HTMLDivElement; pointerId?: number },
  ) => {
    dragCleanupRef.current?.();
    const startHeight = height;
    setIsResizing(true);
    const previousUserSelect = typeof document !== 'undefined' ? document.body?.style.userSelect : undefined;
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.userSelect = 'none';
    }

    const activePointerId =
      mode === 'pointer' && typeof pointerTarget?.pointerId === 'number'
        ? pointerTarget.pointerId
        : undefined;
    let capturedPointerId: number | undefined;
    if (mode === 'pointer' && pointerTarget && activePointerId !== undefined) {
      try {
        if (typeof pointerTarget.handle.setPointerCapture === 'function') {
          pointerTarget.handle.setPointerCapture(activePointerId);
          capturedPointerId = activePointerId;
        }
      } catch {
        // 合成事件或不支持指针捕获的测试环境安全降级为 window 监听
      }
    }

    function isOtherPointer(ev: Event): boolean {
      if (activePointerId === undefined) return false;
      const pid = (ev as Partial<PointerEvent>).pointerId;
      return typeof pid === 'number' && pid !== activePointerId;
    }

    function onMove(moveEvent: MouseEvent | PointerEvent) {
      if (isOtherPointer(moveEvent)) return;
      const delta = startY - moveEvent.clientY;
      setHeight(clampDrawerHeight(startHeight + delta));
    }
    let cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (mode === 'pointer') {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onPointerEnd);
        window.removeEventListener('pointercancel', onPointerEnd);
        window.removeEventListener('blur', cleanup);
        if (pointerTarget) {
          pointerTarget.handle.removeEventListener('lostpointercapture', onPointerEnd);
          if (capturedPointerId !== undefined) {
            try {
              if (pointerTarget.handle.hasPointerCapture?.(capturedPointerId) !== false) {
                pointerTarget.handle.releasePointerCapture?.(capturedPointerId);
              }
            } catch {
              // 指针已释放或节点已卸载时忽略
            }
          }
        }
      } else {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', cleanup);
        window.removeEventListener('blur', cleanup);
      }
      if (typeof document !== 'undefined' && document.body && previousUserSelect !== undefined) {
        document.body.style.userSelect = previousUserSelect;
      }
      setIsResizing(false);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    }
    function onPointerEnd(endEvent: Event) {
      if (isOtherPointer(endEvent)) return;
      cleanup();
    }
    dragCleanupRef.current = cleanup;
    if (mode === 'pointer') {
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onPointerEnd);
      window.addEventListener('pointercancel', onPointerEnd);
      window.addEventListener('blur', cleanup);
      if (pointerTarget) {
        pointerTarget.handle.addEventListener('lostpointercapture', onPointerEnd);
      }
    } else {
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', cleanup);
      window.addEventListener('blur', cleanup);
    }
  }, [height]);

  const handleResizePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (typeof event.button === 'number' && event.button !== 0) return;
    event.preventDefault();
    beginResizeDrag(event.clientY, 'pointer', {
      handle: event.currentTarget,
      pointerId: event.pointerId,
    });
  }, [beginResizeDrag]);

  const handleResizeMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (typeof event.button === 'number' && event.button !== 0) return;
    // 若已由 pointerdown 启动拖拽则跳过，兼容仅触发 mousedown 的旧环境或测试
    if (dragCleanupRef.current) return;
    event.preventDefault();
    beginResizeDrag(event.clientY, 'mouse');
  }, [beginResizeDrag]);

  const handleClear = useCallback(() => {
    setEntries([]);
    setCandidates([]);
  }, []);

  const handleCancel = useCallback(async () => {
    const requestId = runningRequestIdRef.current;
    if (!requestId) return;
    try {
      await sendTerminalMessage({
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'cancel',
        requestId,
      });
    } catch {
      // 取消请求失败时由执行主链路自然收尾
    }
  }, []);

  const handleReset = useCallback(async () => {
    if (isResettingRef.current || runningRequestIdRef.current) return;
    isResettingRef.current = true;
    completionSeqRef.current += 1;
    setIsResetting(true);
    const resetSettingsEpoch = settingsWatchEpochRef.current;
    try {
      const res = await sendTerminalMessage<ShellTerminalResetResponse>({
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'reset',
        sessionId,
      });
      if (!mountedRef.current) return;
      if (res?.ok) {
        stateEpochRef.current += 1;
        const watched =
          settingsWatchEpochRef.current !== resetSettingsEpoch
            ? latestWatchedSettingsRef.current
            : null;
        setTerminalState(
          watched
            ? { ...res.state, enabled: watched.enabled, strictReadOnly: watched.strictReadOnly }
            : res.state,
        );
        setPendingLaunchCwd(undefined);
        setCandidates([]);
        toast.success(t('vfs.terminal.resetSuccess'));
      } else {
        toast.error(res?.error || t('vfs.terminal.resetFailed'));
      }
    } catch {
      if (mountedRef.current) {
        toast.error(t('vfs.terminal.resetFailed'));
      }
    } finally {
      isResettingRef.current = false;
      if (mountedRef.current) {
        setIsResetting(false);
      }
    }
  }, [sessionId]);

  const handleSubmit = useCallback(async () => {
    const raw = input.trim();
    if (!raw || runningRequestIdRef.current || isResettingRef.current || isDisabled) return;

    // 记入历史（相邻重复命令去重）
    const history = historyRef.current;
    if (history[history.length - 1] !== raw) {
      history.push(raw);
      if (history.length > MAX_HISTORY_ENTRIES) {
        history.shift();
      }
    }
    historyIndexRef.current = null;
    draftRef.current = '';
    completionSeqRef.current += 1;
    pendingCursorRef.current = null;
    setCandidates([]);
    setInput('');

    // 内置客户端 `clear` 本地即时清屏，无需 IPC 往返
    if (raw === 'clear') {
      setEntries([]);
      return;
    }

    const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `term-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const launchCwd = pendingLaunchCwd;
    const cwdLabel = launchCwd ?? terminalState?.relativeCwd ?? '';
    const baseCwd = cwdLabel
      ? (cwdLabel.startsWith('/') ? cwdLabel : `${workspaceRoot}/${cwdLabel}`)
      : workspaceRoot;
    setPendingLaunchCwd(undefined);

    const entryId = requestId;
    setEntries((prev) => [
      ...prev,
      {
        id: entryId,
        command: raw,
        cwdLabel,
        baseCwd,
        status: 'running',
        stdout: '',
        stderr: '',
      },
    ]);

    runningRequestIdRef.current = requestId;
    setRunningRequestId(requestId);

    try {
      const res = await sendTerminalMessage<ShellTerminalExecResponse>({
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId,
        requestId,
        command: raw,
        ...(launchCwd ? { cwd: launchCwd } : {}),
      });
      if (!mountedRef.current) return;

      if (res?.ok) {
        const result = res.result;
        stateEpochRef.current += 1;
        setTerminalState((prev) => ({
          enabled: prev?.enabled ?? true,
          strictReadOnly: prev?.strictReadOnly ?? false,
          workspaceRoot,
          cwd: result.cwd,
          relativeCwd: result.relativeCwd,
          envKeys: prev?.envKeys ?? [],
        }));
        setEntries((prev) =>
          prev.map((item) =>
            item.id === entryId
              ? {
                  ...item,
                  status: 'done',
                  exitCode: result.exitCode,
                  stdout: result.stdout,
                  stderr: result.stderr,
                  durationMs: result.durationMs,
                  truncated: result.truncated,
                  spillPath: result.spillPath,
                  outputFilePath: result.outputFilePath,
                  changedFiles: result.changedFiles,
                }
              : item,
          ),
        );
        if (
          (result.changedFiles && result.changedFiles.length > 0)
          || Boolean(result.spillPath)
          || Boolean(result.mutated)
        ) {
          onWorkspaceMutated();
        }
      } else {
        const errorText = res?.error || t('vfs.terminal.requestFailed');
        const wasCancelled = Boolean(res?.cancelled) && !res?.securityBlocked && !res?.disabled;
        if (res?.disabled) {
          stateEpochRef.current += 1;
          setTerminalState((prev) =>
            prev
              ? { ...prev, enabled: false }
              : {
                  enabled: false,
                  strictReadOnly: false,
                  workspaceRoot,
                  cwd: workspaceRoot,
                  relativeCwd: '',
                  envKeys: [],
                },
          );
        }
        setEntries((prev) =>
          prev.map((item) =>
            item.id === entryId
              ? {
                  ...item,
                  status: wasCancelled ? 'cancelled' : 'error',
                  error: wasCancelled ? undefined : errorText,
                  securityBlocked: Boolean(res?.securityBlocked),
                }
              : item,
          ),
        );
        if (res?.mutated) {
          onWorkspaceMutated();
        }
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const errorText = error instanceof Error && error.message
        ? error.message
        : t('vfs.terminal.requestFailed');
      setEntries((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? { ...item, status: 'error', error: errorText }
            : item,
        ),
      );
    } finally {
      if (runningRequestIdRef.current === requestId) {
        runningRequestIdRef.current = null;
      }
      if (mountedRef.current) {
        setRunningRequestId((prev) => (prev === requestId ? null : prev));
        inputRef.current?.focus();
      }
    }
  }, [input, isDisabled, onWorkspaceMutated, pendingLaunchCwd, sessionId, terminalState, workspaceRoot]);

  const handleTabComplete = useCallback(async () => {
    if (runningRequestIdRef.current || isResettingRef.current || isDisabled) return;
    const seq = ++completionSeqRef.current;
    const snapshotInput = input;
    const cursorPos = inputRef.current?.selectionStart ?? snapshotInput.length;

    const result = await completeTerminalPath(
      snapshotInput,
      cursorPos,
      workspaceRoot,
      effectiveCwd,
      listDir,
    );
    if (
      !mountedRef.current
      || seq !== completionSeqRef.current
      || isResettingRef.current
      || runningRequestIdRef.current
    ) {
      return;
    }

    setCandidates(result.candidates);
    if (result.applied) {
      if (result.nextInput === snapshotInput) {
        pendingCursorRef.current = null;
        const el = inputRef.current;
        if (el) {
          try {
            el.setSelectionRange(result.nextCursor, result.nextCursor);
          } catch {
            // 测试环境无 selectionRange 时静默跳过
          }
        }
      } else {
        pendingCursorRef.current = result.nextCursor;
        setInput(result.nextInput);
      }
    }
  }, [effectiveCwd, input, isDisabled, listDir, workspaceRoot]);

  const handleInputKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 保护中文/日文/韩文 IME 组词过程：输入法候选确认的 Enter / Esc / 方向键不得误执行命令
    if (event.nativeEvent?.isComposing || event.keyCode === 229) {
      return;
    }

    if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      handleClear();
      return;
    }

    if (event.key === 'Escape' && candidates.length > 0) {
      event.preventDefault();
      setCandidates([]);
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSubmit();
      return;
    }

    if (event.key === 'Tab') {
      event.preventDefault();
      void handleTabComplete();
      return;
    }

    if (event.key === 'ArrowUp' && !runningRequestIdRef.current) {
      const el = inputRef.current;
      const selStart = el?.selectionStart;
      // 多行输入且光标不在首行时，允许浏览器正常向上移动光标
      if (typeof selStart === 'number' && input.slice(0, selStart).includes('\n')) {
        return;
      }
      const history = historyRef.current;
      if (history.length === 0) return;
      event.preventDefault();
      completionSeqRef.current += 1;
      pendingCursorRef.current = null;
      setCandidates([]);
      if (historyIndexRef.current === null) {
        draftRef.current = input;
        historyIndexRef.current = history.length - 1;
      } else if (historyIndexRef.current > 0) {
        historyIndexRef.current -= 1;
      }
      setInput(history[historyIndexRef.current]);
      return;
    }

    if (event.key === 'ArrowDown' && !runningRequestIdRef.current) {
      const el = inputRef.current;
      const selEnd = el?.selectionEnd;
      // 多行输入且光标不在末行时，允许浏览器正常向下移动光标
      if (typeof selEnd === 'number' && input.slice(selEnd).includes('\n')) {
        return;
      }
      const history = historyRef.current;
      if (historyIndexRef.current === null) return;
      event.preventDefault();
      completionSeqRef.current += 1;
      pendingCursorRef.current = null;
      setCandidates([]);
      if (historyIndexRef.current < history.length - 1) {
        historyIndexRef.current += 1;
        setInput(history[historyIndexRef.current]);
      } else {
        historyIndexRef.current = null;
        setInput(draftRef.current);
      }
    }
  }, [candidates.length, handleClear, handleSubmit, handleTabComplete, input]);

  const handleContainerKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) {
      return;
    }
    if (
      event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && event.key.toLowerCase() === 'c'
      && runningRequestIdRef.current
    ) {
      event.preventDefault();
      void handleCancel();
    }
  }, [handleCancel]);

  const visibleCandidates = candidates.slice(0, MAX_VISIBLE_CANDIDATES);
  const hiddenCandidateCount = Math.max(0, candidates.length - visibleCandidates.length);

  return (
    <section
      aria-label={t('vfs.terminal.title')}
      data-testid="vfs-terminal-drawer"
      style={{ height: `${height}px` }}
      onKeyDown={handleContainerKeyDown}
      className="shrink-0 flex flex-col border-t border-border bg-card text-foreground select-text"
    >
      {/* Transparent viewport shield prevents cross-origin sandboxed iframes (HtmlPreview) from stealing drag events */}
      {isResizing && (
        <div
          data-testid="vfs-terminal-resize-shield"
          className="fixed inset-0 z-50 cursor-ns-resize"
          aria-hidden="true"
        />
      )}
      {/* Top resize drag handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('vfs.terminal.resize')}
        data-testid="vfs-terminal-resize"
        onPointerDown={handleResizePointerDown}
        onMouseDown={handleResizeMouseDown}
        className="h-1.5 shrink-0 cursor-ns-resize touch-none flex items-center justify-center bg-transparent hover:bg-primary/20 active:bg-primary/35 transition-colors"
      >
        <span className="h-0.5 w-8 rounded-full bg-border" aria-hidden="true" />
      </div>

      {/* Header bar */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-border bg-muted/40 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Terminal className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
          <span className="text-xs font-medium text-foreground truncate">
            {t('vfs.terminal.title')}
          </span>
          <span
            dir="ltr"
            data-testid="vfs-terminal-cwd"
            title={effectiveCwd}
            className="inline-flex max-w-[16rem] items-center gap-1 rounded border border-border/70 bg-muted px-1.5 py-0.5 font-mono text-[0.7rem] text-muted-foreground"
          >
            <Folder className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{effectiveRelativeCwd || '/'}</span>
          </span>
          {isStrictReadOnly && !isDisabled && (
            <span
              data-testid="vfs-terminal-readonly-badge"
              className="shrink-0 rounded border border-warning/35 bg-warning/10 px-1.5 py-0.5 text-[0.68rem] font-medium text-warning"
            >
              {t('vfs.terminal.strictReadOnly')}
            </span>
          )}
          {isDisabled && (
            <span
              data-testid="vfs-terminal-disabled-badge"
              className="shrink-0 rounded border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 text-[0.68rem] font-medium text-destructive"
            >
              {t('vfs.terminal.disabled')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="vfs-terminal-clear"
            className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={handleClear}
          >
            <Eraser className="size-3" aria-hidden="true" />
            <span>{t('vfs.terminal.clear')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="vfs-terminal-reset"
            disabled={isRunning || isResetting}
            className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => void handleReset()}
          >
            {isResetting
              ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              : <RotateCcw className="size-3" aria-hidden="true" />}
            <span>{t('vfs.terminal.reset')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="vfs-terminal-close"
            aria-label={t('vfs.terminal.close')}
            title={t('vfs.terminal.close')}
            className="size-6 text-muted-foreground hover:text-foreground"
            onClick={onClose}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Disabled sandbox banner */}
      {isDisabled && (
        <div
          data-testid="vfs-terminal-disabled-banner"
          className="flex items-center gap-2 border-b border-destructive/25 bg-destructive/8 px-3 py-1.5 text-xs text-destructive shrink-0"
        >
          <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t('vfs.terminal.disabledHint')}</span>
        </div>
      )}

      {/* Output transcript viewport */}
      <div
        ref={outputRef}
        dir="ltr"
        data-testid="vfs-terminal-output"
        className="flex-1 min-h-0 overflow-y-auto px-3 py-2 font-mono text-xs bg-background/50 space-y-2.5"
      >
        {entries.length === 0 ? (
          <div
            data-testid="vfs-terminal-empty"
            className="flex flex-col gap-2 py-2 text-muted-foreground"
          >
            <p className="font-sans text-xs">{t('vfs.terminal.emptyHint')}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              {EXAMPLE_COMMANDS.map((example) => (
                <button
                  key={example}
                  type="button"
                  disabled={isDisabled || isRunning || isResetting}
                  onClick={() => {
                    completionSeqRef.current += 1;
                    pendingCursorRef.current = null;
                    historyIndexRef.current = null;
                    if (candidates.length > 0) setCandidates([]);
                    setInput(example);
                    inputRef.current?.focus();
                  }}
                  className="rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[0.7rem] text-foreground/80 hover:bg-accent hover:text-foreground transition-colors disabled:opacity-50"
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        ) : (
          entries.map((entry) => {
            const duration = formatDuration(entry.durationMs);
            const distinctOutputPath =
              entry.outputFilePath && entry.outputFilePath !== entry.spillPath
                ? entry.outputFilePath
                : undefined;
            const changedFiles = entry.changedFiles ?? [];
            const hasChips = Boolean(entry.spillPath || distinctOutputPath || changedFiles.length > 0);

            return (
              <div
                key={entry.id}
                data-testid="vfs-terminal-entry"
                data-status={entry.status}
                className="space-y-1"
              >
                {/* Executed command line */}
                <div className="flex items-baseline justify-between gap-2">
                  <div className="min-w-0 flex-1 break-all">
                    {entry.cwdLabel && (
                      <span className="text-muted-foreground/80 mr-1.5">{entry.cwdLabel}</span>
                    )}
                    <span className="text-primary/80 select-none mr-1.5" aria-hidden="true">$</span>
                    <span className="text-foreground font-medium">{entry.command}</span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {entry.status === 'running' && (
                      <span className="inline-flex items-center gap-1 text-[0.68rem] text-primary">
                        <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                        <span className="font-sans">{t('vfs.terminal.running')}</span>
                      </span>
                    )}
                    {entry.status === 'cancelled' && (
                      <span
                        data-testid="vfs-terminal-entry-cancelled"
                        className="inline-flex items-center gap-1 rounded border border-border bg-muted px-1.5 py-px font-sans text-[0.68rem] text-muted-foreground"
                      >
                        <Ban className="size-3" aria-hidden="true" />
                        <span>{t('vfs.terminal.cancelled')}</span>
                      </span>
                    )}
                    {entry.status === 'done' && entry.exitCode !== undefined && entry.exitCode !== 0 && (
                      <span
                        data-testid="vfs-terminal-entry-exit"
                        className="rounded border border-warning/35 bg-warning/10 px-1.5 py-px text-[0.68rem] font-medium tabular-nums text-warning"
                      >
                        {t('chat.shell.exitCode', [String(entry.exitCode)])}
                      </span>
                    )}
                    {duration && (
                      <span className="text-[0.68rem] tabular-nums text-muted-foreground/80">
                        {duration}
                      </span>
                    )}
                  </div>
                </div>

                {/* stdout */}
                {entry.stdout.length > 0 && (
                  <pre
                    data-testid="vfs-terminal-entry-stdout"
                    className="whitespace-pre-wrap break-all text-foreground/90 leading-relaxed"
                  >
                    <LinkifiedOutput
                      text={entry.stdout}
                      sessionId={sessionId}
                      baseCwd={entry.baseCwd}
                      onNavigate={onNavigate}
                    />
                  </pre>
                )}

                {/* stderr */}
                {entry.stderr.length > 0 && (
                  <pre
                    data-testid="vfs-terminal-entry-stderr"
                    className="whitespace-pre-wrap break-all rounded border border-destructive/25 bg-destructive/8 px-2 py-1 text-destructive leading-relaxed"
                  >
                    <LinkifiedOutput
                      text={entry.stderr}
                      sessionId={sessionId}
                      baseCwd={entry.baseCwd}
                      onNavigate={onNavigate}
                    />
                  </pre>
                )}

                {/* Execution or security error */}
                {entry.error && (
                  <div
                    data-testid="vfs-terminal-entry-error"
                    data-security-blocked={entry.securityBlocked ? 'true' : undefined}
                    className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-destructive space-y-1"
                  >
                    {entry.securityBlocked && (
                      <div className="flex items-center gap-1 font-sans text-[0.7rem] font-medium">
                        <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('vfs.terminal.securityBlocked')}</span>
                      </div>
                    )}
                    <div className="whitespace-pre-wrap break-all">{entry.error}</div>
                  </div>
                )}

                {/* Spill log, output artifact, and changed-file chips */}
                {hasChips && (
                  <div
                    data-testid="vfs-terminal-entry-chips"
                    className="flex flex-wrap items-center gap-1.5 pt-0.5"
                  >
                    {entry.spillPath && isWorkspacePathForSession(entry.spillPath, sessionId) && (
                      <button
                        type="button"
                        data-testid="vfs-terminal-spill-link"
                        onClick={() => onNavigate(entry.spillPath!)}
                        className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[0.68rem] text-info hover:underline cursor-pointer"
                      >
                        <ScrollText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="font-sans text-muted-foreground">{t('vfs.terminal.spillLog')}</span>
                        <span>{entry.spillPath.split('/').pop()}</span>
                      </button>
                    )}

                    {distinctOutputPath && isWorkspacePathForSession(distinctOutputPath, sessionId) && (
                      <button
                        type="button"
                        data-testid="vfs-terminal-output-chip"
                        onClick={() => onNavigate(distinctOutputPath)}
                        className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[0.68rem] text-info hover:underline cursor-pointer"
                      >
                        <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span>{relativeLabelForPath(distinctOutputPath, workspaceRoot)}</span>
                      </button>
                    )}

                    {changedFiles.map((change) => {
                      const label = relativeLabelForPath(change.path, workspaceRoot);
                      const canNavigate =
                        change.kind !== 'deleted' && isWorkspacePathForSession(change.path, sessionId);
                      const symbol = changeSymbol(change.kind);
                      const tone = changeToneClass(change.kind);

                      if (canNavigate) {
                        return (
                          <button
                            key={`${change.kind}:${change.path}`}
                            type="button"
                            data-testid="vfs-terminal-changed-chip"
                            data-change-kind={change.kind}
                            onClick={() => onNavigate(change.path)}
                            className="inline-flex items-center gap-1 rounded border border-border/60 bg-muted/35 px-1.5 py-0.5 text-[0.68rem] text-info hover:underline cursor-pointer"
                          >
                            <span className={tone} aria-hidden="true">{symbol}</span>
                            <span>{label}</span>
                          </button>
                        );
                      }

                      return (
                        <span
                          key={`${change.kind}:${change.path}`}
                          data-testid="vfs-terminal-changed-label"
                          data-change-kind={change.kind}
                          className="inline-flex items-center gap-1 rounded border border-border/50 bg-muted/25 px-1.5 py-0.5 text-[0.68rem] text-muted-foreground"
                        >
                          <span className={tone} aria-hidden="true">{symbol}</span>
                          <span className={change.kind === 'deleted' ? 'line-through' : ''}>{label}</span>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Multi-match Tab completion candidates strip */}
      {visibleCandidates.length > 0 && (
        <div
          dir="ltr"
          data-testid="vfs-terminal-candidates"
          className="flex flex-wrap items-center gap-1.5 border-t border-border/70 bg-muted/50 px-3 py-1 font-mono text-[0.7rem] text-muted-foreground shrink-0"
        >
          {visibleCandidates.map((candidate) => (
            <span
              key={candidate}
              className="rounded bg-card px-1.5 py-px border border-border/60 text-foreground/90"
            >
              {candidate}
            </span>
          ))}
          {hiddenCandidateCount > 0 && (
            <span className="font-sans text-[0.68rem] text-muted-foreground">
              {t('vfs.terminal.moreCandidates', [String(hiddenCandidateCount)])}
            </span>
          )}
        </div>
      )}

      {/* Command input bar */}
      <div
        dir="ltr"
        className="flex items-start gap-2 border-t border-border bg-card px-3 py-1.5 font-mono text-xs shrink-0"
      >
        <span
          data-testid="vfs-terminal-prompt"
          className="inline-flex items-center gap-1 pt-0.5 text-muted-foreground select-none shrink-0 max-w-[12rem]"
        >
          <span className="truncate">{effectiveRelativeCwd || '/'}</span>
          <span className="text-primary font-semibold">$</span>
        </span>
        <textarea
          ref={inputRef}
          rows={Math.min(4, Math.max(1, input.split('\n').length))}
          value={input}
          disabled={isDisabled}
          readOnly={isRunning}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          aria-label={t('vfs.terminal.title')}
          data-testid="vfs-terminal-input"
          placeholder={t('vfs.terminal.placeholder')}
          onChange={(e) => {
            completionSeqRef.current += 1;
            pendingCursorRef.current = null;
            setInput(e.target.value);
            if (candidates.length > 0) setCandidates([]);
            historyIndexRef.current = null;
          }}
          onKeyDown={handleInputKeyDown}
          className="flex-1 min-w-0 resize-none overflow-y-auto bg-transparent py-0.5 leading-5 text-foreground placeholder:text-muted-foreground/60 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
        />
        {isRunning ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="vfs-terminal-stop"
            aria-label={t('vfs.terminal.stop')}
            title={t('vfs.terminal.stop')}
            className="h-6 px-2 text-destructive hover:text-destructive hover:bg-destructive/10 shrink-0"
            onClick={() => void handleCancel()}
          >
            <Square className="size-3 fill-current" aria-hidden="true" />
            <span className="font-sans text-[0.7rem]">{t('vfs.terminal.stop')}</span>
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="vfs-terminal-run"
            disabled={isDisabled || isResetting || input.trim().length === 0}
            aria-label={t('vfs.terminal.run')}
            title={t('vfs.terminal.run')}
            className="h-6 px-2 text-muted-foreground hover:text-foreground shrink-0"
            onClick={() => void handleSubmit()}
          >
            <CornerDownLeft className="size-3" aria-hidden="true" />
          </Button>
        )}
      </div>
    </section>
  );
}

// ─── 公开 API ───

export {
  TerminalDrawer,
  tokenizeWorkspaceLinks,
};
export type { TerminalDrawerProps };
