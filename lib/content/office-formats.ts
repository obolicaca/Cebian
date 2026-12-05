export const SPREADSHEET_EXTENSIONS = ['.xlsx', '.xls', '.xlsm', '.xlsb', '.numbers', '.fods', '.et', '.dbf'];

export const OFFICE_EXTENSIONS = [
  '.docx', '.doc', '.docm', '.pptx', '.ppt', '.pptm', '.pps', '.ppsx', '.ppsm', '.pot',
  ...SPREADSHEET_EXTENSIONS, '.eml', '.msg', '.ipynb',
  '.pdf', '.odt', '.ods', '.odp', '.rtf', '.epub',
  '.pages', '.key', '.ofd', '.mhtml', '.mht', '.webarchive', '.drawio', '.vsdx',
];

export const MAX_OFFICE_BYTES = 300 * 1024 * 1024;
export const OFFICE_PREVIEW_CHARS = 3_000;

export function officeExtension(name: string): string {
  return /\.[^.]+$/u.exec(name)?.[0].toLowerCase() ?? '';
}

export function isOfficeDocument(name: string): boolean {
  return OFFICE_EXTENSIONS.includes(officeExtension(name));
}
