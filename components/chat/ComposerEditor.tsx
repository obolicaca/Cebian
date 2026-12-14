import { attachmentToken, describeCopiedChatText, findAttachmentTokens, type CopyableAttachment } from '@/lib/agent/attachment-tokens';
import { RECORDING_MIME, type Attachment, type ImageAttachment } from '@/lib/agent/attachments';
import { toast } from 'sonner';
import { downloadFile } from '@/lib/browser/downloads';
import { recordingMetaText, recordingTitle } from './recording-meta';
import { ATTACHMENT_LABEL_CLASS, attachmentName, attachmentPillClass, attachAttachmentPreview, imageAttachmentSrc, previewImageAttachment } from './attachment-pill';
import { compactTabText, findTabReferences, tabLink, tabReferenceToken, type TabReference } from '@/lib/agent/tab-references';
import { findQuoteTokens } from '@/lib/agent/quote-tokens';
import { readCopiedChatReferences } from '@/lib/ui/clipboard';
import { attachHistoryPreview, attachPillPreview, attachTabPreview, handleTabLinkClick, QUOTE_PILL_STYLE, TAB_PILL_LAYOUT, TAB_TITLE_LINK_CLASS } from './tab-preview';

/**
 * ComposerEditor — the chat composer's rich-text input (CodeMirror 6).
 *
 * The doc is plain text; installed-Skill references (`/name`) are rendered as
 * atomic inline pills via replace decorations, so a Skill sits in the text
 * flow exactly where the user typed it (issue: inline Skills). The picked
 * slash Prompt is an inline pill too: its `/name` token lives in the doc at
 * the insertion point, while the expanded body stays in ChatInput state.
 *
 * CodeMirror owns caret / IME / undo; ChatInput keeps owning the string state
 * and all send / menu / history logic through the imperative handle below.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { Annotation, Compartment, EditorState, Prec, RangeSet, Transaction, type Extension } from '@codemirror/state';
import { Decoration, drawSelection, EditorView, keymap, placeholder as cmPlaceholder, type DecorationSet, type PluginValue, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory, insertNewline } from '@codemirror/commands';
import { findPromptTokens, findSkillTokens, type SkillNameRef, type SkillToken } from '@/lib/ai-config/skill-tokens';
import { SKILL_PILL_CLASS, SKILL_PILL_ICON_SVG } from '@/components/chat/SkillPill';
import { PROMPT_PILL_CLASS, PROMPT_PILL_ICON_SVG } from '@/components/chat/PromptPill';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import { t } from '@/lib/i18n';
import { bindSkills, skillBindings, skillHistory, skillIndex, updateSkillIndex } from './skill-bindings';
import { composerKeydown } from './composer-keyboard';
import { openLibraryOriginal, openSkillOriginal } from './library-preview';

/** Marks programmatic whole-doc writes so they don't look like user typing. */
const externalSync = Annotation.define<boolean>();

function pillRemoveButton(label: string, onRemove: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'absolute inset-0 grid place-items-center rounded-sm opacity-0 group-hover:opacity-100 focus:opacity-100';
  button.setAttribute('aria-label', label);
  button.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>';
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', onRemove);
  return button;
}

function removePillRange(view: EditorView, from: number, end: number) {
  if (view.state.readOnly) return;
  const to = view.state.sliceDoc(end, end + 1) === ' ' ? end + 1 : end;
  view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: 'delete.selection' });
  view.focus();
}

class SkillPillWidget extends WidgetType {
  private detach?: () => void;
  private gesture?: AbortController;
  constructor(readonly name: string, readonly filePath: string, readonly description?: string) { super(); }
  override eq(other: SkillPillWidget) {
    return other.name === this.name && other.filePath === this.filePath && other.description === this.description;
  }
  override toDOM(view: EditorView) {
    const span = document.createElement('span');
    span.className = SKILL_PILL_CLASS + ' cursor-pointer hover:bg-info/20';
    span.setAttribute('aria-label', this.name);
    const hint = t('chat.composer.viewOriginal');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'flex min-w-0 cursor-pointer items-center gap-1';
    open.setAttribute('aria-label', `${hint} · ${this.name}`);
    open.innerHTML = SKILL_PILL_ICON_SVG;
    const label = document.createElement('span');
    label.className = 'min-w-0 truncate';
    label.textContent = this.name;
    open.append(label);

    // 单击保留选区。越过拖动阈值才把原始按下位置交给 CodeMirror 接管拖选。
    let dragged = false;
    open.addEventListener('mousedown', start => {
      if (start.button !== 0) return;
      start.preventDefault();
      dragged = false;
      this.gesture?.abort();
      const gesture = this.gesture = new AbortController();
      const options = { capture: true, signal: gesture.signal };
      document.addEventListener('mousemove', event => {
        if (!(event.buttons & 1)) return gesture.abort();
        if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) <= 4) return;
        dragged = true;
        gesture.abort();
        span.dispatchEvent(new MouseEvent('mousedown', start));
      }, options);
      document.addEventListener('mouseup', () => gesture.abort(), options);
      window.addEventListener('blur', () => gesture.abort(), options);
    });
    open.addEventListener('click', event => {
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || (event.detail && dragged)) return;
      void openSkillOriginal(this.filePath).catch(error => toast.error(error.message));
    });
    const remove = pillRemoveButton(t('chat.composer.removeSkillReference', [this.name]), () => {
      const from = view.posAtDOM(span);
      const to = from + this.name.length + 1;
      if (view.state.sliceDoc(from, to) === '/' + this.name) removePillRange(view, from, to);
    });
    remove.className = 'grid size-3.5 shrink-0 cursor-pointer place-items-center rounded-sm hover:bg-foreground/10';
    span.append(open, remove);
    this.detach = attachPillPreview(span, this.description ?? '', hint, undefined, 'full');
    return span;
  }
  override destroy() {
    this.gesture?.abort();
    this.detach?.();
  }
  override ignoreEvent(event: Event) { return event.target instanceof Element && !!event.target.closest('button'); }
}

class PromptPillWidget extends WidgetType {
  private detach?: () => void;
  constructor(readonly name: string, readonly preview?: string) { super(); }
  override eq(other: PromptPillWidget) { return other.name === this.name && other.preview === this.preview; }
  override toDOM(view: EditorView) {
    const span = document.createElement('span');
    span.className = PROMPT_PILL_CLASS + ' group';
    span.setAttribute('aria-label', this.name);
    span.dataset.promptPill = 'true';
    const icon = document.createElement('span');
    icon.className = 'relative size-3.5 shrink-0';
    const file = document.createElement('span');
    file.className = 'absolute inset-0 group-hover:invisible group-focus-within:invisible';
    file.innerHTML = PROMPT_PILL_ICON_SVG;
    icon.append(file, pillRemoveButton(t('chat.composer.removePromptReference', [this.name]), () => {
      const from = view.posAtDOM(span);
      const to = from + this.name.length + 1;
      if (view.state.sliceDoc(from, to) === '/' + this.name) removePillRange(view, from, to);
    }));
    const label = document.createElement('span');
    label.className = 'min-w-0 truncate';
    label.textContent = this.name;
    span.append(icon, label);
    if (this.preview?.trim()) this.detach = attachPillPreview(span, this.preview, undefined, undefined, 'copyable');
    return span;
  }
  override destroy() { this.detach?.(); }
  override ignoreEvent(event: Event) { return event.target instanceof Element && !!event.target.closest('button'); }
}

class AttachmentPillWidget extends WidgetType {
  private detach?: () => void;
  constructor(readonly id: string, readonly attachment: Attachment | undefined, readonly onEditImage: PillConfig['onEditImage']) { super(); }
  override eq(other: AttachmentPillWidget) {
    return other.id === this.id && other.attachment === this.attachment && other.onEditImage === this.onEditImage;
  }
  override toDOM(view: EditorView) {
    const pill = document.createElement('span');
    const att = this.attachment;
    if (!att) return pill;
    pill.dataset.attachmentPill = att.type;
    const name = att.type === 'element' ? att.selector : (att.type === 'recording' || att.type === 'folder') ? att.name : attachmentName(att);
    pill.className = attachmentPillClass(att.type);
    const original = att.librarySource && att.type !== 'element' && att.type !== 'recording';
    const hint = original ? t('chat.composer.viewOriginal') : undefined;
    const icon = document.createElement('span');
    icon.className = 'group relative size-3.5 shrink-0';
    const visual = document.createElement('span');
    visual.className = 'absolute inset-0 group-hover:invisible group-focus-within:invisible';
    const label = document.createElement((att.type === 'image' && !original) || att.type === 'recording' ? 'button' : 'span');
    label.className = ATTACHMENT_LABEL_CLASS;
    label.textContent = name;
    if (att.type === 'image') {
      const img = document.createElement('img');
      img.src = imageAttachmentSrc(att);
      img.alt = '';
      img.className = 'size-full rounded-sm object-cover';
      visual.append(img);
      if (!original) {
        pill.addEventListener('mousedown', (event) => event.preventDefault());
        pill.addEventListener('click', (event) => {
          if (icon.contains(event.target as Node)) return;
          const edit = this.onEditImage;
          if (edit) edit(att);
          else previewImageAttachment(att);
        });
        (label as HTMLButtonElement).type = 'button';
      }
    } else if (att.type === 'element' || att.type === 'recording') {
      const shape = att.type === 'element'
        ? '<circle cx="12" cy="12" r="8"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>'
        : '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 3v18M17 3v18M3 8h4m-4 8h4m10-8h4m-4 8h4"/>';
      visual.innerHTML = `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">${shape}</svg>`;
    } else if (att.type === 'folder' && !att.office) {
      visual.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
      label.textContent = att.archive !== undefined ? name : name + ' · ' + t('chat.composer.folderSelection', att.fileCount);
    } else {
      visual.innerHTML = PROMPT_PILL_ICON_SVG;
    }
    const remove = pillRemoveButton(t('common.delete') + ' ' + name, () => {
      const from = view.posAtDOM(pill);
      const token = attachmentToken(this.id);
      if (view.state.sliceDoc(from, from + token.length) === token) removePillRange(view, from, from + token.length);
    });
    if (original) {
      pill.classList.add('cursor-pointer', att.type === 'image' ? 'hover:bg-purple-500/20' : 'hover:bg-success/20');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'flex min-w-0 cursor-pointer items-center gap-1';
      open.setAttribute('aria-label', `${hint} · ${name}`);
      visual.className = 'size-3.5 shrink-0';
      open.append(visual, label);
      let start: MouseEvent | undefined;
      open.addEventListener('mousedown', event => {
        start = event;
        event.preventDefault();
      });
      open.addEventListener('click', event => {
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.detail && (!start || Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 4)) return;
        void openLibraryOriginal(att).catch(error => toast.error(error.message));
      });
      remove.className = 'grid size-3.5 shrink-0 cursor-pointer place-items-center rounded-sm hover:bg-foreground/10';
      pill.append(open, remove);
    } else {
      icon.append(visual, remove);
      pill.append(icon, label);
    }
    if (att.type === 'folder' && att.office) {
      this.detach = attachAttachmentPreview(pill, name, att.office.preview, hint);
    } else if (att.type === 'element') {
      this.detach = attachPillPreview(pill, [att.selector, att.textContent].filter(Boolean).join('\n'), att.tabUrl, undefined, 'full');
    } else if (att.type === 'recording') {
      const button = label as HTMLButtonElement;
      button.type = 'button';
      button.className = 'flex min-w-0 cursor-pointer items-center gap-1';
      button.setAttribute('aria-label', t('chat.attachments.recordingDownload'));
      button.addEventListener('click', () => {
        void downloadFile(name, att.json, RECORDING_MIME).catch(() => toast.error(t('common.downloadFailed')));
      });
      const filename = document.createElement('span');
      filename.className = ATTACHMENT_LABEL_CLASS;
      filename.textContent = name;
      const meta = document.createElement('span');
      meta.className = 'truncate';
      meta.textContent = '· ' + recordingMetaText(att);
      button.replaceChildren(filename, meta);
      const har = att.har;
      if (har) {
        const download = document.createElement('button');
        download.type = 'button';
        download.className = 'shrink-0 cursor-pointer underline';
        download.textContent = 'HAR';
        download.setAttribute('aria-label', t('chat.attachments.recordingHarDownload'));
        download.addEventListener('click', () => {
          void downloadFile(har.name, har.json, 'application/json').catch(() => toast.error(t('common.downloadFailed')));
        });
        pill.append(download);
      }
      this.detach = attachPillPreview(pill, [name, recordingTitle(att)].join('\n'), undefined, undefined, 'full');
    } else {
      const preview = att.type === 'file' ? att.content
        : att.type === 'folder' ? (att.paths ?? att.files?.map(({ path }) => path))?.join('\n') : undefined;
      this.detach = attachAttachmentPreview(pill, name, preview, hint);
    }
    return pill;
  }
  override destroy() { this.detach?.(); }
  override ignoreEvent(event: Event) {
    return event.type !== 'keydown' || ((this.attachment?.type === 'image' || !!this.attachment?.librarySource) &&
      event.target instanceof Element && !!event.target.closest('button'));
  }
}

class QuotePillWidget extends WidgetType {
  private detach?: () => void;
  constructor(readonly quote: string, readonly title?: string) { super(); }
  override eq(other: QuotePillWidget) { return other.quote === this.quote && other.title === this.title; }
  override toDOM(view: EditorView) {
    const pill = document.createElement('span');
    pill.className = `group ${QUOTE_PILL_STYLE} ${TAB_PILL_LAYOUT}`;
    pill.dataset.quotePill = 'true';
    if (this.title !== undefined) pill.dataset.historyReference = 'true';
    const icon = document.createElement('span');
    icon.className = 'relative size-3.5 shrink-0';
    const glyph = document.createElement('span');
    glyph.className = 'absolute inset-0 grid place-items-center group-hover:invisible group-focus-within:invisible';
    if (this.title === undefined) glyph.textContent = '❝';
    else glyph.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" class="block size-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>';
    icon.append(glyph, pillRemoveButton(t('chat.removeQuote'), () => {
      const from = view.posAtDOM(pill);
      const token = findQuoteTokens(view.state.doc.toString()).find((item) => item.from === from);
      if (token) removePillRange(view, token.from, token.to);
    }));
    const label = document.createElement('span');
    label.className = 'min-w-0 truncate';
    label.textContent = compactTabText(this.title ?? this.quote, 28);
    pill.append(icon, label);
    this.detach = this.title === undefined
      ? attachPillPreview(pill, this.quote, undefined, undefined, 'full')
      : attachHistoryPreview(pill, this.title, this.quote);
    return pill;
  }
  override destroy() { this.detach?.(); }
}

class TabPillWidget extends WidgetType {
  private detach?: () => void;
  constructor(readonly reference: TabReference, readonly failure?: string) { super(); }
  override eq(other: TabPillWidget) {
    return other.reference.id === this.reference.id && other.reference.title === this.reference.title
      && other.reference.url === this.reference.url && other.reference.tabId === this.reference.tabId
      && other.reference.summary === this.reference.summary && other.reference.bodyUnavailable === this.reference.bodyUnavailable
      && other.failure === this.failure;
  }
  override toDOM(view: EditorView) {
    const span = document.createElement('span');
    span.className = 'group bg-primary/10 ' + TAB_PILL_LAYOUT + (this.failure ? ' text-destructive' : ' text-primary');
    span.dataset.tabReference = 'true';
    span.setAttribute('aria-label', [this.reference.title, this.failure].filter(Boolean).join(' · '));
    const icon = document.createElement('span');
    icon.className = 'relative size-3.5 shrink-0';
    icon.setAttribute('aria-hidden', 'true');
    const globe = document.createElement('span');
    globe.className = 'absolute inset-0 group-hover:invisible group-focus-within:invisible';
    globe.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><ellipse cx="12" cy="12" rx="4" ry="10"/></svg>';
    icon.append(globe);
    if (tabLink(this.reference.url) && chrome.tabs?.get) {
      void chrome.tabs.get(this.reference.tabId).then((tab) => {
        if (tab.url !== this.reference.url || !tab.favIconUrl) return;
        const image = document.createElement('img');
        image.className = globe.className + ' size-3.5 rounded-sm object-contain';
        image.alt = '';
        image.referrerPolicy = 'no-referrer';
        image.onload = () => globe.replaceWith(image);
        image.src = tab.favIconUrl;
      }).catch(() => {});
    }
    const remove = pillRemoveButton(t('chat.composer.removeTabReference', [this.reference.title]), () => {
      const token = findTabReferences(view.state.doc.toString()).find(({ ref }) => ref.id === this.reference.id);
      if (token) removePillRange(view, token.from, token.to);
    });
    const href = tabLink(this.reference.url);
    const label = href ? document.createElement('a') : document.createElement('span');
    label.className = href ? TAB_TITLE_LINK_CLASS : 'min-w-0 truncate';
    if (label instanceof HTMLAnchorElement && href) {
      label.href = href;
      label.target = '_blank';
      label.rel = 'noopener noreferrer';
      label.addEventListener('click', (event) => handleTabLinkClick(event, this.reference));
    }
    const status = this.failure ?? (this.reference.bodyUnavailable ? t('chat.composer.tabBodyUnavailable') : undefined);
    label.textContent = compactTabText(this.reference.title, 28) + (status ? ' · ' + status : '');
    span.append(icon, label);
    icon.removeAttribute('aria-hidden');
    icon.append(remove);
    this.detach = attachTabPreview(span, this.reference);
    return span;
  }
  override destroy() { this.detach?.(); }
}

type ComposerSkill = SkillNameRef & { description?: string };

interface PillConfig {
  inlineAttachments: ReadonlyMap<string, Attachment>;
  onEditImage?: (attachment: ImageAttachment) => void;
  tabFailures?: Readonly<Record<string, string>>;
  skills: readonly ComposerSkill[];
  promptNames: readonly string[];
  slashPrompts: readonly SlashPrompt[];
  version: number;
}

function buildDecorations(state: EditorState, cfg: PillConfig): { decorations: DecorationSet; atomic: DecorationSet } {
  const tokens = findSkillTokens(state.doc.toString(), cfg.skills, cfg.promptNames, state.field(skillBindings));
  const pills = tokens.map((token) =>
    Decoration.replace({
      widget: new SkillPillWidget(token.name, token.filePath, cfg.skills.find((skill) => skill.filePath === token.filePath)?.description),
      inclusiveStart: false,
      inclusiveEnd: false,
    }).range(token.from, token.to));
  for (const token of findTabReferences(state.doc.toString())) {
    pills.push(Decoration.replace({ widget: new TabPillWidget(token.ref, cfg.tabFailures?.[token.ref.id]) }).range(token.from, token.to));
  }
  for (const token of findAttachmentTokens(state.doc.toString())) {
    const widget = new AttachmentPillWidget(token.id, cfg.inlineAttachments.get(token.id), cfg.onEditImage);
    pills.push(Decoration.replace({ widget }).range(token.from, token.to));
  }
  for (const token of findQuoteTokens(state.doc.toString())) {
    pills.push(Decoration.replace({ widget: new QuotePillWidget(token.quote, token.title) }).range(token.from, token.to));
  }
  if (cfg.slashPrompts.length) {
    for (const token of findPromptTokens(state.doc.toString(), cfg.slashPrompts.map((p) => p.name))) {
      if (tokens.some(skill => skill.from === token.from)) continue;
      pills.push(Decoration.replace({
        widget: new PromptPillWidget(token.name, cfg.slashPrompts.find((p) => p.name === token.name)?.body),
        inclusiveStart: false,
        inclusiveEnd: false,
      }).range(token.from, token.to));
    }
  }
  return { decorations: Decoration.set(pills, true), atomic: Decoration.set(pills, true) };
}

/** Replace decorations hide the text; atomicRanges makes cursor / backspace
 *  treat each pill as one indivisible unit. */
class PillPlugin implements PluginValue {
  decorations: DecorationSet;
  atomic: DecorationSet;
  private version: number;
  constructor(view: EditorView, private cfg: () => PillConfig) {
    this.version = cfg().version;
    ({ decorations: this.decorations, atomic: this.atomic } = buildDecorations(view.state, cfg()));
  }
  update(update: ViewUpdate) {
    const cfg = this.cfg();
    if (update.docChanged || cfg.version !== this.version) {
      this.version = cfg.version;
      ({ decorations: this.decorations, atomic: this.atomic } = buildDecorations(update.state, cfg));
    }
  }
}

export interface ComposerEditorHandle {
  pendingPaste(): Promise<void> | undefined;
  focus(): void;
  canAcceptSuggestion(): boolean;
  insertLineBreak(): void;
  getValue(): string;
  getSelection(): { start: number; end: number };
  setSelectionRange(start: number, end: number): void;
  deleteRanges(ranges: { from: number; to: number }[]): void;
  replaceRange(from: number, to: number, insert: string, bindings?: readonly SkillToken[]): void;
  getScrollTop(): number;
  setScrollTop(top: number): void;
}

function isComposerLineBreak(event: KeyboardEvent): boolean {
  return event.key === 'Enter' && !event.altKey &&
    Number(event.shiftKey) + Number(event.ctrlKey) + Number(event.metaKey) === 1;
}

interface ComposerEditorProps {
  inlineAttachments: ReadonlyMap<string, Attachment>;
  onEditImage?: (attachment: ImageAttachment) => void;
  tabFailures?: Readonly<Record<string, string>>;
  value: string;
  /** doc / caret updates; `userTyped` false for programmatic whole-doc writes. */
  bindings: readonly SkillToken[];
  onUpdate: (text: string, caret: number, userTyped: boolean, bindings: readonly SkillToken[], historyAction?: 'undo' | 'redo') => void;
  skills: readonly ComposerSkill[];
  promptNames: readonly string[];
  slashPrompts: readonly SlashPrompt[];
  placeholder: string;
  suggestion?: string;
  disabled?: boolean;
  /** Return true when the key was consumed (send / menu nav / history…). */
  onKeyDown: (e: KeyboardEvent) => boolean;
  onPasteAttachments?: (
    text: string,
    attachments: ReadonlyMap<string, CopyableAttachment>,
    apply: (text: string) => boolean,
  ) => Promise<void>;
  onPasteText?: (text: string, promptNames: readonly string[]) => void;
  onPasteImages?: (e: ClipboardEvent) => void;
  onDropFiles?: (files: File[]) => void;
  className?: string;
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function ComposerEditor(
  { value, bindings, onUpdate, inlineAttachments, onEditImage, skills, promptNames, slashPrompts, placeholder, suggestion, disabled, onKeyDown, onPasteAttachments, onPasteText, onPasteImages, onDropFiles, className, tabFailures },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const pasteJobs = useRef(new Set<Promise<void>>());
  const propsRef = useRef({ onUpdate, onKeyDown, onPasteAttachments, onPasteText, onPasteImages, onDropFiles, onEditImage });
  propsRef.current = { onUpdate, onKeyDown, onPasteAttachments, onPasteText, onPasteImages, onDropFiles, onEditImage };
  const editImage = useCallback((attachment: ImageAttachment) => propsRef.current.onEditImage?.(attachment), []);
  const previewEdit = onEditImage ? editImage : undefined;
  const cfgRef = useRef<PillConfig>({ inlineAttachments, onEditImage: previewEdit, skills, promptNames, slashPrompts, tabFailures, version: 0 });
  const placeholderComp = useRef(new Compartment()).current;
  const editableComp = useRef(new Compartment()).current;

  useEffect(() => {
    if (!containerRef.current) return;
    const pendingPastes = new Set<{ from: number; to: number }>();
    const { keydown, listen } = composerKeydown((event, view) => {
      if (isComposerLineBreak(event)) return insertNewline(view);
      return propsRef.current.onKeyDown(event);
    });
    const pillPlugin = ViewPlugin.define((view) => new PillPlugin(view, () => cfgRef.current), {
      decorations: (plugin) => plugin.decorations,
    });
    const extensions: Extension[] = [
      history(),
      skillIndex,
      skillBindings.init(() => bindings),
      skillHistory,
      keymap.of([
        ...defaultKeymap.filter(({ key }) => key !== 'Enter'),
        ...historyKeymap,
      ]),
      EditorView.lineWrapping,
      // Draw from the editor selection so the caret is visible even on an empty line.
      drawSelection({ drawRangeCursor: false }),
      placeholderComp.of(cmPlaceholder(suggestion ?? placeholder)),
      pillPlugin,
      // pill（replace 装饰，含 Skill / Prompt / 标签页 / 引用）都是原子的。
      EditorView.atomicRanges.of((view) => view.plugin(pillPlugin)?.atomic ?? RangeSet.empty),
      editableComp.of(EditorView.editable.of(!disabled)),
      EditorView.theme({
        '&': { backgroundColor: 'transparent', fontSize: 'inherit' },
        '&.cm-focused': { outline: 'none' },
        '.cm-scroller': { overflowY: 'auto', minHeight: '3.25rem', maxHeight: '9.375rem', fontFamily: 'inherit', lineHeight: '1.625' },
        '.cm-content': { padding: '0.5rem 0.75rem', fontFamily: 'inherit' },
        '.cm-cursor': { borderLeftColor: 'var(--color-foreground)' },
        '.cm-content[contenteditable="false"] ~ .cm-cursorLayer': { visibility: 'hidden' },
        '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
          backgroundColor: 'color-mix(in srgb, var(--color-foreground) 22%, transparent)',
        },
        '.cm-line': { padding: '0' },
        '.cm-placeholder': { color: 'var(--color-muted-foreground, #888)', opacity: '0.5', maxWidth: '100%', overflowWrap: 'anywhere' },
      }),
      EditorView.contentAttributes.of({ role: 'textbox', 'aria-multiline': 'true', 'aria-label': placeholder }),
      Prec.highest(EditorView.domEventHandlers({
        keydown,
        paste: (e) => {
          e.preventDefault();
          const text = e.clipboardData?.getData('text/plain') ?? '';
          const view = viewRef.current;
          if (!view?.state.facet(EditorView.editable)) return true;
          if (text) {
            const plain = view.state.toText(text).toString();
            const { from, to } = view.state.selection.main;
            const range = { from, to };
            pendingPastes.add(range);
            const isCurrent = () => pendingPastes.has(range) && viewRef.current === view
              && view.state.facet(EditorView.editable);
            const apply = (text: string, promptNames?: readonly string[]) => {
              if (!isCurrent()) return false;
              pendingPastes.delete(range);
              const atPaste = view.state.selection.main.from === range.from && view.state.selection.main.to === range.to;
              view.dispatch({
                changes: { ...range, insert: text },
                selection: atPaste ? { anchor: range.from + text.length } : undefined,
                userEvent: 'input.paste',
                scrollIntoView: atPaste,
              });
              if (promptNames?.length) propsRef.current.onPasteText?.(text, promptNames);
              return true;
            };
            const preceding = Array.from(pasteJobs.current).at(-1);
            const job = readCopiedChatReferences(plain).then(async ({ promptNames, quotedText, attachments }) => {
              await preceding;
              if (!isCurrent()) return;
              const copied = new Map(Object.entries(attachments ?? {}));
              const applyRich = (restored: string) => {
                // 粘贴得到独立的网页引用，发送时会重新读取页面。
                const rich = restored === plain ? plain : findTabReferences(restored).reverse().reduce(
                  (result, { ref: { id, source, ...tab }, from, to }) =>
                    result.slice(0, from) + tabReferenceToken({ ...tab, id: crypto.randomUUID() }) + result.slice(to),
                  restored,
                );
                return apply(rich, promptNames);
              };
              if (quotedText && describeCopiedChatText(quotedText, copied) === plain) {
                const pasteAttachments = propsRef.current.onPasteAttachments;
                if (copied.size && pasteAttachments) await pasteAttachments(quotedText, copied, applyRich);
                else applyRich(quotedText);
              } else {
                apply(plain, promptNames);
              }
            }).catch(() => {
              apply(plain);
            }).finally(() => {
              pendingPastes.delete(range);
              pasteJobs.current.delete(job);
            });
            pasteJobs.current.add(job);
          }
          propsRef.current.onPasteImages?.(e);
          return true;
        },
        drop: (e) => {
          const files = Array.from(e.dataTransfer?.files ?? []);
          if (files.length === 0) return false;
          e.preventDefault();
          propsRef.current.onDropFiles?.(files);
          return true;
        },
      })),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const isPaste = update.transactions.some(tr => tr.isUserEvent('input.paste'));
          for (const range of pendingPastes) {
            const from = update.changes.mapPos(range.from, range.from === range.to && !isPaste ? -1 : 1);
            const to = range.from === range.to ? from : update.changes.mapPos(range.to, -1);
            if (from > to || update.changes.touchesRange(range.from, range.to) === 'cover'
              || update.startState.sliceDoc(range.from, range.to) !== update.state.sliceDoc(from, to)) {
              pendingPastes.delete(range);
            } else {
              range.from = from;
              range.to = to;
            }
          }
        }
        if (!update.docChanged && !update.selectionSet && update.state.field(skillBindings) === update.startState.field(skillBindings)) return;
        const external = update.transactions.some((tr) => tr.annotation(externalSync) === true);
        const historyAction = update.transactions.some((tr) => tr.isUserEvent('undo')) ? 'undo'
          : update.transactions.some((tr) => tr.isUserEvent('redo')) ? 'redo' : undefined;
        propsRef.current.onUpdate(
          update.state.doc.toString(),
          update.state.selection.main.head,
          update.docChanged && !external,
          update.state.field(skillBindings),
          historyAction,
        );
      }),
    ];
    const view = new EditorView({
      state: EditorState.create({ doc: value, extensions }),
      parent: containerRef.current,
    });
    viewRef.current = view;
    const unlisten = listen(view);
    return () => {
      unlisten?.();
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: placeholderComp.reconfigure(cmPlaceholder(suggestion ?? placeholder)) });
  }, [placeholderComp, placeholder, suggestion]);

  // External whole-doc writes (history / speech / fill / queue / clear).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value && view.state.field(skillBindings) === bindings) return;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
      selection: { anchor: value.length },
      effects: bindSkills.of(bindings),
      annotations: [externalSync.of(true), isolateHistory.of('full')],
    });
  }, [value, bindings]);

  // Pill config changes (installed index loaded, prompt picked, …).
  useEffect(() => {
    cfgRef.current = { inlineAttachments, onEditImage: previewEdit, skills, promptNames, slashPrompts, tabFailures, version: cfgRef.current.version + 1 };
    viewRef.current?.dispatch({ effects: updateSkillIndex.of({ skills, promptNames }) });
  }, [inlineAttachments, skills, promptNames, slashPrompts, tabFailures, previewEdit]);

  const placedAttachments = useRef(new Set<string>());
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const tokens = findAttachmentTokens(view.state.doc.toString());
    const additions = [...inlineAttachments.keys()].filter((id) => !placedAttachments.current.has(id) && !tokens.some((token) => token.id === id));
    placedAttachments.current = new Set(inlineAttachments.keys());
    const stale = tokens.filter(({ id }) => !inlineAttachments.has(id));
    if (stale.length) {
      view.dispatch({ changes: stale.map(({ from, to }) => ({
        from, to: view.state.sliceDoc(to, to + 1) === ' ' ? to + 1 : to,
      })), annotations: Transaction.addToHistory.of(false) });
    }
    if (!additions.length) return;
    const at = view.state.selection.main.to;
    const leading = at > 0 && !/\s/.test(view.state.sliceDoc(at - 1, at)) ? ' ' : '';
    const insert = leading + additions.map(attachmentToken).join(' ') + ' ';
    view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length } });
    view.focus();
  }, [inlineAttachments]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: editableComp.reconfigure(EditorView.editable.of(!disabled)) });
    if (disabled) return;

    // 打开侧栏或发送结束后，把空闲焦点交给输入框；保留用户在菜单等控件中的焦点。
    const focusComposer = () => {
      const active = document.activeElement;
      if (document.visibilityState === 'visible' &&
          (active === document.body || active?.hasAttribute('data-composer-send'))) {
        view.focus();
      }
    };
    focusComposer();
    document.addEventListener('visibilitychange', focusComposer);
    window.addEventListener('focus', focusComposer);
    return () => {
      document.removeEventListener('visibilitychange', focusComposer);
      window.removeEventListener('focus', focusComposer);
    };
  }, [disabled, editableComp]);

  useImperativeHandle(ref, () => ({
    pendingPaste: () => {
      const jobs = pasteJobs.current;
      if (!jobs.size) return;
      return (async () => {
        while (jobs.size) await Promise.all(jobs);
      })();
    },
    focus: () => viewRef.current?.focus(),
    canAcceptSuggestion: () => {
      const view = viewRef.current;
      return !!view?.hasFocus && !view.composing && view.state.doc.length === 0 &&
        !view.contentDOM.closest('footer')?.querySelector('[aria-haspopup][aria-expanded="true"]');
    },
    insertLineBreak: () => {
      const view = viewRef.current;
      if (view && insertNewline(view)) view.focus();
    },
    getValue: () => viewRef.current?.state.doc.toString() ?? '',
    getSelection: () => {
      const main = viewRef.current?.state.selection.main;
      return { start: main?.from ?? 0, end: main?.to ?? 0 };
    },
    setSelectionRange: (start, end) => {
      viewRef.current?.dispatch({ selection: { anchor: start, head: end } });
    },
    deleteRanges: ranges => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ changes: ranges, annotations: isolateHistory.of('full') });
      view.focus();
    },
    replaceRange: (from, to, insert, bindings) => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        changes: { from, to, insert },
        effects: bindings && bindSkills.of(bindings),
        annotations: bindings && isolateHistory.of('full'),
        selection: { anchor: from + insert.length },
      });
      view.focus();
    },
    getScrollTop: () => viewRef.current?.scrollDOM.scrollTop ?? 0,
    setScrollTop: (top) => { if (viewRef.current) viewRef.current.scrollDOM.scrollTop = top; },
  }), []);

  return <div ref={containerRef} className={className} />;
});

export { isComposerLineBreak };
