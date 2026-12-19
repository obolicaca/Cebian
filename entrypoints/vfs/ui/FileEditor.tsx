/**
 * FileEditor — VFS 文本文件的编辑宿主。
 *
 * 持有共享自动保存管线（useFileAutosave），把编辑内容喂给 FileView 的源码视图；
 * 订阅 vfs 变更广播处理外部修改：无未保存改动 → 静默对齐/刷新；有未保存改动 →
 * 冲突确认（确认 = 加载最新，取消 = 保留我的并覆盖落盘）。保存状态经 onSaveState
 * 上报给页头 Toolbar 展示。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { vfs, type VfsChangeEvent } from '@/lib/persistence/vfs';
import { resolveExternalChange } from '@/lib/persistence/edit-conflict';
import { useFileAutosave, type SaveStatus } from '@/hooks/useFileAutosave';
import { showConfirm } from '@/lib/ui/dialog';
import { t } from '@/lib/i18n';
import { FileView, type FileEditorBinding, type HtmlRelayBinding } from './FileView';
import type { FileMedia, ViewMode } from '../types';

interface EditorState {
  status: SaveStatus;
  dirty: boolean;
}

interface FileEditorProps {
  path: string;
  media: FileMedia;
  mode: ViewMode;
  isDark: boolean;
  /** 保存状态变化时上报（页头状态条）。 */
  onStateChange: (state: EditorState) => void;
  /** 预览点击跳源码视图时切换视图模式。 */
  onModeChange: (mode: ViewMode) => void;
  /** HTML 预览沙箱的交互中继（划词 / 指针选取）。 */
  htmlRelay?: HtmlRelayBinding;
}

function FileEditor({ path, media, mode, isDark, onStateChange, onModeChange, htmlRelay }: FileEditorProps) {
  const { body, setBody, loading, loadFailed, status, dirty, saveAs, replace, adoptBaseline, snapshot } =
    useFileAutosave(path);

  // 读取失败（文件被删/权限异常）不进入编辑：显示占位，避免把空内容自动写回凭空建文件。
  const editable = !loadFailed;

  const actionsRef = useRef({ saveAs, replace, adoptBaseline, snapshot });
  actionsRef.current = { saveAs, replace, adoptBaseline, snapshot };
  const conflictOpenRef = useRef(false);
  // 冲突确认打开期间冻结编辑输入，避免用户在二选一背后继续改内容导致语义漂移。
  const [conflictOpen, setConflictOpen] = useState(false);

  useEffect(() => {
    onStateChange({ status, dirty });
  }, [status, dirty, onStateChange]);

  useEffect(() => {
    let disposed = false;
    const handleChange = (event: VfsChangeEvent) => {
      if (disposed || (event.kind === 'write' && event.metadataOnly)) return;
      const affectsPath = event.path === path || (event.kind === 'rename' && event.oldPath === path);
      if (!affectsPath) return;
      void (async () => {
        let external: string | null = null;
        try {
          external = await vfs.readFile(path, 'utf8') as unknown as string;
        } catch {
          external = null;
        }
        if (disposed) return;
        const current = actionsRef.current.snapshot();
        // 外部内容与本地待存内容一致（本视图自己的落盘回声）：对齐基线即可。
        if (external !== null && external === current.body) {
          actionsRef.current.adoptBaseline(external);
          return;
        }
        const action = resolveExternalChange({ dirty: current.dirty, externalContent: external, savedContent: current.savedContent });
        if (action === 'ignore' || action === 'missing') return;
        if (action === 'reload') {
          actionsRef.current.replace(external as string);
          return;
        }
        if (conflictOpenRef.current) return;
        conflictOpenRef.current = true;
        setConflictOpen(true);
        try {
          const loadLatest = await showConfirm({
            title: t('vfs.editor.conflictTitle'),
            description: t('vfs.editor.conflictDescription'),
            confirmText: t('vfs.editor.loadLatest'),
            cancelText: t('vfs.editor.keepMine'),
          });
          if (disposed) return;
          if (loadLatest) {
            actionsRef.current.replace(external as string);
          } else {
            await actionsRef.current.saveAs();
          }
        } finally {
          conflictOpenRef.current = false;
          if (!disposed) setConflictOpen(false);
        }
      })();
    };
    const off = vfs.onChange(handleChange);
    return () => {
      disposed = true;
      off();
    };
  }, [path]);

  const handleChange = useCallback((value: string) => setBody(value), [setBody]);

  const editor: FileEditorBinding = {
    content: loading && 'content' in media ? media.content : body,
    onChange: handleChange,
    isDark,
    readOnly: loading || !editable || conflictOpen,
    onEditSource: () => onModeChange('source'),
  };

  if (loadFailed) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-muted-foreground">
        {t('vfs.editor.loadFailed')}
      </div>
    );
  }

  return (
    <FileView
      path={path}
      media={media}
      mode={mode}
      editor={editor}
      htmlRelay={htmlRelay}
    />
  );
}

export { FileEditor };
export type { EditorState };
