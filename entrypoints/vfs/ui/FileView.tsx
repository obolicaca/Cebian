import { Suspense, lazy } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { CodeMirrorEditor } from '@/components/editor/CodeMirrorEditor';
import { t } from '@/lib/i18n';
import { formatBytes } from '@/lib/utils';
import { editorLanguageOf } from '@/lib/ui/editable-file';
import type { PreviewPick, PreviewSelection } from '@/lib/ui/vfs-preview-protocol';
import type { FileMedia, ViewMode } from '../types';
import { CodeView } from './views/CodeView';
import { HtmlPreview } from './views/HtmlPreview';

import { MediaView } from './views/MediaView';
import { MarkdownEditView } from './views/MarkdownEditView';
import { PdfView } from './views/PdfView';
import { Placeholder } from './views/Placeholder';
import { TextView } from './views/TextView';
import { fileExtension } from '../lib/path-utils';
import { supportsHtmlPreviewScripts } from '../lib/preview-capabilities';
import { WorkbookView } from './views/WorkbookView';

const StructuredView = lazy(() => import('./views/StructuredView'));

// Markdown 渲染器（react-markdown + KaTeX 等，约 350 kB）只有打开 .md 时才需要，按需加载，
// 别让代码 / HTML / PDF 文件的首屏为它买单。
const MarkdownView = lazy(() => import('./views/MarkdownView').then((m) => ({ default: m.MarkdownView })));

/** 编辑绑定：由 FileEditor 注入。存在时源码类视图渲染为可编辑编辑器。 */
interface FileEditorBinding {
  content: string;
  onChange: (value: string) => void;
  isDark: boolean;
  readOnly?: boolean;
  /** 点击预览跳到可编辑源码视图（JSON/YAML/SVG 等）。 */
  onEditSource?: () => void;
}

/** HTML 预览沙箱的交互中继（划词 / 指针选取），由 App 注入。 */
interface HtmlRelayBinding {
  onSelect?: (selection: PreviewSelection | null) => void;
  onPick?: (pick: PreviewPick) => void;
  onPickCancel?: () => void;
  pickerRequest?: { hint: string } | null;
}

/** 源码编辑器：有编辑绑定用 CodeMirror，否则保持只读高亮视图（设置页预览等场景）。 */
function SourceView({ content, lines, bytes, lang, editor }: {
  content: string;
  lines: number;
  bytes: number;
  lang?: string;
  editor?: FileEditorBinding;
}) {
  if (!editor) return <CodeView content={content} lines={lines} bytes={bytes} lang={lang} />;
  return (
    <div data-quote-source="" className="absolute inset-0">
      <CodeMirrorEditor
        value={editor.content}
        onChange={editor.onChange}
        language={lang ? editorLanguageOf(lang) : undefined}
        isDark={editor.isDark}
        readOnly={editor.readOnly}
        className="absolute inset-0"
      />
    </div>
  );
}

/** 文件正文的分发器：按 media 类型选视图。没有外框、没有自己的头——文件名在面包屑，
 *  元信息与操作在页头 Toolbar，正文直接落在主区域（主区域是唯一滚动容器）。 */
function FileView({ path, media, mode, editor, htmlRelay }: {
  path: string;
  media: FileMedia;
  mode: ViewMode;
  editor?: FileEditorBinding;
  htmlRelay?: HtmlRelayBinding;
}) {
  const name = path.split('/').pop() ?? path;

  switch (media.type) {
    case 'structured': {
      const ext = fileExtension(name);
      return mode === 'preview'
        ? <Suspense fallback={<Spinner />}><StructuredView ext={ext} content={editor ? editor.content : media.content} onChange={editor?.onChange} onEditSource={editor?.onEditSource} readOnly={editor?.readOnly} /></Suspense>
        : <SourceView content={media.content} lines={media.lines} bytes={media.size} lang={ext} editor={editor} />;
    }
    case 'spreadsheet':
      return <WorkbookView key={path} sheets={media.sheets} />;
    case 'document':
      return (
        <>
          <p className="border-b p-3 text-xs text-muted-foreground">
            {media.notice && <span className="mr-2">{media.notice}</span>}
            {t('vfs.extractedPreview')}
          </p>
          <Suspense fallback={<Spinner />}><MarkdownView content={media.extracted} /></Suspense>
        </>
      );
    case 'unreadable':
      return <Placeholder message={t('vfs.unreadableDocument')} />;
    case 'text':
      if (!editor) return <TextView content={media.content} />;
      return (
        <div data-quote-source="" className="absolute inset-0">
          <CodeMirrorEditor
            value={editor.content}
            onChange={editor.onChange}
            isDark={editor.isDark}
            readOnly={editor.readOnly}
            className="absolute inset-0"
          />
        </div>
      );
    case 'markdown':
      return mode === 'preview'
        ? (editor
          ? <MarkdownEditView path={path} content={editor.content} onChange={editor.onChange} readOnly={editor.readOnly} />
          : (
          <Suspense fallback={<div className="flex justify-center py-20"><Spinner className="size-5 text-primary" aria-label={t('common.loading')} /></div>}>
            <MarkdownView content={media.content} />
          </Suspense>
          ))
        : <SourceView content={media.content} lines={media.lines} bytes={media.size} lang="markdown" editor={editor} />;
    case 'code':
      return <SourceView content={media.content} lines={media.lines} bytes={media.size} lang={media.lang} editor={editor} />;
    case 'html':
      // Firefox 静态沙箱拿不到 iframe 文档，无法页内编辑：点击预览跳可编辑源码。
      if (mode === 'preview' && editor && !supportsHtmlPreviewScripts && editor.onEditSource) {
        return <div role="button" tabIndex={0} className="absolute inset-0 cursor-text" onClick={() => { if (!window.getSelection()?.toString()) editor.onEditSource?.(); }}
          onKeyDown={event => { if (event.key === 'Enter') editor.onEditSource?.(); }}
          title={t('vfs.editor.clickToEditSource')}>
          <HtmlPreview html={media.content} title={name} />
        </div>;
      }
      return mode === 'preview'
        ? <HtmlPreview
            html={editor ? editor.content : media.content}
            title={name}
            editable={Boolean(editor) && editor?.readOnly !== true && supportsHtmlPreviewScripts}
            onEdit={editor?.onChange}
            onOpenLink={href => window.open(href, '_blank', 'noopener')}
            onPreviewSelect={htmlRelay?.onSelect}
            onPreviewPick={htmlRelay?.onPick}
            onPreviewPickCancel={htmlRelay?.onPickCancel}
            pickerRequest={htmlRelay?.pickerRequest}
          />
        : <SourceView content={media.content} lines={media.lines} bytes={media.size} lang="xml" editor={editor} />;
    case 'svg':
      return mode === 'preview'
        ? (editor?.onEditSource
            ? <div role="button" tabIndex={0} className="absolute inset-0 cursor-text" onClick={() => { if (!window.getSelection()?.toString()) editor.onEditSource?.(); }}
                onKeyDown={event => { if (event.key === 'Enter') editor.onEditSource?.(); }}
                title={t('vfs.editor.clickToEditSource')}>
                <MediaView media={media} name={name} />
              </div>
            : <MediaView media={media} name={name} />)
        : <SourceView content={media.content} lines={media.lines} bytes={media.size} lang="xml" editor={editor} />;
    case 'image':
    case 'video':
    case 'audio':
      return <MediaView media={media} name={name} />;
    case 'pdf':
      return <PdfView doc={media.doc} />;
    case 'binary':
      return <Placeholder message={t('vfs.binaryFile', [formatBytes(media.size)])} />;
    case 'tooLarge':
      return <Placeholder message={t('vfs.tooLargeToPreview', [formatBytes(media.size)])} />;
    default: {
      // 穷尽性守卫：FileMedia 新增变体而这里没接住时由 TS 报错，而不是运行时渲染 undefined。
      const _exhaustive: never = media;
      return _exhaustive;
    }
  }
}

export { FileView };
export type { FileEditorBinding, HtmlRelayBinding };
