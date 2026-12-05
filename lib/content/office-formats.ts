export const OFFICE_EXTENSIONS = [
  '.docx', '.doc', '.pptx', '.ppt', '.xlsx', '.xls', '.numbers',
  '.pdf', '.odt', '.ods', '.odp', '.rtf', '.epub',
];

export const MAX_OFFICE_BYTES = 300 * 1024 * 1024;
export const OFFICE_PREVIEW_CHARS = 3_000;

export function officeExtension(name: string): string {
  return /\.[^.]+$/u.exec(name)?.[0].toLowerCase() ?? '';
}

export function isOfficeDocument(name: string): boolean {
  return OFFICE_EXTENSIONS.includes(officeExtension(name));
}
