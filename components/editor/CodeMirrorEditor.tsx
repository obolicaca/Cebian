/**
 * CodeMirror 6 React wrapper component.
 *
 * Provides a ready-to-use editor with theme sync, language support,
 * and optional {{variable}} template highlighting/completion.
 */
import { useRef, useEffect, useState, useMemo } from 'react';
import { EditorState, Compartment, Prec } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  keymap,
  placeholder as cmPlaceholder,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { yaml } from '@codemirror/lang-yaml';
import { javascript } from '@codemirror/lang-javascript';
import { syntaxHighlighting, defaultHighlightStyle, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { oneDark } from '@codemirror/theme-one-dark';
import { Spinner } from '@/components/ui/spinner';
import { templateHighlight } from './extensions/template-highlight';
import { templateCompletion } from './extensions/template-completion';
import type { TemplateScene } from '@/lib/ai-config/template';

// ─── Language resolver ───

type CodeMirrorLanguage = 'markdown' | 'yaml' | 'javascript';

function getLanguageExtension(lang?: CodeMirrorLanguage) {
  switch (lang) {
    case 'markdown': return markdown();
    case 'yaml': return yaml();
    case 'javascript': return javascript();
    // 未指定语言：纯文本编辑，不做语法高亮（调用方按文件类型决定是否传语言包）。
    default: return [];
  }
}

// Custom highlight: remove heading underlines, YAML light-mode contrast
const customHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, textDecoration: 'none', fontWeight: 'bold' },
  { tag: tags.heading1, textDecoration: 'none', fontWeight: 'bold' },
  { tag: tags.heading2, textDecoration: 'none', fontWeight: 'bold' },
  { tag: tags.heading3, textDecoration: 'none', fontWeight: 'bold' },
  { tag: tags.emphasis, textDecoration: 'none', fontStyle: 'italic' },
  { tag: tags.strong, textDecoration: 'none', fontWeight: 'bold' },
]);

// ─── Props ───

interface CodeMirrorEditorProps {
  value: string;
  onChange: (value: string) => void;
  language?: CodeMirrorLanguage;
  isDark?: boolean;
  placeholder?: string;
  readOnly?: boolean;
  /** 传入场景即开启 {{变量}} 高亮 + 自动完成，并按场景过滤可用变量；不传则不开。 */
  templateVarScene?: TemplateScene;
  /** 可见标签的 id：挂到真正带 role="textbox" 的 content DOM 上，读屏才念得出这是什么框。 */
  labelledBy?: string;
  className?: string;
}

// ─── Component ───

export function CodeMirrorEditor({
  value,
  onChange,
  language,
  isDark = true,
  placeholder = '',
  readOnly = false,
  templateVarScene,
  labelledBy,
  className = '',
}: CodeMirrorEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const [ready, setReady] = useState(false);

  // Compartments for dynamic reconfiguration (no editor recreation needed)
  const themeComp = useMemo(() => new Compartment(), []);
  const readOnlyComp = useMemo(() => new Compartment(), []);

  // Keep onChange ref current without recreating editor
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!containerRef.current) return;

    const extensions = [
      lineNumbers(),
      drawSelection(),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      syntaxHighlighting(customHighlightStyle),
      getLanguageExtension(language),
      EditorView.lineWrapping,
      Prec.high(EditorView.theme({
        '&': { backgroundColor: 'var(--card)', color: 'var(--foreground)' },
        '&.cm-focused': { outline: 'none' },
        '.cm-content': { fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace' },
        '.cm-gutters': {
          fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
          backgroundColor: 'var(--muted)',
          color: 'var(--muted-foreground)',
          borderRight: '1px solid var(--border)',
        },
        '.cm-cursor': { borderLeftColor: 'var(--foreground)' },
        '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 40%, transparent)' },
        '.cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--accent) 55%, transparent)' },
      })),
      themeComp.of(isDark ? oneDark : []),
      readOnlyComp.of(EditorState.readOnly.of(readOnly)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChangeRef.current(update.state.doc.toString());
        }
      }),
    ];

    if (labelledBy) {
      extensions.push(EditorView.contentAttributes.of({ 'aria-labelledby': labelledBy }));
    }
    if (placeholder) extensions.push(cmPlaceholder(placeholder));
    if (templateVarScene) {
      extensions.push(templateHighlight());
      extensions.push(templateCompletion(templateVarScene));
    }

    const state = EditorState.create({ doc: value, extensions });
    const view = new EditorView({ state, parent: containerRef.current });
    viewRef.current = view;
    setReady(true);

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [language, templateVarScene, placeholder, labelledBy]);

  // Reconfigure theme without destroying editor
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeComp.reconfigure(isDark ? oneDark : []),
    });
  }, [isDark, themeComp]);

  // Reconfigure readOnly without destroying editor
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyComp.reconfigure(EditorState.readOnly.of(readOnly)),
    });
  }, [readOnly, readOnlyComp]);

  // Sync external value changes (e.g. switching files) without recreating editor
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentDoc = view.state.doc.toString();
    if (currentDoc !== value) {
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: value },
      });
    }
  }, [value]);

  return (
    <div className={`relative h-full min-h-0 ${className}`}>
      {!ready && (
        <div className="absolute inset-0 flex items-center justify-center bg-background/50 z-10">
          <Spinner className="size-5" />
        </div>
      )}
      <div
        ref={containerRef}
        className="h-full min-h-0 [&_.cm-editor]:h-full [&_.cm-editor]:min-h-0 [&_.cm-scroller]:overflow-auto text-[13px]"
      />
    </div>
  );
}

export type { CodeMirrorLanguage };
