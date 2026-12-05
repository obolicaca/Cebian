import { strFromU8 } from 'fflate';
import { isFolderRelativePath, isProjectTarGzip, MAX_PROJECT_ARCHIVE_BYTES, MAX_FOLDER_FILES } from '@/lib/agent/folder-attachment';
import { readTarEntries } from '@/lib/content/tar';

const EOCD = 0x06054b50;
const CENTRAL_FILE = 0x02014b50;
const LOCAL_FILE = 0x04034b50;

async function inflateEntry(compressed: Uint8Array, size: number): Promise<Uint8Array> {
  const stream = new Blob([compressed.slice().buffer]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const output = new Uint8Array(size);
  let written = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (written + chunk.value.byteLength > size) {
        await reader.cancel();
        throw new Error('ZIP file exceeds its declared byte length');
      }
      output.set(chunk.value, written);
      written += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (written !== size) throw new Error('ZIP file does not match its declared byte length');
  return output;
}

function assertNoPathConflicts(paths: ReadonlyMap<string, boolean>, format: string) {
  for (const path of paths.keys()) {
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      if (paths.get(path.slice(0, slash)) === false) throw new Error(`${format} file and directory paths conflict`);
    }
  }
}

async function unpackProjectZip(archive: Uint8Array): Promise<{ path: string; bytes: Uint8Array }[]> {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  let end = archive.length - 22;
  const lowerBound = Math.max(0, end - 65_535);
  for (; end >= lowerBound; end--) {
    if (u32(end) === EOCD && end + 22 + u16(end + 20) === archive.length) break;
  }
  if (end < lowerBound || u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) {
    throw new Error('Invalid or split ZIP');
  }
  const count = u16(end + 10);
  const central = u32(end + 16);
  if (!count || count > MAX_FOLDER_FILES || central + u32(end + 12) !== end) {
    throw new Error('ZIP directory or file count is invalid');
  }

  const paths = new Map<string, boolean>();
  const files: { path: string; start: number; compressed: number; size: number; method: number }[] = [];
  let total = 0;
  let offset = central;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || u32(offset) !== CENTRAL_FILE) throw new Error('Invalid ZIP file record');
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const compressed = u32(offset + 20);
    const size = u32(offset + 24);
    const nameEnd = offset + 46 + u16(offset + 28);
    const next = nameEnd + u16(offset + 30) + u16(offset + 32);
    const local = u32(offset + 42);
    const fileMode = (u32(offset + 38) >>> 16) & 0xf000;
    if (next > end || u16(offset + 34) || flags & 1 ||
      (fileMode !== 0 && fileMode !== 0x4000 && fileMode !== 0x8000)) {
      throw new Error('ZIP contains an encrypted, linked, or special entry');
    }
    const name = strFromU8(archive.subarray(offset + 46, nameEnd), !(flags & 0x800));
    const directory = name.endsWith('/');
    const path = directory ? name.slice(0, -1) : name;
    if (!isFolderRelativePath(path) || paths.has(path) || (fileMode === 0x4000 && !directory)) {
      throw new Error('ZIP contains an invalid or duplicate path');
    }
    paths.set(path, directory);
    offset = next;
    if (directory) continue;

    total += size;
    if (total > MAX_PROJECT_ARCHIVE_BYTES) throw new Error('ZIP exceeds the expanded byte limit');
    if (local + 30 > central || u32(local) !== LOCAL_FILE || u16(local + 8) !== method ||
      (method !== 0 && method !== 8) || (method === 0 && compressed !== size)) {
      throw new Error('Invalid or unsupported ZIP file encoding');
    }
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start > central || start + compressed > central) throw new Error('ZIP file data is truncated');
    files.push({ path, start, compressed, size, method });
  }
  if (offset !== end || !files.length) throw new Error('ZIP has no runnable project files');
  assertNoPathConflicts(paths, 'ZIP');
  const entries: { path: string; bytes: Uint8Array }[] = [];
  for (const { path, start, compressed, size, method } of files) {
    const stored = archive.subarray(start, start + compressed);
    entries.push({ path, bytes: method === 0 ? stored : await inflateEntry(stored, size) });
  }
  return entries;
}

async function unpackProjectTarGzip(archive: Uint8Array) {
  const paths = new Map<string, boolean>();
  let totalBytes = 0;
  let entryCount = 0;
  const entries = await readTarEntries(new Blob([archive.slice().buffer]), {
    gzip: true,
    maxBytes: MAX_PROJECT_ARCHIVE_BYTES,
    tooLarge() { throw new Error('TAR exceeds the expanded byte limit'); },
    include(name, size, directory) {
      if (++entryCount > MAX_FOLDER_FILES) throw new Error('TAR exceeds the entry limit');
      // tar -czf project.tar.gz . 会生成 ./ 根目录和带 ./ 前缀的条目。
      if (directory && (name === '.' || name === './')) return;
      const relative = name.replace(/^(?:\.\/)+/, '');
      const path = directory ? relative.replace(/\/$/, '') : relative;
      if (!isFolderRelativePath(path) || paths.has(path)) throw new Error('TAR contains an invalid or duplicate path');
      paths.set(path, directory);
      if (directory) return;

      totalBytes += size;
      if (totalBytes > MAX_PROJECT_ARCHIVE_BYTES) throw new Error('TAR exceeds the expanded byte limit');
      return path;
    },
  });
  if (!entries.length) throw new Error('TAR has no runnable project files');
  assertNoPathConflicts(paths, 'TAR');
  return entries.map(([path, bytes]) => ({ path, bytes }));
}

export async function unpackProjectArchive(archive: Uint8Array, name: string) {
  if (archive.length > MAX_PROJECT_ARCHIVE_BYTES) throw new Error('Project archive exceeds the upload limit');
  return isProjectTarGzip(name) ? unpackProjectTarGzip(archive) : unpackProjectZip(archive);
}
