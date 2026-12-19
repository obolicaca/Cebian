/**
 * EditorPanel — VFS file editor with auto-save.
 *
 * 保存管线（防抖落盘 / Ctrl+S / 兜底 flush / 防串文件守卫）由共享的
 * useFileAutosave 承载；本组件只负责加载后的视图编排与状态展示。
 */
import { lazy, Suspense, useState, useEffect } from 'react';
import { classifyFile, fileExtension } from '@/lib/ui/vfs-file-display';
import { HtmlPreview } from '@/entrypoints/vfs/ui/views/HtmlPreview';
import { SettingsFilePreview } from './SettingsFilePreview';

const MarkdownView = lazy(() => import('@/entrypoints/vfs/ui/views/MarkdownView').then(m => ({ default: m.MarkdownView })));
const StructuredView = lazy(() => import('@/entrypoints/vfs/ui/views/StructuredView'));
import { CodeMirrorEditor } from '@/components/editor/CodeMirrorEditor';
import type { TemplateScene } from '@/lib/ai-config/template';
import { useFileAutosave, saveStatusLabel } from '@/hooks/useFileAutosave';
import { editorLanguageOf } from '@/lib/ui/editable-file';
import { cn } from '@/lib/utils';
import { t } from '@/lib/i18n';

interface EditorPanelProps {
  /** Full VFS path to edit. */
  filePath?: string;
  /** Root path for computing relative breadcrumb. */
  rootPath?: string;
  /** Theme for CodeMirror. */
  isDark: boolean;
  /** Enable {{variable}} template highlighting + autocomplete. */
  templateVarScene?: TemplateScene;
  /** Called after a successful save. */
  onSave?: () => void;
}

export function EditorPanel(props: EditorPanelProps) {
  const kind = classifyFile(props.filePath ?? '');
  if (props.filePath && ['binary', 'document', 'pdf', 'audio', 'video', 'image'].includes(kind)) {
    return <SettingsFilePreview path={props.filePath} />;
  }
  return <TextEditorPanel {...props} />;
}

function TextEditorPanel({ filePath, rootPath, isDark, templateVarScene, onSave }: EditorPanelProps) {
  const [source, setSource] = useState(false);
  const kind = classifyFile(filePath ?? '');
  const dual = ['markdown', 'structured', 'html', 'svg'].includes(kind);
  const { body, setBody, loading, status, dirty } = useFileAutosave(filePath, { onSave });

  const language = filePath ? editorLanguageOf(fileExtension(filePath)) : 'markdown';

  // 切文件时回到预览视图（保存管线由 hook 负责，这里只重置视图状态）
  useEffect(() => {
    setSource(false);
  }, [filePath]);

  // ─── Render ───

  if (!filePath) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground text-sm">
        {t('settings.editor.selectFile')}
      </div>
    );
  }

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground text-sm">
        {t('common.loading')}
      </div>
    );
  }

  // Compute breadcrumb segments relative to rootPath
  const breadcrumb = (() => {
    const base = rootPath ?? '';
    const rel = base && filePath.startsWith(base + '/') ? filePath.substring(base.length + 1) : filePath;
    return rel.split('/');
  })();

  const statusLabel = saveStatusLabel(status, dirty);

  const statusClass =
    status === 'error' ? 'text-destructive'
    : status === 'saved' ? 'text-muted-foreground'
    : 'text-muted-foreground/70';

  return (
    <div className="flex flex-col h-full">
      {/* Breadcrumb + save status */}
      <div className="flex items-center gap-2 px-3 py-1.5 text-xs border-b border-border shrink-0 overflow-hidden">
        <div className="flex items-center gap-1 min-w-0 flex-1 text-muted-foreground">
          {breadcrumb.map((seg, i) => (
            <span key={i} className="flex items-center gap-1 min-w-0">
              {i > 0 && <span className="text-muted-foreground/50">/</span>}
              <span className={i === breadcrumb.length - 1 ? 'text-foreground font-medium truncate' : 'truncate'}>{seg}</span>
            </span>
          ))}
        </div>
        {dual && <div role="group" aria-label={t('vfs.viewMode')} className="inline-flex rounded-md border bg-muted p-0.5">
          {(['preview', 'source'] as const).map(mode => <button key={mode} type="button" aria-pressed={source === (mode === 'source')}
            className="rounded px-2 py-0.5 aria-pressed:bg-card aria-pressed:shadow-xs" onClick={() => setSource(mode === 'source')}>
            {t(mode === 'preview' ? 'vfs.preview' : 'vfs.source')}
          </button>)}
        </div>}
        {statusLabel && (
          <span className={cn('shrink-0 text-[11px] transition-opacity', statusClass)}>
            {statusLabel}
          </span>
        )}
      </div>

      <div className="relative flex-1 min-h-0 overflow-auto">
        {dual && !source ? <Suspense fallback={<p className="p-3">{t('common.loading')}</p>}>
          {kind === 'markdown' && <MarkdownView content={body} />}
          {kind === 'structured' && <StructuredView ext={fileExtension(filePath)} content={body} />}
          {kind === 'html' && <HtmlPreview html={body} title={filePath} />}
          {kind === 'svg' && <img alt={breadcrumb.at(-1)} className="mx-auto max-h-full max-w-full" src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(body)} />}
        </Suspense> : <CodeMirrorEditor
          value={body}
          onChange={setBody}
          language={language}
          isDark={isDark}
          templateVarScene={templateVarScene}
          className="h-full"
        />}
      </div>
    </div>
  );
}
