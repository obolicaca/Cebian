/**
 * CsvTableEditor — CSV/TSV 预览表格的就地编辑。
 * 单元格点击进入编辑（input），失焦/Enter 提交；行尾删除按钮、表尾追加行。
 * 每次改动对**源文件全量解析**后应用变换再序列化写回（预览截断只影响展示，
 * 不截断写回——否则超限的行列会被静默丢掉）；超预览上限的部分提示去源码视图。
 */
import { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { t } from '@/lib/i18n';
import { parseDelimitedTable, serializeTable, setTableCell, appendTableRow, removeTableRow, type TableRow } from '@/lib/content/delimited-table';

interface CsvTableEditorProps {
  rows: TableRow[];
  /** 源文件全文：写回时全量解析，保住预览未展示的行列。 */
  content: string;
  delimiter: string;
  rowLimit: boolean;
  columnLimit: boolean;
  onChange: (value: string) => void;
  /** 冲突确认等场景冻结编辑。 */
  readOnly?: boolean;
}

function CsvTableEditor({ rows, content, delimiter, rowLimit, columnLimit, onChange, readOnly }: CsvTableEditorProps) {
  const [editing, setEditing] = useState<{ row: number; col: number; multiline: boolean } | null>(null);
  const [draft, setDraft] = useState('');

  // 全量解析失败（畸形引号等）时退回不可编辑：预览侧 tablePreview 已展示错误。
  const table = useMemo(() => {
    try { return parseDelimitedTable(content, delimiter); }
    catch { return null; }
  }, [content, delimiter]);

  const truncated = rowLimit || columnLimit;
  const editable = !readOnly && table !== null;

  const write = (nextRows: TableRow[]) => {
    if (!table) return;
    onChange(serializeTable({ ...table, rows: nextRows }, delimiter));
  };

  const commit = () => {
    if (!editing || !editable || !table) return;
    const next = setTableCell(table.rows, editing.row, editing.col, draft);
    setEditing(null);
    if (next !== table.rows) write(next);
  };

  // 只读切换或外部重载导致编辑坐标越界时自动退出编辑态。
  useEffect(() => {
    if (!editing) return;
    if (!editable || editing.row >= rows.length || editing.col >= (rows[editing.row]?.length ?? 0)) {
      setEditing(null);
    }
  }, [editing, editable, rows]);

  return (
    <div className="overflow-x-auto p-4" data-quote-source="">
      <table className="border-collapse text-sm">
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="even:bg-muted/40 group">
              {row.map((cell, colIndex) => {
                const isEditing = editing?.row === rowIndex && editing.col === colIndex;
                return (
                  <td
                    key={colIndex}
                    className="border px-3 py-1.5 align-top whitespace-pre-wrap cursor-text min-w-16"
                    onClick={() => {
                      if (isEditing || !editable) return;
                      setEditing({ row: rowIndex, col: colIndex, multiline: cell.includes('\n') });
                      setDraft(cell);
                    }}
                  >
                    {isEditing ? (
                      editing.multiline ? (
                        <textarea
                          autoFocus
                          rows={Math.min(6, draft.split('\n').length + 1)}
                          className="w-full min-w-32 bg-transparent outline-none border-b border-primary resize-y"
                          value={draft}
                          onChange={event => setDraft(event.target.value)}
                          onBlur={commit}
                          onKeyDown={event => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                              event.preventDefault();
                              commit();
                            }
                            if (event.key === 'Escape') setEditing(null);
                          }}
                        />
                      ) : (
                        <input
                          autoFocus
                          className="w-full min-w-24 bg-transparent outline-none border-b border-primary"
                          value={draft}
                          onChange={event => setDraft(event.target.value)}
                          onBlur={commit}
                          onKeyDown={event => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === 'Enter') commit();
                            if (event.key === 'Escape') setEditing(null);
                          }}
                        />
                      )
                    ) : cell}
                  </td>
                );
              })}
              <td className="pl-1 align-middle">
                {editable && <button
                  type="button"
                  aria-label={t('vfs.editor.deleteRow')}
                  title={t('vfs.editor.deleteRow')}
                  className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-opacity"
                  onClick={() => table && write(removeTableRow(table.rows, rowIndex))}
                >
                  <Trash2 className="size-3.5" />
                </button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editable && !truncated && (
        <button
          type="button"
          className="mt-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => table && write(appendTableRow(table.rows))}
        >
          <Plus className="size-3.5" />
          {t('vfs.editor.appendRow')}
        </button>
      )}
      {rowLimit && <p className="mt-2 text-xs text-muted-foreground">{t('vfs.previewRowLimit')}</p>}
      {columnLimit && <p className="mt-2 text-xs text-muted-foreground">{t('vfs.previewColumnLimit')}</p>}
      {truncated && <p className="mt-1 text-xs text-muted-foreground">{t('vfs.editor.editRestInSource')}</p>}
    </div>
  );
}

export { CsvTableEditor };
