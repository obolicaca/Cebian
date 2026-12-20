/**
 * MarkdownEditView — Markdown 预览的页内编辑视图。
 *
 * 按顶层块渲染：可编辑块 contenteditable，支持常见块级与行内 Markdown 语法的实时渲染，
 * 失焦即回转该块并拼回全文交给保存管线；数学 / 内嵌 HTML 块显示原文并提示到源码视图改
 * （渲染器会丢弃它们，页内编辑无法保真）。frontmatter 原文前缀原样保留不参与回转（按分隔符
 * 判定，空 / 非对象 frontmatter 同样受保护）。VFS 图片读字节转 blob URL 显示，回转还原原始路径。
 *
 * 自由新起行体验：点击任意两块之间的空白间隙、文首或文末空白区，都会在对应位置打开一个临时
 * 空段落并立即聚焦；输入内容失焦后写入文档，未输入直接移走则静默收起不标脏。
 *
 * 跨块与切块同步防护：一次输入（如块内换行新增块、跨块选区删除）可能改变多个块 DOM 或让单块
 * 拆分为多块。提交时逐块回转**所有已渲染块**并递增 `syncVersion`，非焦点块通过布局副作用与最新
 * HTML 强制对齐，彻底消除切块后旧 DOM 残留导致的重复追加；若 DOM 与块规划错位（块被整块删除
 * 无法一一对应），放弃回转并提示改用源码视图，不静默丢内容。
 */
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { toast } from 'sonner';
import { planMarkdownEdit, splitMarkdownFrontmatter, joinMarkdownFrontmatter, markdownBlockHtml, htmlBlockToMarkdown } from '@/lib/content/markdown-edit';
import { vfs } from '@/lib/persistence/vfs';
import { normalizePath } from '@/lib/persistence/vfs-paths';
import { mimeFromPath, isImageMime } from '@/lib/content/mime';
import { t } from '@/lib/i18n';
import { applyLiveMarkdownInput, focusBlockEnd, handleLiveMarkdownKeyDown, type ResolveImageUrl } from '../../lib/markdown-live-dom';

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

/** 单个可编辑块。memo 隔离渲染并由 useLayoutEffect 显式对齐 innerHTML：
 *  兄弟块提交引起全文重渲染时，未改动且正在聚焦的块不丢光标；
 *  非焦点块或源码变化时强制与渲染 HTML 对齐，清除切块后的旧 DOM 残留。 */
const EditableBlock = memo(function EditableBlock({ source, index, readOnly, imageUrls, dir, syncVersion, autoFocus, register, onCommit }: {
  source: string;
  index: number;
  readOnly?: boolean;
  imageUrls: ImageUrls;
  dir: string;
  syncVersion: number;
  autoFocus?: boolean;
  register: (index: number, element: HTMLDivElement | null) => void;
  onCommit: (index: number) => void;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const lastHtmlRef = useRef<string | null>(null);
  const composingRef = useRef(false);

  const resolveImageUrl = useCallback<ResolveImageUrl>(url => {
    if (/^(https?:|data:|blob:|chrome-extension:)/i.test(url)) return undefined;
    const key = url.startsWith('#/') ? url.slice(1)
      : url.startsWith('/') ? url : normalizePath(`${dir}/${url}`);
    return imageUrls.get(key);
  }, [imageUrls, dir]);

  const html = useMemo(() => markdownBlockHtml(source, resolveImageUrl), [source, resolveImageUrl]);

  useLayoutEffect(() => {
    const element = elRef.current;
    if (!element) return;
    if (document.activeElement === element && lastHtmlRef.current === html) return;
    if (element.innerHTML !== html) element.innerHTML = html;
    lastHtmlRef.current = html;
  }, [html, syncVersion]);

  useEffect(() => {
    if (autoFocus && !readOnly && elRef.current) {
      focusBlockEnd(elRef.current);
    }
  }, [autoFocus, readOnly]);

  const setRef = useCallback((element: HTMLDivElement | null) => {
    elRef.current = element;
    register(index, element);
  }, [index, register]);

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.type === 'checkbox') {
      if (readOnly) {
        event.preventDefault();
        return;
      }
      // 同步 checked HTML 属性，确保 innerHTML 序列化能感知勾选变化并立即落盘。
      target.toggleAttribute('checked', target.checked);
      onCommit(index);
      return;
    }
    if (target instanceof HTMLElement) {
      const anchor = target.closest('a[href]');
      if (anchor instanceof HTMLAnchorElement) {
        const href = anchor.getAttribute('href');
        if ((event.ctrlKey || event.metaKey) && href) {
          event.preventDefault();
          window.open(href, '_blank', 'noopener');
        }
      }
    }
  };

  return (
    <div
      ref={setRef}
      contentEditable={!readOnly}
      suppressContentEditableWarning
      data-markdown-block={index}
      className="outline-none rounded-sm min-h-[1.5em] transition-colors focus-within:bg-accent/15"
      onBlur={() => onCommit(index)}
      onClick={handleClick}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => {
        composingRef.current = false;
        if (!readOnly && elRef.current) applyLiveMarkdownInput(elRef.current, resolveImageUrl);
      }}
      onInput={() => {
        if (!readOnly && !composingRef.current && elRef.current) {
          applyLiveMarkdownInput(elRef.current, resolveImageUrl);
        }
      }}
      onKeyDown={event => {
        if (!readOnly && elRef.current) {
          handleLiveMarkdownKeyDown(elRef.current, event.nativeEvent);
        }
      }}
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

/** 根据点击的纵坐标计算应在哪个块索引前插入新行（0..blockCount）。 */
function findInsertIndexByY(blockEls: (HTMLElement | null)[], clientY: number): number {
  for (let index = 0; index < blockEls.length; index++) {
    const el = blockEls[index];
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) return index;
  }
  return blockEls.length;
}

function MarkdownEditView({ path, content, onChange, readOnly }: MarkdownEditViewProps) {
  const { frontmatter, body } = useMemo(() => splitMarkdownFrontmatter(content), [content]);

  const plan = useMemo(() => planMarkdownEdit(body), [body]);
  // 每次提交后递增，驱动非焦点块在切块重排后与最新 HTML 对齐，避免残留旧 DOM。
  const [syncVersion, setSyncVersion] = useState(0);
  // 点击块间空白或文末空白时打开的临时插入槽位（插在 plan.blocks[pendingGapIndex] 之前）。
  const [pendingGapIndex, setPendingGapIndex] = useState<number | null>(null);

  // 切换文件或进入只读时清除临时插入槽位。
  useEffect(() => {
    setPendingGapIndex(null);
  }, [path, readOnly]);

  // 编辑中的块以 DOM 为准，提交时读 innerHTML 回转；块数缩减时裁掉尾部失效引用。
  const blockRefs = useRef<(HTMLDivElement | null)[]>([]);
  const slotRefs = useRef<(HTMLElement | null)[]>([]);
  const pendingBlockRef = useRef<HTMLDivElement | null>(null);
  if (blockRefs.current.length > plan.blocks.length) {
    blockRefs.current.length = plan.blocks.length;
  }
  if (slotRefs.current.length > plan.blocks.length) {
    slotRefs.current.length = plan.blocks.length;
  }
  const registerBlock = useCallback((index: number, element: HTMLDivElement | null) => {
    blockRefs.current[index] = element;
    slotRefs.current[index] = element;
  }, []);
  const registerPendingBlock = useCallback((_index: number, element: HTMLDivElement | null) => {
    pendingBlockRef.current = element;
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
  const pendingGapRef = useRef(pendingGapIndex);
  pendingGapRef.current = pendingGapIndex;

  const commitBlock = useCallback((_index: number) => {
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

    // 合并临时插入槽位（若用户已在块间/文末新行输入内容）。
    const gapIndex = pendingGapRef.current;
    const pendingEl = pendingBlockRef.current;
    if (gapIndex !== null) {
      const inserted = pendingEl ? htmlBlockToMarkdown(pendingEl.innerHTML) : '';
      if (inserted) {
        changed = true;
        const clamped = Math.max(0, Math.min(gapIndex, parts.length));
        if (clamped > 0 && parts[clamped - 1] && !parts[clamped - 1].endsWith('\n\n')) {
          parts[clamped - 1] = parts[clamped - 1].replace(/\n*$/, '\n\n');
        }
        const suffix = clamped < parts.length ? '\n\n' : '\n';
        parts.splice(clamped, 0, inserted + suffix);
      }
      // 一旦内容已提交写入正文，或焦点已离开临时新行，立即收起槽位，避免在临时行内点击复选框等保留焦点时重复提交。
      if (inserted || !pendingEl || document.activeElement !== pendingEl) {
        setPendingGapIndex(null);
      }
    }

    if (changed) {
      setSyncVersion(version => version + 1);
      onChangeRef.current(joinMarkdownFrontmatter(frontmatterRef.current, parts.join('')));
    }
  }, []);

  /** 点击块间空白间隙、文首或文末空白区时，直接在对应位置新起空行并聚焦。 */
  const handleCanvasClick = (event: MouseEvent<HTMLDivElement>) => {
    if (readOnly) return;
    if (window.getSelection()?.toString()) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    // 点击落在已有可编辑块或只读块内部时，交由对应块自己处理。
    if (target.closest('[data-markdown-block], [data-markdown-readonly]')) return;

    const insertAt = findInsertIndexByY(slotRefs.current, event.clientY);

    // 若目标位置紧邻的块本身就是空的可编辑块，直接聚焦它，避免叠出多余空行。
    const adjacent = insertAt < plan.blocks.length ? insertAt : plan.blocks.length - 1;
    if (adjacent >= 0 && plan.blocks[adjacent]?.editable && !plan.blocks[adjacent].source.trim()) {
      const el = blockRefs.current[adjacent];
      if (el) {
        focusBlockEnd(el);
        return;
      }
    }

    if (pendingGapIndex === insertAt && pendingBlockRef.current) {
      focusBlockEnd(pendingBlockRef.current);
      return;
    }
    setPendingGapIndex(insertAt);
  };

  const renderPendingGap = (gapIndex: number) => (
    pendingGapIndex === gapIndex ? (
      <EditableBlock
        key={`pending-gap-${gapIndex}`}
        source=""
        index={-1}
        readOnly={readOnly}
        imageUrls={imageUrls}
        dir={dir}
        syncVersion={syncVersion}
        autoFocus
        register={registerPendingBlock}
        onCommit={commitBlock}
      />
    ) : null
  );

  return (
    <div
      className="max-w-3xl mx-auto px-6 py-6 min-h-full cursor-text"
      data-quote-source=""
      onClick={handleCanvasClick}
    >
      <div
        className={
          'prose prose-sm dark:prose-invert max-w-none ' +
          'prose-code:before:content-none prose-code:after:content-none prose-code:font-normal ' +
          'prose-pre:bg-transparent prose-pre:text-inherit prose-pre:p-0 prose-pre:m-0 prose-pre:rounded-none prose-pre:font-normal'
        }
      >
        {frontmatter && (
          <pre
            data-markdown-readonly=""
            className="not-prose mb-4 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs font-mono whitespace-pre-wrap text-muted-foreground cursor-default"
          >
            {frontmatter.trim()}
          </pre>
        )}
        {plan.blocks.map((block, index) => (
          <Fragment key={index}>
            {renderPendingGap(index)}
            {block.editable ? (
              <EditableBlock
                source={block.source}
                index={index}
                readOnly={readOnly}
                imageUrls={imageUrls}
                dir={dir}
                syncVersion={syncVersion}
                register={registerBlock}
                onCommit={commitBlock}
              />
            ) : (
              <div
                ref={el => { slotRefs.current[index] = el; }}
                data-markdown-readonly=""
                className="relative group cursor-default"
              >
                <pre className="not-prose whitespace-pre-wrap font-mono text-xs text-muted-foreground border-l-2 border-border pl-3">
                  {block.source.trim()}
                </pre>
                <span className="absolute right-0 top-0 text-[11px] text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity">
                  {t('vfs.editor.blockReadonly')}
                </span>
              </div>
            )}
          </Fragment>
        ))}
        {renderPendingGap(plan.blocks.length)}
      </div>
    </div>
  );
}

export { MarkdownEditView };
