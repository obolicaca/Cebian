/** 工作表保留单元格坐标及原始数据。缺少缓存的公式由 SheetJS 用 z 类型表示。 */
async function openSpreadsheet(bytes: Uint8Array, extension: string, sheetRows?: number) {
  const ole = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((byte, i) => bytes[i] === byte);
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
  if ((extension === '.xls' || extension === '.et') && !ole) throw new Error('Invalid spreadsheet container');
  if (['.xlsx', '.xlsm', '.xlsb', '.numbers'].includes(extension) && !zip && !ole) {
    throw new Error('Invalid spreadsheet container');
  }
  const { read } = await import('xlsx');
  const book = read(bytes, { type: 'array', cellFormula: true, sheetStubs: true, cellHTML: false, sheetRows });
  const expectedType = extension === '.xlsm' ? 'xlsx' : extension.slice(1);
  // WPS ET 和传统 XLS 都基于 OLE/BIFF，SheetJS 不单列 ET 的 bookType。
  if (extension === '.xls' || extension === '.et') {
    if (book.bookType !== undefined && book.bookType !== 'xls' && book.bookType !== 'biff8') {
      throw new Error('Wrong spreadsheet format');
    }
  } else if (book.bookType !== expectedType) {
    throw new Error('Wrong spreadsheet format');
  }
  return book;
}

export interface SheetPreview {
  name: string;
  firstRow: number;
  columns: string[];
  rows: string[][];
  truncated: boolean;
}

export async function previewSpreadsheet(bytes: Uint8Array, extension: string): Promise<SheetPreview[]> {
  const book = await openSpreadsheet(bytes, extension, 201);
  const { utils } = await import('xlsx');
  return book.SheetNames.map(name => {
    const sheet = book.Sheets[name];
    const ref = sheet['!fullref'] ?? sheet['!ref'];
    const grid: SheetPreview = { name, firstRow: 1, columns: [], rows: [], truncated: false };
    if (!ref) return grid;
    const { s, e } = utils.decode_range(ref);
    grid.firstRow = s.r + 1;
    grid.truncated = e.r >= 200 || e.c - s.c >= 100;
    for (let c = s.c; c <= Math.min(e.c, s.c + 99); c++) grid.columns.push(utils.encode_col(c));
    for (let r = s.r; r <= Math.min(e.r, 199); r++) {
      grid.rows.push(grid.columns.map(col => {
        const cell = sheet[col + (r + 1)];
        if (!cell) return '';
        if (cell.f && (cell.v == null || cell.t === 'z')) return '=' + cell.f;
        return utils.format_cell(cell);
      }));
    }
    return grid;
  });
}

export async function readOfficeSpreadsheet(bytes: Uint8Array, extension: string): Promise<string> {
  const book = await openSpreadsheet(bytes, extension);
  const sections = [];
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name];
    const rows = [`## ${name}`];
    for (const [address, cell] of Object.entries(sheet)) {
      if (!/^[A-Z]+\d+$/u.test(address) || !cell) continue;
      if (cell.f) {
        const cached = cell.t === 'z' || cell.v === undefined ? 'unknown (no cached result)' : JSON.stringify(cell.v);
        rows.push(`${address}\t=${cell.f}\t${cached}`);
      } else if (cell.t !== 'z' && cell.v !== undefined) {
        rows.push(`${address}\t${JSON.stringify(cell.v)}`);
      }
    }
    sections.push(rows.join('\n'));
  }
  return sections.join('\n\n');
}
