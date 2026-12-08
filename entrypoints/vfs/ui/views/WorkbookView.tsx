import { useState } from 'react';
import { t } from '@/lib/i18n';
import type { SheetPreview } from '@/lib/content/read-office-spreadsheet';

export function WorkbookView({ sheets }: { sheets: SheetPreview[] }) {
  const [selected, setSelected] = useState(0);
  const sheet = sheets[selected];
  return <section className="space-y-3 p-4">
    <p className="text-xs text-muted-foreground">{t('vfs.sheetPreview')}</p>
    <div className="flex gap-1 overflow-x-auto border-b">{sheets.map((item, i) =>
      <button key={item.name} type="button" aria-pressed={i === selected} onClick={() => setSelected(i)}
        className="shrink-0 border-b-2 border-transparent px-3 py-2 text-sm aria-pressed:border-primary aria-pressed:font-semibold">{item.name}</button>)}</div>
    {sheet?.rows.length ? <div className="overflow-auto"><table className="border-collapse text-sm">
      <thead><tr><th />{sheet.columns.map(col => <th scope="col" key={col} className="border bg-muted px-3">{col}</th>)}</tr></thead>
      <tbody>{sheet.rows.map((row, i) => <tr key={i}><th scope="row" className="border bg-muted px-2">{i + sheet.firstRow}</th>
        {row.map((cell, j) => <td key={j} className="border px-3 py-1 whitespace-pre-wrap">{cell}</td>)}</tr>)}</tbody>
    </table></div> : <p>{t('vfs.noSheetCells')}</p>}
    {sheet?.truncated && <p className="text-xs text-muted-foreground">{t('vfs.sheetLimit')}</p>}
  </section>;
}
