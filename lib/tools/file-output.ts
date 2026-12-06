import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { normalizePath } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { TOOL_FS_CREATE_FILE, TOOL_FS_CREATE_OFFICE } from './names';

const TEXT_EXTENSIONS = 'md|markdown|html|htm|txt';
const OFFICE_EXTENSIONS = 'docx|xlsx|pptx';
const OUTPUT_EXTENSIONS = TEXT_EXTENSIONS + '|' + OFFICE_EXTENSIONS;
const outputExtension = new RegExp(`\\.(${OUTPUT_EXTENSIONS})$`, 'i');
const officeExtension = new RegExp(`\\.(?:${OFFICE_EXTENSIONS})$`, 'i');
const textExtension = new RegExp(`\\.(?:${TEXT_EXTENSIONS})$`, 'i');
const extensionsInLabel = new RegExp(`\\.(?:${OUTPUT_EXTENSIONS})(?![\\p{L}\\p{M}\\p{N}._-])`, 'giu');

export function fileOutputHash(path: string): string {
  return '#' + path.split('/').map(segment => encodeURIComponent(segment)
    .replace(/[()]/g, character => character === '(' ? '%28' : '%29')).join('/');
}

export function readFileOutput(
  result: { toolName: string; content: readonly { type: string; text?: string }[]; isError: boolean; details?: unknown },
  sessionId: string,
): string | undefined {
  if (result.isError) return;
  const office = result.toolName === TOOL_FS_CREATE_OFFICE;
  if (!office && result.toolName !== TOOL_FS_CREATE_FILE) return;
  const detail = result.details;
  const first = result.content[0];
  const rawPath = detail && typeof detail === 'object' && 'writtenPath' in detail
    ? detail.writtenPath
    : first?.type === 'text'
      ? (office
        ? /^Created (\/[^\r\n]+)\. Link to the file with \[(?:DOCX|XLSX|PPTX)\]\(#\/[^\r\n]+\)\.$/
        : /^Created (\/[^\r\n]+) \(\d+ bytes\)$/).exec(first.text ?? '')?.[1]
      : undefined;
  if (typeof rawPath !== 'string' || !rawPath.isWellFormed()) return;
  const path = normalizePath(rawPath);
  const root = workspaceRootForSession(sessionId) + '/';
  if (path.startsWith(root) && (office ? officeExtension : textExtension).test(path)
    && isFolderRelativePath(path.slice(root.length))) return path;
}

function labelNamesFile(label: string, filename: string): boolean {
  const name = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}._-])${name}(?=$|[^\\p{L}\\p{M}\\p{N}._-])`, 'u').test(label);
}

export function findFileLinkCorrection(url: string, label: string, paths: readonly string[]):
  { requested: string; saved: string } | undefined {
  const hash = url.startsWith('#/')
    ? url
    : /^chrome-extension:\/\/[^/]+\/vfs\.html(?:\?[^#]*)?(#\/.*)$/i.exec(url)?.[1];
  if (!hash) return;

  let requested: string;
  try {
    requested = decodeURIComponent(hash.slice(1));
  } catch {
    return;
  }
  if (paths.includes(requested)) return;
  const directory = requested.slice(0, requested.lastIndexOf('/') + 1);
  const requestedName = requested.slice(directory.length);
  const extension = outputExtension.exec(requested)?.[1].toLowerCase();
  if (!extension) return;
  if (label.match(extensionsInLabel)?.length !== 1) return;
  const matches = paths.filter(path => {
    const split = path.lastIndexOf('/') + 1;
    if (path.slice(0, split) !== directory || !path.toLowerCase().endsWith('.' + extension)) return false;
    return labelNamesFile(label, path.slice(split));
  });
  if (matches.length !== 1) return;
  const saved = matches[0];
  if (requestedName.length >= saved.slice(directory.length).length && labelNamesFile(label, requestedName)) return;
  return { requested, saved };
}
