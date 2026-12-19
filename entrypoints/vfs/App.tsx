import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { browser } from 'wxt/browser';
import { toast } from 'sonner';
import { mimeFromPath } from '@/lib/content/mime';
import { watchAttachmentPreview, type AttachmentFolder } from '@/lib/ui/attachment-preview';
import { vfs } from '@/lib/persistence/vfs';
import { useDocumentTheme } from '@/hooks/useDocumentTheme';
import { downloadFile } from '@/lib/browser/downloads';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import { Spinner } from '@/components/ui/spinner';
import { t } from '@/lib/i18n';
import {
  GLOBAL_TERMINAL_SESSION_ID,
  readTerminalLaunchParams,
  type TerminalLaunchParams,
} from '@/lib/shell/terminal-protocol';
import {
  dualViewTypeOf,
  getHashPath,
  navigateTo,
  sessionUuidOf,
  workspaceUuidOf,
} from './lib/path-utils';
import { zipDirectory, zipNameFor } from '@/lib/persistence/vfs-download';
import { lookupAttachment } from './lib/attachment-folder';
import { attachmentCrumbs, buildCrumbs, type Crumb } from './lib/breadcrumb';
import { loadView, releaseView } from './lib/load-view';
import { Breadcrumbs } from './ui/Breadcrumbs';
import { DirView } from './ui/DirView';
import { FileEditor, type EditorState } from './ui/FileEditor';
import { FileView } from './ui/FileView';
import { TerminalDrawer } from './ui/TerminalDrawer';
import { Toolbar } from './ui/Toolbar';
import { SelectionToolbar } from './ui/SelectionToolbar';
import { registerPreviewBridge } from './picker-host';
import type { PreviewPick, PreviewSelection } from '@/lib/ui/vfs-preview-protocol';
import { ConfirmOutlet } from '@/components/dialogs/confirm-outlet';
import { isEditableFileType } from '@/lib/ui/editable-file';
import type { DualViewType, ViewMode, ViewState } from './types';

const ATTACHMENT_PREFIX = '#attachment=';
const BRAND_ICON = browser.runtime.getURL('/icon/32.png' as never);

export default function App() {
  const { resolved, ready: themeReady } = useDocumentTheme();
  const [view, setView] = useState<ViewState>(() => location.hash.startsWith(ATTACHMENT_PREFIX)
    ? { kind: 'loading', path: '', local: {} }
    : { kind: 'loading', path: getHashPath() });
  const [refreshVersion, setRefreshVersion] = useState(0);
  // 下载忙碌标志放在 `view` 之外：在 `/prompts` 上发起的打包即使用户中途导航走了也
  // 必须继续（显式下载不打断）。handler 在点击时从闭包捕获目标路径，与后续 view 无关。
  const [isDownloading, setIsDownloading] = useState(false);
  const [mode, setMode] = useState<ViewMode>('preview');
  const [editorState, setEditorState] = useState<EditorState>({ status: 'idle', dirty: false });
  // HTML 预览沙箱中继：划词选区（宿主视口坐标）与指针选取请求 / 提示。
  const [previewSelection, setPreviewSelection] = useState<PreviewSelection | null>(null);
  const [previewPicker, setPreviewPicker] = useState<{ hint: string } | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalPrefill, setTerminalPrefill] = useState<{
    sessionId: string;
    command?: string;
    cwd?: string;
    nonce: number;
  } | null>(null);

  const main = useRef<HTMLElement>(null);
  const refreshViewRef = useRef<(() => void) | null>(null);
  const pendingReleaseRef = useRef<ViewState[]>([]);
  const pendingLaunchRef = useRef<TerminalLaunchParams | null>(
    readTerminalLaunchParams(window.location.search),
  );
  const activeSessionId = !view.local ? sessionUuidOf(view.path) : null;
  // 任意 VFS 目录都可打开终端：对话文件夹内复用该对话的终端，其他目录使用独立终端。
  const terminalSessionId = !view.local ? (activeSessionId ?? GLOBAL_TERMINAL_SESSION_ID) : null;
  const currentDir = view.kind === 'dir' ? view.path : (view.path.slice(0, view.path.lastIndexOf('/')) || '/');

  // 静默刷新替换掉的旧视图资源（blob URL / pdf.js 文档）延迟到新视图 commit 之后释放，
  // 避免旧 FileView / PdfView 尚未卸载前底层句柄已被销毁。
  useEffect(() => {
    if (pendingReleaseRef.current.length === 0) return;
    const stale = pendingReleaseRef.current.splice(0);
    for (const item of stale) {
      releaseView(item);
    }
  }, [view]);

  // 进入合法会话工作区时消费一次 `?terminal=1&cmd=...&cwd=...` 启动参数并清理查询串；
  // 离开会话工作区时收起终端抽屉并清空预填状态。
  useEffect(() => {
    if (!terminalSessionId) {
      pendingLaunchRef.current = null;
      setTerminalOpen(false);
      setTerminalPrefill(null);
      return;
    }
    if (!activeSessionId) return;
    const launch = pendingLaunchRef.current;
    if (launch?.openTerminal) {
      pendingLaunchRef.current = null;
      setTerminalOpen(true);
      if (launch.command || launch.cwd) {
        setTerminalPrefill((prev) => ({
          sessionId: activeSessionId,
          command: launch.command,
          cwd: launch.cwd,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      }
      if (window.location.search) {
        window.history.replaceState(null, '', window.location.pathname + window.location.hash);
      }
    }
  }, [activeSessionId, terminalSessionId]);

  const handleWorkspaceMutated = useCallback(() => {
    refreshViewRef.current?.();
  }, []);

  const handleCloseTerminal = useCallback(() => {
    setTerminalOpen(false);
    setTerminalPrefill(null);
  }, []);

  const handleToggleTerminal = useCallback(() => {
    // 打开时从文件管理器当前目录开始。
    if (!terminalOpen && terminalSessionId) {
      setTerminalPrefill((p) => ({ sessionId: terminalSessionId, cwd: currentDir, nonce: (p?.nonce ?? 0) + 1 }));
    } else {
      setTerminalPrefill(null);
    }
    setTerminalOpen(!terminalOpen);
  }, [terminalOpen, terminalSessionId, currentDir]);

  const handlePrefillConsumed = useCallback(() => {
    setTerminalPrefill((prev) => (prev?.sessionId === terminalSessionId ? null : prev));
  }, [terminalSessionId]);

  // 沙箱指针选取桥：picker-host 收到 sidepanel 的 enter-iframe 后经这里把选取转进沙箱。
  const previewActiveRef = useRef(false);
  const handlePreviewPick = useCallback((pick: PreviewPick) => {
    setPreviewPicker(null);
    // 与网页选取结果同形（cebian:picker-result 契约）：rect 已由 HtmlPreview 换算成
    // 宿主视口坐标；sidepanel 从 sender.tab 补齐 tabId / tabUrl / windowId。
    void browser.runtime.sendMessage({
      type: 'cebian:picker-result',
      selector: pick.selector,
      tagName: pick.tagName,
      path: pick.path,
      attributes: pick.attributes,
      textContent: pick.textContent,
      rect: pick.rect,
    }).catch(() => {});
  }, []);
  const handlePreviewPickCancel = useCallback(() => {
    setPreviewPicker(null);
    void browser.runtime.sendMessage({ type: 'cebian:picker-cancel' }).catch(() => {});
  }, []);

  useEffect(() => registerPreviewBridge((action, hint) => {
    if (!previewActiveRef.current) return false;
    if (action === 'start') setPreviewPicker({ hint: hint ?? '' });
    else setPreviewPicker(null);
    return true;
  }), []);

  useLayoutEffect(() => {
    if (main.current && view.local) main.current.scrollTop = view.local.folder?.scrollTop ?? 0;
  }, [view]);

  useEffect(() => {
    if (!themeReady) return;
    let release = () => {};

    function loadPath() {
      release();
      const controller = new AbortController();
      const { signal } = controller;
      let held: ViewState | undefined;
      let unsubscribe: (() => void) | undefined;
      let pending: AbortController | undefined;
      function clearView() {
        pending?.abort();
        if (held) releaseView(held);
        held = undefined;
        if (pendingReleaseRef.current.length > 0) {
          for (const stale of pendingReleaseRef.current.splice(0)) {
            releaseView(stale);
          }
        }
      }

      release = () => {
        controller.abort();
        unsubscribe?.();
        clearView();
      };

      async function render(
        source: File | string,
        extracted?: string,
        member?: Pick<ViewState, 'path' | 'local'>,
        preservePrevious = false,
      ) {
        const request = new AbortController();
        pending = request;
        const next = await loadView(source, request.signal, extracted);
        // 切换标签内容或草稿失效后，迟到的解析结果只能释放。
        if (request.signal.aborted || signal.aborted) return releaseView(next);
        const prevHeld = preservePrevious ? held : undefined;
        held = member ? { ...next, path: member.path, local: { ...next.local, ...member.local } } : next;
        if (prevHeld) pendingReleaseRef.current.push(prevHeld);
        if (preservePrevious) setRefreshVersion((v) => v + 1);
        setView(held);
      }

      // 终端执行写命令后在原地静默刷新当前目录/文件视图：保留旧视图直至新视图就绪，不闪烁 loading。
      refreshViewRef.current = () => {
        if (signal.aborted || location.hash.startsWith(ATTACHMENT_PREFIX)) return;
        pending?.abort();
        void render(getHashPath(), undefined, undefined, true);
      };

      function browse(snapshot: AttachmentFolder) {
        const { name, files } = snapshot;
        const positions = new Map<string, number>();
        let directory: string | undefined;
        function navigate(path: string) {
          if (signal.aborted) return;
          const item = lookupAttachment(files, path);
          if (!item) return;
          if (directory) positions.set(directory, main.current?.scrollTop ?? 0);
          clearView();
          setMode('preview');
          const folder = { name, navigate, scrollTop: positions.get(path) ?? 0 };
          if ('entries' in item) {
            directory = path;
            setView({ kind: 'dir', path, entries: item.entries, local: { signal, root: path === '/' ? snapshot : undefined, folder: { ...folder, count: item.count } } });
            return;
          }
          directory = undefined;
          const file = new File([item.blob], path.slice(path.lastIndexOf('/') + 1), { type: mimeFromPath(path) });
          const member = { path, local: { folder, signal } };
          setView({ kind: 'loading', ...member });
          void render(file, item.extracted, member);
        }
        navigate('/');
      }

      setMode('preview');
      if (location.hash.startsWith(ATTACHMENT_PREFIX)) {
        const id = location.hash.slice(ATTACHMENT_PREFIX.length);
        setView({ kind: 'loading', path: '', local: {} });
        unsubscribe = watchAttachmentPreview(id, (file, extracted, format) => {
          void render(file, extracted, { path: file.name, local: { signal, format } });
        }, () => {
          if (signal.aborted) return;
          release();
          setView({ kind: 'error', path: '', local: {}, message: t('vfs.attachmentExpired') });
        }, browse);
        return;
      }
      const path = getHashPath();
      setView(prev => ({
        kind: 'loading', path,
        session: prev.session?.id === sessionUuidOf(path) ? prev.session : undefined,
      }));
      void render(path);
    }

    loadPath();
    window.addEventListener('hashchange', loadPath);
    return () => {
      refreshViewRef.current = null;
      release();
      window.removeEventListener('hashchange', loadPath);
    };
  }, [themeReady]);

  // ── 下载（文件或打包的文件夹）──
  //
  // 第一个 await 之前把 `view` 快照成常量，避免并发 hashchange 把下载导向别的路径。
  // 有意不在导航时中止——见 `isDownloading` 的声明注释。
  async function handleDownload() {
    if (isDownloading) return;
    const snapshot = view;
    if (!snapshot.local?.file && snapshot.kind !== 'file' && snapshot.kind !== 'dir') return;

    setIsDownloading(true);
    try {
      if (snapshot.local) {
        const file = snapshot.local.file;
        if (file) await downloadFile(file.name, file, file.type);
      } else if (snapshot.kind === 'file') {
        const data = (await vfs.readFile(snapshot.path)) as unknown as Uint8Array;
        const name = snapshot.path.split('/').pop() || 'file';
        // 包成 Blob——`downloadFile` 接受 ArrayBuffer/Blob/string 而不直接接受 Uint8Array。
        // `as BlobPart` 见 load-view.ts 同处注释。通用 octet-stream 防止浏览器改写扩展名
        // （如 .md → .txt）。
        await downloadFile(name, new Blob([data as BlobPart], { type: 'application/octet-stream' }), 'application/octet-stream');
      } else if (snapshot.kind === 'dir') {
        const data = await zipDirectory(snapshot.path);
        await downloadFile(zipNameFor(snapshot.path), new Blob([data as BlobPart], { type: 'application/zip' }), 'application/zip');
      }
    } catch (err) {
      console.error('[vfs.download]', err);
      toast.error(t('common.downloadFailed'));
    } finally {
      setIsDownloading(false);
    }
  }

  // ── 渲染 ──

  // 加载态且没有继承到会话标签时，会话段只显示短 ID（标签还没查回来，不是会话已删）。
  const crumbs = useMemo<Crumb[]>(() => {
    if (view.local) return attachmentCrumbs(view.path, view.kind === 'dir', view.local.folder?.name);
    return buildCrumbs(
      view.path,
      view.kind === 'dir' ? true : view.kind === 'file' ? false : undefined,
      view.kind === 'loading' && !view.session ? 'pending' : view.session,
    );
  }, [view]);
  const dualType: DualViewType | null = view.kind === 'file' ? dualViewTypeOf(view.media) : null;
  const editableFile = view.kind === 'file' && !view.local && isEditableFileType(view.media.type);
  // 划词工具条只服务真实 VFS 文件（目录 / 附件快照不弹）；HTML 预览的划词走沙箱中继。
  const selectionPath = view.kind === 'file' && !view.local ? view.path : undefined;
  const htmlPreview = view.kind === 'file' && view.media.type === 'html' && mode === 'preview';
  // 沙箱选取桥只在「真实 VFS 文件的 HTML 预览」时接管（附件快照 / Firefox 静态沙箱不接）。
  previewActiveRef.current = htmlPreview && !view.local;
  // 离开 HTML 预览（切文件 / 切源码视图）时收起沙箱选区与选取态。
  useEffect(() => {
    if (!htmlPreview) {
      setPreviewSelection(null);
      setPreviewPicker(null);
    }
  }, [htmlPreview, view.path]);
  const htmlRelay = htmlPreview && !view.local ? {
    onSelect: setPreviewSelection,
    onPick: handlePreviewPick,
    onPickCancel: handlePreviewPickCancel,
    pickerRequest: previewPicker,
  } : undefined;

  if (!themeReady) return null;

  // 主区域是滚动容器；填满型视图（媒体 / 占位 / HTML 预览）用 absolute inset-0 铺满它，
  // PDF 视图为了做 IntersectionObserver 的 root 自带一层滚动容器。
  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex flex-col h-screen text-foreground">
        <header className="flex items-center gap-3 pl-3 pr-3.5 h-[46px] border-b border-border shrink-0">
          <img src={BRAND_ICON} alt="Cebian" title="Cebian" className="size-6 rounded-md shrink-0" />
          <div className="h-4 w-px bg-border shrink-0" />
          <div className="flex-1 min-w-0">
            <Breadcrumbs crumbs={crumbs} onNavigate={view.local?.folder?.navigate} />
          </div>
          <Toolbar
            view={view}
            mode={dualType ? mode : undefined}
            onModeChange={setMode}
            isDownloading={isDownloading}
            onDownload={handleDownload}
            terminalOpen={Boolean(terminalSessionId && terminalOpen)}
            onToggleTerminal={terminalSessionId ? handleToggleTerminal : undefined}
            editorState={editableFile ? editorState : undefined}
          />
        </header>

        <main ref={main} className="flex-1 min-h-0 overflow-auto relative">
          {view.kind === 'loading' && (
            <div className="flex items-center justify-center py-20">
              <Spinner className="size-5 text-primary" aria-label={t('common.loading')} />
            </div>
          )}

          {view.kind === 'dir' && (
            <div className="max-w-3xl mx-auto px-5 py-5">
              <DirView
                path={view.path}
                entries={view.entries}
                onNavigate={view.local?.folder?.navigate}
                workspaceLabels={view.workspaceLabels}
                workspaceRow={workspaceUuidOf(view.path) ? view.session : undefined}
              />
            </div>
          )}

          {view.kind === 'file' && (
            editableFile ? (
              <FileEditor
                key={view.path}
                path={view.path}
                media={view.media}
                mode={mode}
                isDark={resolved === 'dark'}
                onStateChange={setEditorState}
                onModeChange={setMode}
                htmlRelay={htmlRelay}
              />
            ) : (
              <FileView
                key={view.media.type === 'pdf' || view.media.type === 'spreadsheet' ? refreshVersion : undefined}
                path={view.path}
                media={view.media}
                mode={mode}
                htmlRelay={htmlRelay}
              />
            )
          )}

          {view.kind === 'error' && (
            <div className="flex flex-col items-center justify-center py-20 gap-3">
              <div className="h-12 w-12 rounded-full bg-destructive/10 flex items-center justify-center">
                <span className="text-destructive text-lg">!</span>
              </div>
              <p className="text-sm text-muted-foreground">{view.message}</p>
              {!view.local && (
                <button
                  onClick={() => navigateTo('/')}
                  className="mt-2 text-xs text-primary hover:underline"
                >
                  {t('vfs.backToRoot')}
                </button>
              )}
            </div>
          )}
        </main>

        <SelectionToolbar root={main} path={selectionPath} htmlPreview={htmlPreview} previewSelection={previewSelection} />

        {terminalSessionId && terminalOpen && (
          <TerminalDrawer
            key={terminalSessionId}
            sessionId={terminalSessionId}
            onClose={handleCloseTerminal}
            onNavigate={navigateTo}
            onWorkspaceMutated={handleWorkspaceMutated}
            prefillCommand={terminalPrefill?.sessionId === terminalSessionId ? terminalPrefill.command : undefined}
            prefillCwd={terminalPrefill?.sessionId === terminalSessionId ? terminalPrefill.cwd : undefined}
            prefillNonce={terminalPrefill?.sessionId === terminalSessionId ? terminalPrefill.nonce : undefined}
            onPrefillConsumed={handlePrefillConsumed}
          />
        )}
        <Toaster theme={resolved} />
        <ConfirmOutlet />
      </div>
    </TooltipProvider>
  );
}
