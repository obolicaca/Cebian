export interface DocumentReadRange {
  start_line?: number;
  end_line?: number;
  start_column?: number;
  section?: string;
  cells?: string;
}

function cellCoordinate(address: string): { column: number; row: number } {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(address);
  if (!match) throw new Error('Use an A1 cell address or a range such as B2:D10.');
  return { column: [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0), row: Number(match[2]) };
}

export function readDocumentRange(text: string, range: DocumentReadRange, maxChars: number): string {
  let lines = text.split('\n');
  if (range.section) {
    const index = lines.findIndex(line => /^#{1,6}\s/u.test(line) && line.replace(/^#+\s+/u, '').trim() === range.section);
    if (index < 0) {
      const headings = lines.filter(line => /^#{1,6}\s/u.test(line)).join('\n').slice(0, maxChars);
      throw new Error(`Section not found: ${range.section}. Available headings:\n${headings}`);
    }
    const depth = lines[index].match(/^#+/u)?.[0].length ?? 1;
    const end = lines.findIndex((line, i) => i > index && /^#{1,6}\s/u.test(line) && line.indexOf(' ') <= depth);
    lines = lines.slice(index, end < 0 ? undefined : end);
  }
  if (range.cells) {
    if (!range.section) throw new Error('Set section to the worksheet name when reading a cell range.');
    const [from, to = from, ...extra] = range.cells.trim().toUpperCase().split(':');
    if (extra.length) throw new Error('Use one A1 cell range.');
    const first = cellCoordinate(from);
    const last = cellCoordinate(to);
    if (first.column > last.column || first.row > last.row) throw new Error('The cell range is reversed.');
    lines = lines.filter(line => {
      const address = /^([A-Z]{1,3}[1-9]\d{0,6})\t/u.exec(line)?.[1];
      if (!address) return false;
      const { column, row } = cellCoordinate(address);
      return column >= first.column && column <= last.column && row >= first.row && row <= last.row;
    });
    if (!lines.length) return '[No populated cells in the selected range]';
  }
  const start = Math.max(1, Math.trunc(range.start_line ?? 1));
  const column = Math.max(1, Math.trunc(range.start_column ?? 1));
  if (start > lines.length) throw new Error(`Start line ${start} exceeds total lines (${lines.length}).`);
  const end = Math.min(lines.length, Math.trunc(range.end_line ?? lines.length));
  if (end < start) throw new Error('End line is before start line.');
  let output = '';
  let next = start;
  for (; next <= end; next++) {
    const line = next === start ? lines[next - 1].slice(column - 1) : lines[next - 1];
    if (output.length + line.length + 1 > maxChars) {
      if (output) break;
      const cutoff = maxChars - Number(/[\uD800-\uDBFF]/u.test(line.charAt(maxChars - 1)));
      return line.slice(0, cutoff) + `\n[Continue with start_line=${next}, start_column=${column + cutoff}]`;
    } else {
      output += line + '\n';
    }
  }
  const continuation = next <= end ? `\n[Continue with start_line=${next}]` : '';
  return `[Lines ${start}–${next - 1} of ${lines.length}]\n${output}${continuation}`;
}
