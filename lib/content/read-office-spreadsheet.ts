/** 工作表保留单元格坐标及原始数据。缺少缓存的公式由 SheetJS 用 z 类型表示。 */
export async function readOfficeSpreadsheet(bytes: Uint8Array, extension: string): Promise<string> {
  const ole = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((byte, i) => bytes[i] === byte);
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
  if (extension === '.xls' ? !ole : !zip && !(extension === '.xlsx' && ole)) throw new Error('Invalid spreadsheet container');
  const { read } = await import('xlsx');
  const book = read(bytes, { type: 'array', cellFormula: true, sheetStubs: true, cellHTML: false });
  if ((extension === '.numbers' && book.bookType !== 'numbers')
    || (extension === '.xlsx' && book.bookType !== 'xlsx')) throw new Error('Wrong spreadsheet format');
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
