import { lazy, Suspense, useMemo } from 'react';
import { parseAllDocuments } from 'yaml';
import { t } from '@/lib/i18n';
import { TextView } from './TextView';
import { readOfficeNotebook } from '@/lib/content/read-office-notebook';

const MarkdownView = lazy(() => import('./MarkdownView').then(module => ({ default: module.MarkdownView })));

// Bound the number of DOM cells independently of the size of the source file.
export function tablePreview(text: string, delimiter: string) {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false, closed = false, columns = 0, limited = false;
  function finishCell() {
    if (++columns <= 100) row.push(cell);
    else limited = true;
    cell = ''; closed = false;
  }
  const source = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (rows.length === 200) return { rows, rowLimit: true, columnLimit: limited };
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (source[i + 1] === '"') { cell += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === delimiter) finishCell();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      finishCell(); rows.push(row); row = []; columns = 0;
    } else if (ch === '"' && !cell && !closed) quoted = true;
    else if (closed || ch === '"') throw new SyntaxError(`Unexpected character at ${i + 1}`);
    else cell += ch;
  }
  if (quoted) throw new SyntaxError('Unclosed quoted field');
  if (cell || row.length || closed) { finishCell(); rows.push(row); }
  return { rows, rowLimit: false, columnLimit: limited };
}

/** Validate the grammar, then format the source tokens without converting their values. */
export function formatJsonSource(source: string): string {
  JSON.parse(source);
  const parts: string[] = [];
  let depth = 0, previous = '';
  const newline = () => '\n' + '  '.repeat(Math.min(depth, 16));
  for (const [token] of source.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)) {
    const closing = token === '}' || token === ']';
    const afterOpening = previous === '{' || previous === '[';
    if (closing) depth--;
    if ((closing && !afterOpening) || (!closing && afterOpening) || previous === ',') parts.push(newline());
    if (previous === ':') parts.push(' ');
    parts.push(token);
    if (token === '{' || token === '[') depth++;
    previous = token;
  }
  return parts.join('');
}

export default function StructuredView({ ext, content }: { ext: string; content: string }) {
  return useMemo(() => {
    try {
      if (content.length > 2_000_000) return <p className="p-4">{t('vfs.structuredLimit')}</p>;
      if (ext === 'csv' || ext === 'tsv') {
        const { rows, rowLimit, columnLimit } = tablePreview(content, ext === 'csv' ? ',' : '\t');
        return <div className="overflow-x-auto p-4"><table className="border-collapse text-sm"><tbody>
          {rows.map((row, i) => <tr key={i} className="even:bg-muted/40">{row.map((cell, j) =>
            <td key={j} className="border px-3 py-1.5 align-top whitespace-pre-wrap">{cell}</td>)}</tr>)}
        </tbody></table>{rowLimit && <p>{t('vfs.previewRowLimit')}</p>}{columnLimit && <p>{t('vfs.previewColumnLimit')}</p>}</div>;
      }
      const source = content.replace(/^\uFEFF/, '');
      if (ext === 'ipynb') {
        const notebook = readOfficeNotebook(source);
        return <Suspense fallback={t('common.loading')}><MarkdownView content={notebook} /></Suspense>;
      }
      let formatted: string;
      if (ext === 'yaml' || ext === 'yml') {
        formatted = parseAllDocuments(source).map(doc => {
          if (doc.errors.length) throw doc.errors[0];
          // Stringify the syntax tree without expanding aliases.
          return doc.toString();
        }).join('\n');
      } else if (ext === 'jsonl' || ext === 'ndjson') {
        formatted = source.split(/\r?\n/).flatMap((line, i) => {
          if (!line.trim()) return [];
          try { return [formatJsonSource(line)]; }
          catch (error) { throw new SyntaxError(`${i + 1}: ${error instanceof Error ? error.message : error}`); }
        }).join('\n\n');
      } else formatted = formatJsonSource(source);
      return <TextView content={formatted} />;
    } catch (error) {
      return <p className="p-4 text-sm" role="status">{t('vfs.invalidData', [error instanceof Error ? error.message : String(error)])}</p>;
    }
  }, [content, ext]);
}
