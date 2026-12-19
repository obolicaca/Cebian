/**
 * useFileAutosave — VFS 文本文件的共享自动保存管线（设置页编辑器与 VFS 编辑视图共用）。
 *
 * 保存策略：
 * - 停止输入约 1 秒后防抖落盘；Ctrl/Cmd+S、切文件、页面隐藏/关闭、卸载时立即落盘。
 * - `loadedPathRef` 守卫：加载窗口期内拒绝写盘，防止上一个文件的内容写入新文件。
 * - 保存状态（saving/saved/error）+ dirty 供 UI 展示；写失败 toast，但不阻塞继续编辑。
 * - `adoptBaseline` 供外部变更判定为可忽略（自写回声）时静默对齐已保存基线；
 *   `replace` 供外部刷新/冲突解决把编辑器内容整体替换为新基线（取消待存防抖）；
 *   `saveAs` 供冲突解决"保留我的"把当前内容写成新基线并落盘。
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import { vfs } from '@/lib/persistence/vfs';
import { t } from '@/lib/i18n';

const AUTOSAVE_DEBOUNCE_MS = 1000;
const SAVED_FADE_MS = 2000;

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

interface FileAutosaveOptions {
  /** 每次成功落盘后回调（含切文件快照落盘）。 */
  onSave?: () => void;
}

function useFileAutosave(filePath: string | undefined, options: FileAutosaveOptions = {}) {
  const [body, setBody] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [status, setStatus] = useState<SaveStatus>('idle');

  const filePathRef = useRef(filePath);
  const bodyRef = useRef(body);
  const savedRef = useRef(savedContent);
  const loadFailedRef = useRef(loadFailed);
  const optionsRef = useRef(options);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 当前 body/savedContent 实际归属的文件路径。只在读取成功后设置；
  // flush 在它匹配当前 filePath 之前拒绝写盘，防止切换窗口期串写。
  const loadedPathRef = useRef<string | undefined>(undefined);
  filePathRef.current = filePath;
  bodyRef.current = body;
  savedRef.current = savedContent;
  loadFailedRef.current = loadFailed;
  optionsRef.current = options;

  const dirty = !!filePath && body !== savedContent;

  // 外部变更判定用的同步快照：vfs 广播在同上下文是同步派发，可能先于 React 提交到达，
  // 判定必须读 ref 里的即时值而不是上一轮渲染的 state。
  const snapshot = useCallback(() => ({
    body: bodyRef.current,
    savedContent: savedRef.current,
    dirty: !!filePathRef.current && bodyRef.current !== savedRef.current,
  }), []);

  const reportSaveError = useCallback((err: unknown) => {
    console.error('[useFileAutosave] save failed', err);
    toast.error(t('vfs.editor.saveFailed'), {
      description: err instanceof Error ? err.message : String(err),
    });
  }, []);

  // 写盘主体：成功/失败路径共用，守卫差异留在 flush / saveAs。
  const writeCurrent = useCallback(async (path: string, content: string): Promise<void> => {
    setStatus('saving');
    try {
      await vfs.writeFile(path, content);
      if (path === filePathRef.current) {
        setSavedContent(content);
        setLoadFailed(false);
        setStatus('saved');
      }
      optionsRef.current.onSave?.();
    } catch (err) {
      setStatus('error');
      reportSaveError(err);
    }
  }, [reportSaveError]);

  const flush = useCallback(async (targetPath?: string): Promise<void> => {
    const path = targetPath ?? filePathRef.current;
    if (!path) return;
    // 读取失败的文件一律拒绝写盘：空内容会被当成"未改动"，兜底 flush 会凭空重建幽灵文件。
    if (loadFailedRef.current) return;
    const content = bodyRef.current;
    if (path !== loadedPathRef.current) return;
    if (path !== filePathRef.current) return;
    if (content === savedRef.current) return;
    await writeCurrent(path, content);
  }, [writeCurrent]);

  // 切文件时按值落盘上一个文件的待存内容。flush 的守卫在切换后已不成立
  // （filePathRef 已指向新文件），这里按快照直接写；文件已被改名/删除则放弃，
  // 避免把旧路径重新创建成幽灵文件。
  const flushSnapshot = useCallback(async (path: string, content: string, saved: string): Promise<void> => {
    if (content === saved) return;
    if (!(await vfs.exists(path))) return;
    try {
      await vfs.writeFile(path, content);
      optionsRef.current.onSave?.();
    } catch (err) {
      reportSaveError(err);
    }
  }, [reportSaveError]);

  const cancelPendingFlush = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  // 冲突解决"保留我的"：把当前内容写成新基线并立即落盘（即使内容与旧基线相同）。
  const saveAs = useCallback(async (): Promise<void> => {
    const path = filePathRef.current;
    if (!path || path !== loadedPathRef.current) return;
    cancelPendingFlush();
    await writeCurrent(path, bodyRef.current);
  }, [cancelPendingFlush, writeCurrent]);

  // 外部刷新 / 冲突解决：把编辑器内容整体替换为新基线，丢弃待存防抖。
  const replace = useCallback((content: string) => {
    cancelPendingFlush();
    setBody(content);
    setSavedContent(content);
    setLoadFailed(false);
    setStatus('idle');
  }, [cancelPendingFlush]);

  // 外部变更与本地待存内容一致（自写回声）：只对齐基线，不动正文、不打断输入。
  const adoptBaseline = useCallback((content: string) => {
    setSavedContent(content);
    setLoadFailed(false);
  }, []);

  useEffect(() => {
    const prevPath = loadedPathRef.current;
    if (prevPath) {
      void flushSnapshot(prevPath, bodyRef.current, savedRef.current);
    }
    cancelPendingFlush();

    if (!filePath) {
      loadedPathRef.current = undefined;
      setBody('');
      setSavedContent('');
      setStatus('idle');
      return;
    }

    let cancelled = false;
    setLoading(true);
    setStatus('idle');
    setLoadFailed(false);
    loadedPathRef.current = undefined;
    (async () => {
      try {
        const raw = await vfs.readFile(filePath, 'utf8');
        const content = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
        if (cancelled || filePath !== filePathRef.current) return;
        setSavedContent(content);
        setBody(content);
        loadedPathRef.current = filePath;
      } catch {
        if (cancelled) return;
        setBody('');
        setSavedContent('');
        setLoadFailed(true);
        loadedPathRef.current = filePath;
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [filePath, flushSnapshot, cancelPendingFlush]);

  useEffect(() => {
    if (!filePath) return;
    if (body === savedContent) return;
    setStatus('idle');
    cancelPendingFlush();
    const pathAtSchedule = filePath;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void flush(pathAtSchedule);
    }, AUTOSAVE_DEBOUNCE_MS);
    return cancelPendingFlush;
  }, [body, filePath, savedContent, flush, cancelPendingFlush]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 's') {
        event.preventDefault();
        cancelPendingFlush();
        void flush();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [flush, cancelPendingFlush]);

  useEffect(() => {
    const maybeFlush = () => {
      if (bodyRef.current !== savedRef.current && filePathRef.current) {
        void flush();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') maybeFlush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('beforeunload', maybeFlush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('beforeunload', maybeFlush);
    };
  }, [flush]);

  useEffect(() => {
    return () => {
      if (bodyRef.current !== savedRef.current && filePathRef.current) {
        void flush(filePathRef.current);
      }
    };
  }, [flush]);

  useEffect(() => {
    if (status !== 'saved') return;
    const timer = setTimeout(() => setStatus('idle'), SAVED_FADE_MS);
    return () => clearTimeout(timer);
  }, [status]);

  return { body, setBody, savedContent, loading, loadFailed, status, dirty, saveAs, replace, adoptBaseline, snapshot };
}

/** 保存状态条文案：saving > error > 未保存 > saved 淡出。 */
function saveStatusLabel(status: SaveStatus, dirty: boolean): string {
  if (status === 'saving') return t('vfs.editor.saving');
  if (status === 'error') return t('vfs.editor.saveFailed');
  if (dirty) return t('vfs.editor.unsaved');
  if (status === 'saved') return t('vfs.editor.saved');
  return '';
}

export { useFileAutosave, saveStatusLabel };
export type { SaveStatus, FileAutosaveOptions };
