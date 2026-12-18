import { attachmentToken, describeCopiedChatText, findAttachmentTokens, type CopiedFolder, type CopyableAttachment, type InlineAttachment } from '@/lib/agent/attachment-tokens';
import { ATTACHMENT_LABEL_CLASS, attachmentName, attachmentPillClass, attachAttachmentPreview, imageAttachmentSrc, previewImageAttachment } from './attachment-pill';
import { Bot, Globe, ChevronLeft, ChevronRight, Clock, Lightbulb, Crosshair, FileText, Film, Network, Pencil, Quote, ShieldAlert } from 'lucide-react';
import { memo, useState, useEffect, useRef, useMemo, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CopyButton } from '@/components/common/CopyButton';
import { MarkdownRenderer } from '@/components/common/MarkdownRenderer';
import { MessageActions } from './MessageActions';
import { MessageMetaRow, type MessageMetaProps } from '@/components/chat/MessageMetaRow';
import { extractUserText, extractUserAttachments, extractFolderAttachments, extractSlashPrompts, extractSelectedSkillNames, extractComposerDisplay, type ParsedRecording } from '@/lib/agent/message-helpers';
import type { ComposerDisplay, MessageEdit } from '@/lib/agent/composer-display';
import { compactTabText, findTabReferences, tabLink, type TabReference } from '@/lib/agent/tab-references';
import { attachPillPreview, attachTabPreview, handleTabLinkClick, QUOTE_PILL_STYLE, TAB_TITLE_LINK_CLASS } from './tab-preview';
import { findQuoteTokens, historyReferenceTitle } from '@/lib/agent/quote-tokens';
import { RECORDING_MIME, type ElementAttachment } from '@/lib/agent/attachments';
import { t } from '@/lib/i18n';
import { describePermission } from '@/lib/agent/tool-permissions';
import { toast } from 'sonner';
import { downloadFile } from '@/lib/browser/downloads';
import { recordingMetaText, recordingTitle } from '@/components/chat/recording-meta';
import { PromptPill } from '@/components/chat/PromptPill';
import { SkillPill } from '@/components/chat/SkillPill';
import { SentMessageEditor, type SentMessagePill } from './SentMessageEditor';
import { RECORDING_HAR_DIR } from '@/lib/recorder/constants';
import { browser } from 'wxt/browser';
import { fileOutputHash } from '@/lib/tools/file-output';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import type { Message } from '@earendil-works/pi-ai';

// 按对话区宽度限制引用，避免它参与按内容收缩的气泡宽度计算时被算宽。
// 窄栏扣除气泡内边距和边框后，再给同行短文本预留 3em。
const HISTORY_REFERENCE_PILL_LAYOUT = 'chat-inline-pill max-w-[min(18rem,calc(95cqi-2rem-2px-3em))]';

function HistoryCapturePill({ selector, recording, sessionId, archivedFilePaths }: {
  selector?: string;
  recording?: ParsedRecording;
  sessionId?: string | null;
  archivedFilePaths?: Readonly<Record<string, string>>;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    const preview = recording ? [recording.name, recordingTitle(recording)].join('\n') : selector;
    if (preview) return attachPillPreview(ref.current, preview, undefined, undefined, 'full');
  }, [selector, recording]);
  if (!recording) return (
    <span ref={ref} data-attachment-pill="element" className={attachmentPillClass('element')}>
      <Crosshair className="size-3.5 shrink-0" />
      <span className={ATTACHMENT_LABEL_CLASS}>{selector}</span>
    </span>
  );
  const harUrl = sessionId && recording.harPath ? harFileUrl(sessionId, recording.harPath, archivedFilePaths) : null;
  return (
    <span ref={ref} data-attachment-pill="recording" className={attachmentPillClass('recording')}>
      <button type="button" className="flex min-w-0 items-center gap-1"
        aria-label={t('chat.attachments.recordingDownload')}
        onClick={() => {
          void downloadFile(recording.name, recording.json, RECORDING_MIME).catch(() => toast.error(t('common.downloadFailed')));
        }}>
        <Film className="size-3.5 shrink-0" />
        <span className={ATTACHMENT_LABEL_CLASS}>{recording.name}</span>
        <span className="truncate">· {recordingMetaText(recording)}{recording.truncated ? ` · ${t('chat.attachments.recordingTruncated')}` : ''}</span>
      </button>
      {harUrl && <a href={harUrl} target="_blank" rel="noopener noreferrer" className="shrink-0"
        title={t('chat.attachments.recordingHarOpen')} aria-label={t('chat.attachments.recordingHarOpen')}>
        <Network className="size-3.5" />
      </a>}
    </span>
  );
}

function HistoryAttachmentPill({ attachment }: { attachment: InlineAttachment }) {
  const ref = useRef<HTMLSpanElement>(null);
  const name = attachmentName(attachment);
  const content = attachment.type === 'file' ? attachment.content : undefined;
  useEffect(() => {
    if (ref.current) return attachAttachmentPreview(ref.current, name, content);
  }, [name, content]);
  return (
    <span ref={ref} data-attachment-pill={attachment.type} className={attachmentPillClass(attachment.type)}>
      {attachment.type === 'image' ? (
        <button type="button" className="contents" onClick={() => previewImageAttachment(attachment, { allowDownload: true })}>
          <img src={imageAttachmentSrc(attachment)} className="size-3.5 shrink-0 rounded-sm object-cover" alt="" />
          <span className={ATTACHMENT_LABEL_CLASS}>{name}</span>
        </button>
      ) : (
        <>
          <FileText className="size-3.5 shrink-0" aria-hidden="true" />
          <span className={ATTACHMENT_LABEL_CLASS}>{name}</span>
        </>
      )}
    </span>
  );
}

function HistoryQuotePill({ quote, title }: { quote: string; title?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (ref.current) return attachPillPreview(ref.current, title === undefined ? quote : compactTabText(quote, 280), undefined, undefined, title === undefined ? 'full' : 'compact');
  }, [quote, title]);
  return (
    <span ref={ref} data-quote-pill="true" data-history-reference={title === undefined ? undefined : true} className={`${QUOTE_PILL_STYLE} ${HISTORY_REFERENCE_PILL_LAYOUT}`}>
      {title === undefined ? (
        <span className="grid size-3.5 shrink-0 place-items-center" aria-hidden="true">❝</span>
      ) : (
        <Clock className="size-3.5 shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0 truncate">{compactTabText(title ?? quote, 28)}</span>
    </span>
  );
}

const HistoryTabPill = memo(function HistoryTabPill({ reference }: { reference: TabReference }) {
  const status = reference.bodyUnavailable ? t('chat.composer.tabBodyUnavailable') : undefined;
  const href = tabLink(reference.url);
  const title = compactTabText(reference.title, 28);
  return (
    <span className={HISTORY_REFERENCE_PILL_LAYOUT + ' bg-primary/10 text-primary'}
      aria-label={[reference.title, status].filter(Boolean).join(' · ')} data-tab-reference="true"
      ref={(anchor) => anchor ? attachTabPreview(anchor, reference) : undefined}>
      <Globe className="size-3.5 shrink-0" aria-hidden="true" />
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className={TAB_TITLE_LINK_CLASS}
          onClick={(event) => handleTabLinkClick(event.nativeEvent, reference)}>{title}</a>
      ) : <span className="min-w-0 truncate">{title}</span>}
      {status && <span className="shrink-0 text-[0.8em] opacity-80">· {status}</span>}
    </span>
  );
}, ({ reference: a }, { reference: b }) =>
  a.title === b.title && a.url === b.url && a.tabId === b.tabId && a.summary === b.summary && a.bodyUnavailable === b.bodyUnavailable);

/* ─── Branch switcher ─── */

interface BranchSwitcherProps {
  index: number;
  count: number;
  onPrev?: () => void;
  onNext?: () => void;
  disabled?: boolean;
}

/**
 * 分支切换器「‹ n/m ›」：一条消息存在并列版本（重试产生的并列回复 / 编辑产生的
 * 并列提问）时渲染在其下方。onPrev / onNext 缺省表示已到边界（按钮禁用）；
 * disabled 在 agent 运行中整体禁用（后台切分支只在空闲时受理）。
 */
export function BranchSwitcher({
  index,
  count,
  onPrev,
  onNext,
  disabled,
}: BranchSwitcherProps) {
  return (
    <div className="flex items-center gap-0.5 text-[0.7rem] text-muted-foreground">
      <Button
        variant="ghost"
        size="icon"
        className="size-5"
        onClick={onPrev}
        disabled={disabled || !onPrev}
        aria-label={t('chat.message.prevBranch')}
        title={t('chat.message.prevBranch')}
      >
        <ChevronLeft className="size-3" />
      </Button>
      <span className="font-mono tabular-nums select-none">{index + 1}/{count}</span>
      <Button
        variant="ghost"
        size="icon"
        className="size-5"
        onClick={onNext}
        disabled={disabled || !onNext}
        aria-label={t('chat.message.nextBranch')}
        title={t('chat.message.nextBranch')}
      >
        <ChevronRight className="size-3" />
      </Button>
    </div>
  );
}

/** 录制 HAR 的相对路径（信封里的 har 属性）只接受 `recordings/<文件名>`。 */
const HAR_PATH_RE = new RegExp(`^${RECORDING_HAR_DIR}/[\\w-][\\w.-]*$`);

/**
 * 已发送录制的 HAR 在文件浏览器里的地址。按**当前会话**拼路径：分叉会复制整个工作目录，
 * 消息里只存相对路径，所以分叉后的会话里点开的是它自己那份。
 */
function harFileUrl(sessionId: string, harPath: string, archivedFilePaths?: Readonly<Record<string, string>>): string | null {
  if (!HAR_PATH_RE.test(harPath)) return null;
  const path = `${workspaceRootForSession(sessionId)}/${harPath}`;
  const target = archivedFilePaths ? archivedFilePaths[path] : path;
  return target ? browser.runtime.getURL('/vfs.html') + fileOutputHash(target) : null;
}

/* ─── User Message ─── */
export function UserMessageBubble({
  taskPageUrl,
  msg,
  turnStart,
  children,
  entryId,
  onQuote,
  onFavorite,
  onDelete,
  deleteDisabled,
  onEdit,
  branch,
  sessionId,
  archivedFilePaths,
}: {
  taskPageUrl?: string;
  msg?: Message;
  turnStart?: number;
  children?: ReactNode;
  entryId?: string;
  onQuote?: (text: string) => void;
  onFavorite?: () => void;
  onDelete?: () => void;
  deleteDisabled?: boolean;
  /** 当前会话 id，用来拼录制 HAR 的打开地址；缺省时不显示 HAR 入口。 */
  sessionId?: string | null;
  archivedFilePaths?: Readonly<Record<string, string>>;
  /** 编辑已发送消息（issue #44）：以新文案从此消息重新生成。仅当消息已落树
   *  （广播带 entryId）且 agent 空闲时由上层传入；缺省不显示编辑入口。 */
  onEdit?: (edit: MessageEdit) => void;
  /** 当前消息存在并列版本时，在固定操作区展示分支导航。 */
  branch?: BranchSwitcherProps;
}) {
  const text = msg ? extractUserText(msg) : null;
  const slashPrompts = useMemo(() => msg ? extractSlashPrompts(msg) : [], [msg]);
  const selectedSkillNames = useMemo(() => msg ? extractSelectedSkillNames(msg) : [], [msg]);
  const composerDisplay = useMemo(() => msg ? extractComposerDisplay(msg) : undefined, [msg]);
  const attachments = useMemo(() => msg ? extractUserAttachments(msg) : null, [msg]);

  const [editing, setEditing] = useState(false);
  // 编辑入口在编辑途中被收回（如另一窗口开始了新一轮）：退出编辑态，
  // 避免「点发送却静默丢弃草稿」的假成功
  const canEdit = onEdit !== undefined;
  useEffect(() => {
    if (!canEdit) setEditing(false);
  }, [canEdit]);

  const images = attachments?.images ?? [];
  const files = attachments?.files ?? [];
  const elements = attachments?.elements ?? [];
  const recordings = attachments?.recordings ?? [];
  const folderAttachments = useMemo(() => msg ? extractFolderAttachments(msg) : [], [msg]);
  const displayAttachments = new Map<string, InlineAttachment>();
  const folders = new Map<string, CopiedFolder>();
  const captures = new Map<string, ElementAttachment | ParsedRecording>();
  const folderReference = (name: string, folder?: typeof folderAttachments[number]): CopiedFolder => {
    const { workspacePath, ...metadata } = folder ?? {};
    const path = sessionId && workspacePath ? `${workspaceRootForSession(sessionId)}/${workspacePath}` : undefined;
    return { ...metadata, type: 'folder', name, path: path && archivedFilePaths ? archivedFilePaths[path] : path };
  };
  let imageIndex = 0;
  let fileIndex = 0;
  let folderIndex = 0;
  let elementIndex = 0;
  let recordingIndex = 0;
  for (const ref of composerDisplay?.attachments ?? []) {
    if (ref.type === 'image') {
      const image = images[imageIndex++];
      if (image) displayAttachments.set(ref.id, { ...image, type: 'image', source: 'upload', name: ref.name });
    } else if (ref.type === 'folder') {
      folders.set(ref.id, folderReference(ref.name, folderAttachments[folderIndex++]));
    } else if (ref.type === 'file') {
      const file = files[fileIndex++];
      if (file) displayAttachments.set(ref.id, { type: 'file', name: file.name, mimeType: file.type, content: file.content ?? '', size: 0 });
    } else {
      const capture = ref.type === 'element' ? elements[elementIndex++] : recordings[recordingIndex++];
      if (capture) captures.set(ref.id, capture);
    }
  }
  // Older messages have attachment data without inline positions.
  const trailingTokens: string[] = [];
  const attachmentRefs: NonNullable<ComposerDisplay['attachments']> = [...(composerDisplay?.attachments ?? [])];
  const unpositioned: InlineAttachment[] = [
    ...images.slice(imageIndex).map((image): InlineAttachment =>
      ({ ...image, type: 'image', source: 'upload', name: t('chat.attachments.image') })),
    ...files.slice(fileIndex).map((file): InlineAttachment =>
      ({ type: 'file', name: file.name, mimeType: file.type, content: file.content ?? '', size: 0 })),
  ];
  unpositioned.forEach((attachment, index) => {
    const id = `00000000-0000-0000-0000-${index.toString(16).padStart(12, '0')}`;
    displayAttachments.set(id, attachment);
    trailingTokens.push(attachmentToken(id));
    attachmentRefs.push({ id, type: attachment.type, name: attachmentName(attachment) });
  });
  [...elements.slice(elementIndex), ...recordings.slice(recordingIndex)].forEach((capture, index) => {
    const id = `00000000-0000-0001-0000-${index.toString(16).padStart(12, '0')}`;
    captures.set(id, capture);
    trailingTokens.push(attachmentToken(id));
    const element = 'selector' in capture;
    attachmentRefs.push({ id, type: element ? 'element' : 'recording', name: element ? capture.selector : capture.name });
  });
  if (!composerDisplay) {
    folderAttachments.forEach((folder, index) => {
      const { name } = folder;
      const id = `00000000-0000-0002-0000-${index.toString(16).padStart(12, '0')}`;
      folders.set(id, folderReference(name, folder));
      trailingTokens.push(attachmentToken(id));
      attachmentRefs.push({ id, type: 'folder', name });
    });
  }
  const bubbleText = [composerDisplay?.text ?? text ?? '', ...trailingTokens].filter(Boolean).join(' ');
  const requestText = text ?? '';
  const sentTabs = new Map(findTabReferences(requestText).map(({ ref, from, to }) => [ref.id, { ref, token: requestText.slice(from, to) }]));
  const inlineParts: (Omit<SentMessagePill, 'display'> & { from: number; to: number })[] = [
    ...findAttachmentTokens(bubbleText).map(({ id, from, to }) => {
      const attachment = displayAttachments.get(id);
      const capture = captures.get(id);
      const folder = folders.get(id);
      if (folder) return { from, to, node: (
        <span key={from} data-attachment-pill="folder" className={attachmentPillClass('file')}>
          {folder.name}
        </span>
      ) };
      return { from, to, node: attachment ? <HistoryAttachmentPill key={from} attachment={attachment} />
        : capture && ('selector' in capture ? <HistoryCapturePill key={from} selector={capture.selector} />
          : <HistoryCapturePill key={from} recording={capture} sessionId={sessionId} archivedFilePaths={archivedFilePaths} />) };
    }),
    ...findQuoteTokens(bubbleText).map(({ quote, title, from, to }) => {
      const token = bubbleText.slice(from, to);
      return {
        from, to, node: <HistoryQuotePill key={from} quote={quote} title={title} />,
        request: title !== undefined && !requestText.includes(token) ? historyReferenceTitle(title) : token,
      };
    }),
    ...findTabReferences(bubbleText).map(({ ref, from, to }) => ({
      from, to, node: <HistoryTabPill key={from} reference={sentTabs.get(ref.id)?.ref ?? ref} />,
      request: sentTabs.get(ref.id)?.token ?? bubbleText.slice(from, to),
    })),
    ...(composerDisplay?.references ?? []).map(({ kind, name, from, to }) => ({
      from, to,
      node: kind === 'skill' ? <SkillPill key={from} name={name} /> : <PromptPill key={from} name={name} />,
      reference: { kind, name },
    })),
  ].sort((a, b) => a.from - b.from);
  let cursor = 0;
  const bubbleParts = inlineParts.flatMap<string | SentMessagePill>(({ from, to, ...pill }) => {
    if (from < cursor) return [];
    const preceding = bubbleText.slice(cursor, from);
    cursor = to;
    return [preceding, { ...pill, display: bubbleText.slice(from, to) }];
  });
  bubbleParts.push(bubbleText.slice(cursor));
  // Older messages contain the selected names but do not record their positions.
  const legacyPills = composerDisplay ? [] : [
    ...selectedSkillNames.map((name) => ({ kind: 'skill' as const, name })),
    ...slashPrompts.map(({ name }) => ({ kind: 'prompt' as const, name })),
  ];

  if (editing && onEdit) {
    const parts = legacyPills.flatMap<string | SentMessagePill>(reference => [{
      reference,
      display: '/' + reference.name,
      node: reference.kind === 'skill' ? <SkillPill name={reference.name} /> : <PromptPill name={reference.name} />,
    }, ' ']).concat(bubbleParts);
    return (
      <div data-turn-start={turnStart} data-message-entry-id={entryId} className="self-end w-[95%]">
        <SentMessageEditor
          parts={parts}
          attachments={attachmentRefs}
          onCancel={() => setEditing(false)}
          onSend={(edit) => {
            setEditing(false);
            onEdit(edit);
          }}
        />
      </div>
    );
  }
  const copiedAttachments = new Map<string, CopyableAttachment>(folders);
  for (const [id, attachment] of displayAttachments) {
    copiedAttachments.set(id, { ...attachment, name: attachmentName(attachment) });
  }
  for (const [id, capture] of captures) {
    if ('selector' in capture) {
      copiedAttachments.set(id, capture);
      continue;
    }
    const { harPath, harFailed, truncated, ...recording } = capture;
    copiedAttachments.set(id, { ...recording, type: 'recording', sizeBytes: new Blob([capture.json]).size,
      truncatedAttachment: truncated });
  }
  const copyBubble = findTabReferences(bubbleText).reverse().reduce((result, { ref, from, to }) => {
    const sent = sentTabs.get(ref.id);
    return sent ? result.slice(0, from) + sent.token + result.slice(to) : result;
  }, bubbleText);
  const copySource = [...legacyPills.map(({ name }) => `/${name}`), copyBubble].filter(Boolean).join(' ');
  const copyText = describeCopiedChatText(copySource, copiedAttachments);
  const hasBubble = bubbleText.length > 0 || legacyPills.length > 0 || children != null;

  return (
    <div data-turn-start={turnStart} data-message-entry-id={entryId} className="group/user self-end max-w-[95%]" tabIndex={text != null ? -1 : undefined}>
      {hasBubble && (
        <div className="ml-auto w-fit whitespace-pre-wrap border border-border bg-card chat-text-input chat-font leading-relaxed rounded-2xl px-4 py-3 break-all">
          {legacyPills.map(({ kind, name }) => (
            <span key={`${kind}:${name}`} className="mr-1.5">
              {kind === 'skill' ? <SkillPill name={name} /> : <PromptPill name={name} />}
            </span>
          ))}
          {bubbleText.length > 0 ? bubbleParts.map(part => typeof part === 'string' ? part : part.node) : children}
          {taskPageUrl && !bubbleText.includes(taskPageUrl) && <p className="mt-2 text-xs text-muted-foreground">{taskPageUrl}</p>}
        </div>
      )}


      {text != null && (
        <div data-user-message-actions className="flex h-8 items-center justify-end gap-1 px-1 opacity-0 pointer-events-none transition-opacity group-hover/user:opacity-100 group-hover/user:pointer-events-auto group-focus-within/user:opacity-100 group-focus-within/user:pointer-events-auto has-[[data-state=open]]:opacity-100 has-[[data-state=open]]:pointer-events-auto">
          {/*
            * 复制的就是气泡里显示的那段（含开头的 `/名字`），所见即所得。
            * `hasBubble` 为真时它必然非空，空消息也就不会给出一个「复制了空字符串」
            * 的假成功。
            */}
          {hasBubble && <CopyButton text={copyText} references={{
            promptNames: slashPrompts.map(({ name }) => name),
            quotedText: copyText !== copySource ? copySource : undefined,
            attachments: copiedAttachments.size ? Object.fromEntries(copiedAttachments) : undefined,
          }} />}
          {onQuote && copyText.trim() && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground"
                  aria-label={t('chat.message.quoteUser')} onClick={() => onQuote(copyText)}>
                  <Quote className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('chat.message.quoteUser')}</TooltipContent>
            </Tooltip>
          )}
          {onEdit && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  aria-label={t('common.edit')}
                  onClick={() => setEditing(true)}
                >
                  <Pencil className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('common.edit')}</TooltipContent>
            </Tooltip>
          )}
          {(onFavorite || onDelete) && <MessageActions onFavorite={onFavorite} onDelete={onDelete} deleteDisabled={deleteDisabled} />}
          {branch && <BranchSwitcher {...branch} />}
        </div>
      )}
    </div>
  );
}

/* ─── Compaction Placeholder ─── */
/** 压缩进行中的占位消息：压缩是发送前的一次独立 LLM 调用，期间复用
 *  普通的 Cebian Agent 消息外壳 + 一行灰色斜体「正在压缩」，让它看起来就是
 *  agent 这一轮在忙。压缩结束后 isCompacting 转 false、本条消失，由真实输出顶上；
 *  压缩中点停止则与普通取消一致——用户气泡保留、其下显示「已取消」（后台
 *  commitCompactionCancel 补一条 aborted 标记），本占位随 isCompacting 转 false 消失。 */
export function CompactionPlaceholder() {
  return (
    <AgentMessage>
      <span className="text-xs italic text-muted-foreground">{t('chat.compaction.status')}</span>
    </AgentMessage>
  );
}

/* ─── Agent Message ─── */

/**
 * 把消息的「回复正文」转成「所见即所读」的纯文本，供朗读使用。内容容器里除了
 * 回复正文，还夹杂着 thinking 块、工具卡片、错误/取消提示等不该朝读的块；故采
 * 用 opt-in：只读打了 `data-speech-content` 标记的回复正文（AgentTextBlock）子树，
 * 新增的其它块默认不会被读。未找到标记时回退到整个容器（防御性）。
 *
 * react-markdown 渲染后的 DOM 已脱去 Markdown 语法，`textContent` 即用户看到的
 * 文字，无需正则反解。代码块（`<pre>` 及其外层容器，含语言标签 + 复制按钮）
 * 不逐字朗读——克隆节点后整体替换成一句「已略过」提示，含语言时报出语言名
 * （首字母大写）。
 */
function extractSpeakText(el: HTMLElement | null): string {
  if (!el) return '';
  const clone = el.cloneNode(true) as HTMLElement;
  // 只取回复正文子树；缺失时退回整个内容容器。
  const target = clone.querySelector<HTMLElement>('[data-speech-content]') ?? clone;
  for (const pre of Array.from(target.querySelectorAll('pre'))) {
    const langClass = Array.from(pre.querySelector('code')?.classList ?? [])
      .find((c) => c.startsWith('language-'));
    const lang = langClass ? langClass.slice('language-'.length) : '';
    const label = lang ? lang.charAt(0).toUpperCase() + lang.slice(1) : '';
    const notice = label
      ? t('common.speakCodeSkipped', [label])
      : t('common.speakCodeSkippedPlain');
    // 代码块容器是 <pre> 的父节点（CodeBlock 的外层 div，含头部语言标签 + 复制
    // 按钮）；整体替换掉，避免把代码和「Code」标签也念出来。两端补句末标点，让这
    // 句提示成为独立、完整的一句——否则 speechSynthesis 会按内部逗号把它拆成「黏
    // 上文的前半句 + 黏下文的后半句」，听不出这里是跳过（标点是断句结构，归提取
    // 逻辑管，不放进 locale 文案）。
    const period = /[\u4e00-\u9fff]/.test(notice) ? '。' : '. ';
    const container = pre.parentElement ?? pre;
    container.replaceWith(document.createTextNode(`${period}${notice}${period}`));
  }
  // KaTeX 公式（MathML 输出）：textContent 会把 MathML 结构文本和 annotation
  // 里的 LaTeX 源码各读一遍，念出来是乱码般的重复符号。整体替换成 LaTeX
  // 源码——朗读出来至少是可理解的公式描述。
  for (const katex of Array.from(target.querySelectorAll('.katex'))) {
    const source =
      katex.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? '';
    katex.replaceWith(document.createTextNode(source));
  }
  return (target.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function extractPlainReply(el: HTMLElement | null): string {
  const sources = el?.querySelectorAll('[data-quote-source]');
  return Array.from(sources ?? [], (source) => {
    const clone = source.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('button, [data-copy-ignore], [aria-hidden="true"]').forEach((node) => node.remove());
    const read = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
      if (!(node instanceof Element)) return '';
      if (node.tagName === 'BR') return '\n';
      if (node.tagName === 'PRE') return '\n' + node.textContent + '\n';
      const text = Array.from(node.childNodes, read).join('');
      return /^(H[1-6]|P|LI|BLOCKQUOTE|TR)$/.test(node.tagName) ? text + '\n' : text;
    };
    return read(clone).trim();
  }).join('\n\n');
}

export function AgentMessage({
  children,
  isStreaming,
  showHeader = true,
  entryId,
  onFavorite,
  onDelete,
  deleteDisabled,
  meta,
  copyText,
  onRetry,
  onQuote,
  onFork,
  branch,
}: {
  children?: ReactNode;
  isStreaming?: boolean;
  showHeader?: boolean;
  entryId?: string;
  onFavorite?: () => void;
  onDelete?: () => void;
  deleteDisabled?: boolean;
  /** Meta is rendered as soon as `!isStreaming`; the copy button inside the
   * row is gated on `copyText` (skipped for pure tool-call turns). */
  meta?: Omit<MessageMetaProps, 'text' | 'getPlainText' | 'onRetry' | 'onQuote' | 'onFork' | 'branchSwitcher'>;
  copyText?: string;
  /** When provided, a retry button is shown in the meta row. Caller decides
   *  eligibility (last turn-closing assistant, agent idle). */
  onRetry?: () => void;
  onQuote?: (text: string) => void;
  /** 提供时在操作行显示「分叉」按钮（issue #60）。资格由调用方判定（收尾回复且已落树）。 */
  onFork?: () => void;
  /** 当前回复存在并列版本时，在操作行最左侧展示分支导航。 */
  branch?: BranchSwitcherProps;
}) {
  // 朗读按钮惰性读取这个容器的 DOM 文本（见 extractSpeakText），避免提前求值。
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <div data-message-entry-id={entryId} className={`self-start w-full ${showHeader ? '' : '-mt-1'}`}>
      {showHeader && (
        <div className="flex items-center gap-2 mb-2 text-xs text-foreground/80 font-medium">
          <Bot className="size-3.5 text-primary" />
          Cebian Agent
        </div>
      )}
      <div ref={contentRef} className="text-[0.9rem] leading-relaxed space-y-3">
        {children}
        {isStreaming && (
          <span
            aria-hidden
            className="inline-block w-1.5 h-4 bg-primary animate-pulse rounded-sm align-text-bottom ml-0.5"
          />
        )}
      </div>
      {!isStreaming && (meta || copyText || onRetry || onQuote || onFork || branch || onFavorite || onDelete) && (
        <MessageMetaRow
          {...(meta ?? {})}
          text={copyText}
          getPlainText={() => extractPlainReply(contentRef.current)}
          getSpeakText={() => extractSpeakText(contentRef.current)}
          onRetry={onRetry}
          onQuote={onQuote && copyText ? () => onQuote(copyText) : undefined}
          onFork={onFork}
          actions={onFavorite || onDelete ? <MessageActions onFavorite={onFavorite} onDelete={onDelete} deleteDisabled={deleteDisabled} /> : undefined}
          branchSwitcher={branch ? <BranchSwitcher {...branch} /> : undefined}
        />
      )}
    </div>
  );
}

/* ─── Agent Text Block (Markdown) ─── */
export function AgentTextBlock({ content, streaming, fileOutputPaths, archivedFilePaths }: {
  content: string; streaming?: boolean; fileOutputPaths?: readonly string[];
  archivedFilePaths?: Readonly<Record<string, string>>;
}) {
  // data-speech-content：标记「可朗读的回复正文」，供 extractSpeakText 只读此子树，
  // 从而跳过 thinking / 工具卡片 / 错误提示等同处一个容器下的其它块。
  return (
    <div data-speech-content data-quote-source={streaming ? undefined : true} className="chat-text-body chat-font">
      <MarkdownRenderer content={content} normalizeMath webLinkChips streaming={streaming} fileOutputPaths={fileOutputPaths} archivedFilePaths={archivedFilePaths} />
    </div>
  );
}

/* ─── Thinking Block (renders pi-ai ThinkingContent) ─── */
export function ThinkingBlock({ content, isLive }: { content: string; isLive?: boolean }) {
  const [manualOpen, setManualOpen] = useState(false);
  const wasLive = useRef(false);

  // Auto-collapse when transitioning from live to done
  useEffect(() => {
    if (wasLive.current && !isLive) {
      setManualOpen(false);
    }
    wasLive.current = !!isLive;
  }, [isLive]);

  const isOpen = isLive || manualOpen;

  return (
    <div className="border border-border rounded-lg overflow-hidden text-xs bg-card">
      <button
        onClick={() => !isLive && setManualOpen(!manualOpen)}
        className="w-full flex items-center gap-2 px-3 py-2 text-foreground/80 font-mono text-[0.75rem] hover:text-foreground hover:bg-accent/50 transition-colors"
      >
        <ChevronRight
          className={`size-2.5 text-muted-foreground transition-transform duration-200 ${isOpen ? 'rotate-90' : ''}`}
        />
        <Lightbulb className="size-3 text-primary" />
        {isLive ? 'Thinking...' : 'Thinking Process'}
      </button>
      <div
        className={`grid transition-[grid-template-rows] duration-300 ease-in-out ${
          isOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
        }`}
      >
        <div className="overflow-hidden">
          <div className="px-3 py-3 border-t border-dashed border-border text-foreground/85 font-mono chat-text-small leading-relaxed bg-muted/35">
            <MarkdownRenderer content={content} normalizeMath streaming={isLive} />
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─── Permission option button ─── */
// 权限卡片（PermissionRequestBlock）的小号选项按钮：
// - 待处理态：清晰可点击按钮。
// - 已决策只读态：已选项采用淡色主题背景 + 柔和主色边框 + 主题色文字（颜色不跳黑），
//   既一眼区分已选项，又明确表达「选中后不可再操作」；未选项退回克制的中性灰字。
function PromptOptionButton({
  label,
  description,
  selected,
  disabled,
  onClick,
}: {
  label: string;
  description?: string;
  selected?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <Button
      variant={selected && !disabled ? 'default' : 'outline'}
      size="sm"
      className={cn(
        'text-xs h-7 font-normal disabled:opacity-100',
        selected
          ? disabled
            ? 'border-primary/50 bg-[color-mix(in_srgb,var(--primary)_10%,var(--card))] dark:bg-[color-mix(in_srgb,var(--primary)_16%,var(--card))] text-primary font-medium shadow-none'
            : 'font-medium'
          : disabled
            ? 'border-border/75 bg-background/60 text-muted-foreground shadow-none'
            : 'border-border bg-card text-foreground',
      )}
      disabled={disabled}
      onClick={onClick}
      title={description}
    >
      {label}
    </Button>
  );
}

/* ─── Permission Request Block (tool pre-execution authorization) ─── */
// 渲染一条 permissionRequest 自定义消息。三种态：
// - answerable（pending 且 isLive）：主题浅底与柔和主色边框，三按钮可点。
// - decided（once/always/denied/dismissed）：退回柔和淡色卡片底面与清晰文字，标题与被选中按钮
//   保持主题色文字 + 淡色主题底纹区分并表示已锁定不可再操作，dismissed 无任何按钮高亮。
// - expired（pending 但 !isLive，例如 SW 重启后无活 agent 在等）：柔和淡色卡片底面，
//   按钮禁用，额外显示「已失效」。
export function PermissionRequestBlock({
  title,
  permissions,
  sourceCode,
  allowAlways = true,
  alwaysInConversation,
  alwaysLabel,
  alwaysDescription,
  decision,
  isLive,
  onResolve,
}: {
  title: string;
  permissions: string[];
  sourceCode?: string;
  allowAlways?: boolean;
  alwaysInConversation?: boolean;
  alwaysLabel?: string;
  alwaysDescription?: string;
  decision: 'pending' | 'once' | 'always' | 'denied' | 'dismissed';
  isLive: boolean;
  onResolve?: (decision: 'once' | 'always' | 'denied') => void;
}) {
  const pending = decision === 'pending';
  const answerable = pending && isLive && !!onResolve;
  const expired = pending && !isLive;

  return (
    <div
      className={cn(
        'relative mt-3 p-3.5 rounded-lg border',
        answerable ? 'border-primary/25 bg-primary/[0.04]' : 'border-border/80 bg-muted',
      )}
    >
      <div
        className={cn(
          'flex items-start gap-2 font-medium text-[0.85rem] mb-1.5',
          expired ? 'text-foreground' : 'text-primary',
        )}
      >
        <ShieldAlert
          className={cn(
            'size-4.5 shrink-0 mt-0.5',
            expired ? 'text-muted-foreground' : 'text-primary',
          )}
        />
        <span className="whitespace-pre-wrap">{title}</span>
      </div>

      {/* Requested permissions — omitted entirely when none declared */}
      {permissions.length > 0 && (
        <div className="text-[0.8rem] text-muted-foreground">
          {t('chat.permission.requests')}
          <ul className="mt-1 space-y-1 text-foreground/90">
            {permissions.map((perm, i) => (
              <li key={`${i}-${perm}`} className="flex items-start gap-1.5">
                <span className={cn('mt-0.5 shrink-0', answerable ? 'text-primary' : 'text-muted-foreground')}>•</span>
                <span>{describePermission(perm)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Expired notice — only when a persisted pending card has no live agent */}
      {expired && (
        <div className="text-xs text-muted-foreground italic mt-2">
          {t('chat.permission.expired')}
        </div>
      )}

      {sourceCode !== undefined && pending && (
        <pre
          dir="ltr"
          className={cn(
            'mt-2 max-h-64 overflow-auto rounded-md border p-2 text-xs',
            answerable ? 'bg-muted/45' : 'bg-background/70',
          )}
        >
          <code>{sourceCode}</code>
        </pre>
      )}

      {/* Decision buttons */}
      <div className="flex flex-wrap gap-2 mt-2.5">
        <PromptOptionButton
          label={t('chat.permission.deny')}
          selected={decision === 'denied'}
          disabled={!answerable}
          onClick={answerable ? () => onResolve!('denied') : undefined}
        />
        <PromptOptionButton
          label={t('chat.permission.allowOnce')}
          selected={decision === 'once'}
          disabled={!answerable}
          onClick={answerable ? () => onResolve!('once') : undefined}
        />
        {allowAlways && (
          <PromptOptionButton
            label={alwaysInConversation ? t('chat.permission.allowConversationAlways') : alwaysLabel ?? t('chat.permission.allowAlways')}
            description={alwaysInConversation ? alwaysDescription ?? t('chat.permission.allowConversationAlwaysDescription') : undefined}
            selected={decision === 'always'}
            disabled={!answerable}
            onClick={answerable ? () => onResolve!('always') : undefined}
          />
        )}
      </div>
    </div>
  );
}
