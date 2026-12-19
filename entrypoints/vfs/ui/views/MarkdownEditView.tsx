/**
 * MarkdownEditView — Markdown 预览的页内编辑视图。
 *
 * 按顶层块渲染：可编辑块 contenteditable，失焦即回转该块并拼回全文交给保存管线；
 * 数学 / 内嵌 HTML 块显示原文并提示到源码视图改（渲染器会丢弃它们，页内编辑
 * 无法保真）。frontmatter 原文前缀原样保留不参与回转（按分隔符判定，空 /
 * 非对象 frontmatter 同样受保护）。VFS 图片读字节转 blob URL 显示，回转还原原始路径。
 *
 * 跨块编辑防护：一次输入（如跨块选区删除）会同时改多个块的 DOM。提交时逐块回转
 * **所有已渲染块**的当前 DOM 并按块拼回，未失焦块的改动也不丢；若 DOM 与块规划
 * 错位（块被整块删除 / 合并，无法一一对应），放弃回转并提示改用源码视图，
 * 不静默丢内容。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { planMarkdownEdit, splitMarkdownFrontmatter, markdownBlockHtml, htmlBlockToMarkdown } from '@/lib/content/markdown-edit';
import { vfs } from '@/lib/persistence/vfs';
import { normalizePath } from '@/lib/persistence/vfs-paths';
import { mimeFromPath, isImageMime } from '@/lib/content/mime';
import { t } from '@/lib/i18n';

interface MarkdownEditViewProps {
  /** 当前文件路径：解析相对图片引用。 */
  path: string;
  content: string;
  onChange: (value: string) => void;
  /** 冲突确认等场景冻结编辑。 */
  readOnly?: boolean;
}

/** 图片显示 URL 映射：原始 src → blob URL。读失败的保持原样（显示 alt 占位）。 */
type ImageUrls = Map<string, string>;

/** 单个可编辑块。memo 隔离 dangerouslySetInnerHTML：兄弟块提交引起全文重渲染时，
 *  未改动块的 DOM 不被重建（重建会丢光标 / 未失焦的输入）；只有自身源码或图片
 *  映射变化才重渲染。 */
const EditableBlock = memo(function EditableBlock({ source, index, readOnly, imageUrls, dir, register, onCommit }: {
  source: string;
  index: number;
  readOnly?: boolean;
  imageUrls: ImageUrls;
  dir: string;
  register: (index: number, element: HTMLDivElement | null) => void;
  onCommit: (index: number) => void;
}) {
  const html = useMemo(() => markdownBlockHtml(source, url => {
    if (/^(https?:|data:|blob:|chrome-extension:)/i.test(url)) return undefined;
    const key = url.startsWith('#/') ? url.slice(1)
      : url.startsWith('/') ? url : normalizePath(`${dir}/${url}`);
    return imageUrls.get(key);
  }), [source, imageUrls, dir]);
  return (
    <div
      ref={element => register(index, element)}
      contentEditable={!readOnly}
      suppressContentEditableWarning
      data-markdown-block={index}
      className="outline-none focus-visible:ring-1 focus-visible:ring-primary/40 rounded-sm"
      onBlur={() => onCommit(index)}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

/** 收集块源码里的相对 / VFS 图片路径（http(s)/data/blob 不动）。 */
function collectImagePaths(body: string, filePath: string): string[] {
  const dir = filePath.slice(0, filePath.lastIndexOf('/'));
  const paths = new Set<string>();
  for (const match of body.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const url = match[1];
    if (/^(https?:|data:|blob:|chrome-extension:)/i.test(url)) continue;
    if (url.startsWith('#/')) { paths.add(url.slice(1)); continue; }
    if (url.startsWith('/')) { paths.add(url); continue; }
    paths.add(normalizePath(`${dir}/${url}`));
  }
  return [...paths];
}

function MarkdownEditView({ path, content, onChange, readOnly }: MarkdownEditViewProps) {
  const { frontmatter, body } = useMemo(() => splitMarkdownFrontmatter(content), [content]);

  const plan = useMemo(() => planMarkdownEdit(body), [body]);
  // 编辑中的块以 DOM 为准，提交时读 innerHTML 回转；EditableBlock memo 保证
  // 未改动块不被兄弟的提交重建。
  const blockRefs = useRef<(HTMLDivElement | null)[]>([]);
  const registerBlock = useCallback((index: number, element: HTMLDivElement | null) => {
    blockRefs.current[index] = element;
  }, []);

  // VFS 图片：读字节转 blob URL 供 <img> 显示；组件卸载 / 换文件时统一 revoke。
  const [imageUrls, setImageUrls] = useState<ImageUrls>(new Map());
  const urlsRef = useRef<ImageUrls>(new Map());
  useEffect(() => {
    let cancelled = false;
    const sources = collectImagePaths(body, path);
    void (async () => {
      const next: ImageUrls = new Map();
      for (const source of sources) {
        // source 是规范化 VFS 路径；原始引用形态（相对 / #/ / 绝对）都映射到同一 blob。
        try {
          const mime = mimeFromPath(source);
          if (!isImageMime(mime)) continue;
          const bytes = await vfs.readFile(source) as unknown as Uint8Array;
          if (cancelled) return;
          next.set(source, URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime })));
        } catch {
          // 读取失败保持原样：显示 alt，回转仍是原始路径。
        }
      }
      if (cancelled) { for (const url of next.values()) URL.revokeObjectURL(url); return; }
      for (const url of urlsRef.current.values()) URL.revokeObjectURL(url);
      urlsRef.current = next;
      setImageUrls(next);
    })();
    return () => { cancelled = true; };
  }, [body, path]);
  useEffect(() => () => {
    for (const url of urlsRef.current.values()) URL.revokeObjectURL(url);
    urlsRef.current = new Map();
  }, []);

  const dir = path.slice(0, path.lastIndexOf('/'));

  // 提交读 ref 里的即时 plan / frontmatter：blur 回调可能拿到旧渲染闭包。
  const planRef = useRef(plan);
  planRef.current = plan;
  const frontmatterRef = useRef(frontmatter);
  frontmatterRef.current = frontmatter;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const commitBlock = useCallback((index: number) => {
    if (readOnlyRef.current) return;
    const currentPlan = planRef.current;
    // 逐块回转所有已挂载的可编辑块 DOM：跨块输入（选区删除等）改了别的块也不丢。
    const parts: string[] = [];
    let changed = false;
    for (let itemIndex = 0; itemIndex < currentPlan.blocks.length; itemIndex++) {
      const block = currentPlan.blocks[itemIndex];
      const element = blockRefs.current[itemIndex];
      if (!block.editable || !element) { parts.push(block.source); continue; }
      // 块被整块删除（DOM 里已无此块）：不能拿源文本冒充还在，否则用户的删除被
      // 静默还原 / 其他块的改动被丢。放弃回转提示走源码，内容保持原样。
      if (!element.isConnected) {
        toast.error(t('vfs.editor.structureChanged'));
        return;
      }
      const editedMarkdown = htmlBlockToMarkdown(element.innerHTML);
      const originalTrimmed = block.source.trim();
      if (editedMarkdown === originalTrimmed) { parts.push(block.source); continue; }
      changed = true;
      // 保留块尾随空行结构：源块尾部的换行数量原样接回。
      const trailing = block.source.match(/\n*$/)?.[0] ?? '';
      parts.push(editedMarkdown + trailing);
    }
    if (changed) onChangeRef.current(frontmatterRef.current + parts.join(''));
  }, []);

  return (
    <div className="max-w-3xl mx-auto px-6 py-6" data-quote-source="">
      <div
        className={
          'prose prose-sm dark:prose-invert max-w-none ' +
          'prose-code:before:content-none prose-code:after:content-none prose-code:font-normal ' +
          'prose-pre:bg-transparent prose-pre:text-inherit prose-pre:p-0 prose-pre:m-0 prose-pre:rounded-none prose-pre:font-normal'
        }
      >
        {frontmatter && (
          <pre className="not-prose mb-4 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs font-mono whitespace-pre-wrap text-muted-foreground">
            {frontmatter.trim()}
          </pre>
        )}
        {plan.blocks.map((block, index) =>
          block.editable ? (
            <EditableBlock
              key={index}
              source={block.source}
              index={index}
              readOnly={readOnly}
              imageUrls={imageUrls}
              dir={dir}
              register={registerBlock}
              onCommit={commitBlock}
            />
          ) : (
            <div key={index} className="relative group">
              <pre className="not-prose whitespace-pre-wrap font-mono text-xs text-muted-foreground border-l-2 border-border pl-3">
                {block.source.trim()}
              </pre>
              <span className="absolute right-0 top-0 text-[11px] text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity">
                {t('vfs.editor.blockReadonly')}
              </span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

export { MarkdownEditView };
