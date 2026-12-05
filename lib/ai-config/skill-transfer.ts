/**
 * Skill package transfer — export a Skill directory to ZIP and import
 * ZIP, TAR, gzip-compressed TAR, RAR, 7z, or local folder files into the VFS.
 *
 * Format
 * ======
 *
 * The zip is a literal mirror of the Skill directory contents — no
 * manifest JSON, no wrapper folders. This means a user can unzip a
 * package, inspect/edit `SKILL.md`, re-zip it with any tool, and it still
 * imports correctly.
 *
 * Single-skill package (`<name>.cebian-skill.zip`):
 *
 *     SKILL.md            ← required, at zip root
 *     scripts/...
 *     references/...
 *
 * Full backup package (`cebian-skills-backup-YYYY-MM-DD.zip`):
 *
 *     <skill-a>/SKILL.md
 *     <skill-a>/scripts/...
 *     <skill-b>/SKILL.md
 *
 * Type detection: if `SKILL.md` is at the archive root → single-skill package;
 * otherwise the archive is treated as a backup (one subdirectory per skill,
 * each containing its own `SKILL.md`).
 *
 * Safety
 * ======
 *
 * `inspectSkillPackage` validates size, paths and declared permissions
 * before we touch the VFS.
 *
 * Conflict resolution
 * ===================
 *
 * Two strategies. `rename` appends `-1`, `-2`, ... until free (matches
 * `createSkillTemplate`'s scheme). `overwrite` deletes the existing directory
 * AND clears any "always allow" permission grant for that name — replacing a
 * skill with new code MUST require fresh user consent before the new scripts
 * can run with elevated permissions.
 */

import { Unzip, UnzipInflate, zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { vfs, normalizePath, isJunkPath, isSafeRelPath } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR, SKILL_ENTRY_FILE } from '@/lib/persistence/vfs-paths';
import { parseFrontmatter } from '@/lib/content/frontmatter';
import { isPermissionAllowed } from '@/lib/tools/permissions';
import { clearSkillGrant } from './skill-grants';
import { isTarHeader, readTarEntries } from '@/lib/content/tar';
import { readPackedSkillEntries } from './skill-packed-archive';

// ─── Limits ───

/** Maximum archive upload size and total size of imported files, in bytes. */
const MAX_IMPORT_BYTES = 300 * 1024 * 1024;
/** Bound the amount an inflater can emit before we check its output. */
const ZIP_CHUNK_BYTES = 32 * 1024;
/** Maximum number of files inside a package. */
const MAX_FILES = 200;
/** Skill directory name pattern — same rules as builtin-skill-creator:
 *  1–64 chars, lowercase a–z / digits / hyphens, no leading or trailing
 *  hyphen, no `--`. */
const SKILL_NAME_RE = /^(?!-)(?!.*--)[a-z0-9-]{1,64}(?<!-)$/;
/** Reserved prefix for built-in skills shipped by Cebian. */
const RESERVED_PREFIX = 'builtin-';

// ─── Public types ───

export interface SkillImportPreviewItem {
  /** Directory name as found inside the package. */
  sourceDirName: string;
  /** Final directory name after applying the conflict strategy. */
  targetDirName: string;
  /** True when the source name already exists in the VFS. */
  conflicts: boolean;
  /** Frontmatter `name` (may differ from directory name). */
  name: string;
  description: string;
  permissions: string[];
  hasScripts: boolean;
  fileCount: number;
  totalBytes: number;
}

export interface SkillImportPreview {
  packageType: 'cebian.skill' | 'cebian.skills.backup';
  items: SkillImportPreviewItem[];
  /** Non-fatal observations the UI should surface. */
  warnings: string[];
}

export type ConflictStrategy = 'rename' | 'overwrite';

export interface SkillImportOptions {
  conflictStrategy: ConflictStrategy;
}

/** A supported archive or the files selected from a local folder. */
export type SkillImportSource = Blob | readonly { path: string; file: File }[];

/** Shared by the native and HTML file pickers. */
export const SKILL_ARCHIVE_ACCEPT = '.zip,.tar,.tar.gz,.tgz,.rar,.7z';

export interface SkillImportResult {
  installed: Array<{ targetDirName: string; overwritten: boolean }>;
}

/** Localized error code emitted by inspect/import. UI maps these to i18n. */
export class SkillPackageError extends Error {
  constructor(
    /** i18n key suffix under `errors.skillPackage.*`. */
    readonly code:
      | 'invalid'
      | 'tooLarge'
      | 'tooManyFiles'
      | 'unsupportedArchive'
      | 'missingEntry'
      | 'unsafePath'
      | 'unsupportedPermission'
      | 'invalidName'
      | 'reservedName'
      | 'parseFrontmatter',
    /** Optional positional placeholder ($1) for the i18n string. */
    readonly arg?: string,
  ) {
    super(`SkillPackageError(${code})${arg ? `: ${arg}` : ''}`);
    this.name = 'SkillPackageError';
  }
}

// ─── Path safety ───

/**
 * 校验包内的相对 POSIX 路径，对任何可能逃出容器的路径抛出 `unsafePath`
 * 的 SkillPackageError。真正的路径判定在 `lib/vfs.ts`（`isSafeRelPath`），
 * 这个包装只负责把「被拒绝」映射成 skill 包的 i18n 错误码。
 */
function assertSafeRelPath(p: string): void {
  if (!isSafeRelPath(p)) {
    throw new SkillPackageError('unsafePath', p || '<empty>');
  }
}

/** Throws if the directory name is not a portable Skill name. */
function assertSkillName(name: string): void {
  if (name.startsWith(RESERVED_PREFIX)) {
    throw new SkillPackageError('reservedName', name);
  }
  if (!SKILL_NAME_RE.test(name)) {
    throw new SkillPackageError('invalidName', name);
  }
}

/** Validate every declared permission against the runtime whitelist. */
function assertPermissionsAllowed(permissions: string[]): void {
  for (const p of permissions) {
    if (!isPermissionAllowed(p)) {
      throw new SkillPackageError('unsupportedPermission', p);
    }
  }
}

// ─── Frontmatter helpers ───

interface SkillFrontmatter {
  name: string;
  description: string;
  permissions: string[];
}

function readSkillFrontmatter(skillMd: string): SkillFrontmatter {
  let parsed;
  try {
    parsed = parseFrontmatter(skillMd);
  } catch {
    throw new SkillPackageError('parseFrontmatter');
  }
  const data = parsed.data;
  const name = typeof data.name === 'string' ? data.name : '';
  const description = typeof data.description === 'string' ? data.description : '';
  let permissions: string[] = [];
  if (data.metadata && typeof data.metadata === 'object') {
    const meta = data.metadata as Record<string, unknown>;
    if (Array.isArray(meta.permissions)) {
      permissions = meta.permissions.filter((p): p is string => typeof p === 'string');
    }
  }
  return { name, description, permissions };
}

// ─── Export ───

/**
 * Read all files of a Skill directory and pack them flat into a zip.
 * The zip mirrors the directory contents exactly: `SKILL.md` at the root,
 * and any subdirectories like `scripts/` / `references/` preserved as-is.
 *
 * `skillAbsDir` must be an absolute VFS path under `~/.cebian/skills/`.
 */
export async function exportSkillPackage(skillAbsDir: string): Promise<Blob> {
  const files = await vfs.walkFiles(skillAbsDir);
  if (!files.some((f) => f.relPath === SKILL_ENTRY_FILE)) {
    throw new SkillPackageError('missingEntry');
  }
  const zipMap: Record<string, Uint8Array> = {};
  for (const { relPath, absPath } of files) {
    const raw = await vfs.readFile(absPath);
    zipMap[relPath] = raw instanceof Uint8Array ? raw : strToU8(raw as string);
  }
  return new Blob([zipSync(zipMap) as BlobPart], { type: 'application/zip' });
}

/**
 * Export every Skill currently present under `~/.cebian/skills/` into a
 * single backup zip. Each skill becomes a top-level subdirectory inside
 * the zip — there is no extra wrapper folder. Skills with no SKILL.md
 * are silently skipped (they can't be re-imported without one anyway).
 *
 * Throws `missingEntry` when no exportable skills exist, so the UI can
 * surface a clear "nothing to back up" message instead of silently
 * downloading an empty (and unimportable) zip.
 */
export async function exportAllSkillsPackage(selected?: readonly string[]): Promise<{ blob: Blob; count: number }> {
  const skillsRoot = normalizePath(CEBIAN_SKILLS_DIR);
  let dirNames: string[];
  try {
    dirNames = selected ? [...new Set(selected)] : await vfs.readdir(skillsRoot);
  } catch {
    dirNames = [];
  }

  const zipMap: Record<string, Uint8Array> = {};
  let count = 0;
  for (const dirName of dirNames) {
    if (selected && (dirName === '.' || dirName === '..' || !dirName || /[/\\]/.test(dirName))) {
      throw new SkillPackageError('unsafePath', dirName);
    }
    const dirAbs = `${skillsRoot}/${dirName}`;
    let stat;
    try { stat = await vfs.stat(dirAbs); } catch {
      if (selected) throw new SkillPackageError('missingEntry');
      continue;
    }
    if (!stat.isDirectory()) {
      if (selected) throw new SkillPackageError('missingEntry');
      continue;
    }

    const files = await vfs.walkFiles(dirAbs);
    if (!files.some((f) => f.relPath === SKILL_ENTRY_FILE)) {
      if (selected) throw new SkillPackageError('missingEntry');
      continue;
    }

    for (const { relPath, absPath } of files) {
      const raw = await vfs.readFile(absPath);
      zipMap[`${dirName}/${relPath}`] = raw instanceof Uint8Array ? raw : strToU8(raw as string);
    }
    count++;
  }

  if (count === 0) throw new SkillPackageError('missingEntry');
  return { blob: new Blob([zipSync(zipMap) as BlobPart], { type: 'application/zip' }), count };
}

// ─── Import: shared parsing ───

type ImportFile = Uint8Array | File;

function fileSize(file: ImportFile): number {
  return file instanceof Uint8Array ? file.byteLength : file.size;
}

async function readImportFile(file: ImportFile): Promise<Uint8Array> {
  return file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
}

interface ParsedPackage {
  packageType: 'cebian.skill' | 'cebian.skills.backup';
  /** Map of `<dirName>` → list of files keyed by their path RELATIVE to the
   *  skill root. For single-skill packages there is exactly one entry whose
   *  key is the empty string (the caller picks a name from frontmatter). */
  perSkill: Map<string, Map<string, ImportFile>>;
  warnings: string[];
}

function trackEntrySizes(sizes: Map<string, number>) {
  let totalBytes = 0;
  return (path: string, size: number) => {
    assertSafeRelPath(path);
    if (sizes.has(path)) throw new SkillPackageError('invalid');
    if (sizes.size >= MAX_FILES) throw new SkillPackageError('tooManyFiles');
    totalBytes += size;
    if (totalBytes > MAX_IMPORT_BYTES) throw new SkillPackageError('tooLarge');
    sizes.set(path, size);
  };
}

async function readZipEntries(blob: Blob): Promise<[string, Uint8Array][]> {
  const archive = new Uint8Array(await blob.arrayBuffer());
  if (archive.byteLength < 22) throw new SkillPackageError('invalid');
  const sizes = new Map<string, number>();
  const trackSize = trackEntrySizes(sizes);
  const files = new Map<string, Uint8Array>();
  try {
    // Read the central directory without inflating. It contains sizes even
    // for ZIPs whose local headers defer that information to data descriptors.
    unzipSync(archive, {
      filter({ name, size, originalSize, compression }) {
        if (name.endsWith('/') || isJunkPath(name)) return false;
        if (compression === 0 && size !== originalSize) throw new SkillPackageError('invalid');
        trackSize(name, originalSize);
        return false;
      },
    });

    const unzip = new Unzip((entry) => {
      const size = sizes.get(entry.name);
      if (size === undefined) {
        if (entry.name.endsWith('/') || isJunkPath(entry.name)) return;
        throw new SkillPackageError('invalid');
      }
      if (files.has(entry.name)) throw new SkillPackageError('invalid');

      const bytes = new Uint8Array(size);
      let written = 0;
      entry.ondata = (error, chunk, final) => {
        if (error) throw error;
        if (written + chunk.byteLength > size) throw new SkillPackageError('invalid');
        bytes.set(chunk, written);
        written += chunk.byteLength;
        if (final) {
          if (written !== size) throw new SkillPackageError('invalid');
          files.set(entry.name, bytes);
        }
      };
      entry.start();
    });
    unzip.register(UnzipInflate);
    for (let offset = 0; offset < archive.byteLength; offset += ZIP_CHUNK_BYTES) {
      const end = Math.min(offset + ZIP_CHUNK_BYTES, archive.byteLength);
      unzip.push(archive.subarray(offset, end), end === archive.byteLength);
    }
  } catch (error) {
    if (error instanceof SkillPackageError) throw error;
    throw new SkillPackageError('invalid');
  }
  if (files.size !== sizes.size) throw new SkillPackageError('invalid');
  return [...files];
}

async function readArchiveEntries(blob: Blob): Promise<[string, Uint8Array][]> {
  if (blob.size > MAX_IMPORT_BYTES) throw new SkillPackageError('tooLarge');
  const header = new Uint8Array(await blob.slice(0, 512).arrayBuffer());
  const matches = (signature: number[]) => signature.every((byte, offset) => header[offset] === byte);
  const packed = matches([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])
    || matches([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])
    || matches([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
  const gzip = header[0] === 0x1f && header[1] === 0x8b;
  if (!packed && !gzip && !isTarHeader(header)) return readZipEntries(blob);

  const trackSize = trackEntrySizes(new Map());
  function importPath(path: string, directory: boolean): string | undefined {
    const relative = path.replace(/^(?:\.\/)+/, '');
    if (directory) {
      if (relative === '.' || (relative === '' && path.startsWith('./'))) return;
      assertSafeRelPath(relative.replace(/\/$/, ''));
      return;
    }
    assertSafeRelPath(relative);
    if (!isJunkPath(relative)) return relative;
  }

  try {
    if (packed) {
      let total = 0;
      return await readPackedSkillEntries(blob, (path, size, directory) => {
        total += size;
        if (total > MAX_IMPORT_BYTES) throw new SkillPackageError('tooLarge');
        const relative = importPath(path, directory);
        if (relative !== undefined) trackSize(relative, size);
        return relative;
      }, (unsupported) => new SkillPackageError(unsupported ? 'unsupportedArchive' : 'invalid'));
    }
    return await readTarEntries(blob, {
      gzip,
      maxBytes: MAX_IMPORT_BYTES,
      tooLarge() { throw new SkillPackageError('tooLarge'); },
      include(path, size, directory, prefix) {
        const relative = importPath(path, directory);
        if (relative === undefined) return;
        const name = relative.slice(relative.lastIndexOf('/') + 1);
        const appleDouble = name.startsWith('._')
          && prefix[0] === 0 && prefix[1] === 5 && prefix[2] === 22 && prefix[3] === 7;
        if (appleDouble) return;
        trackSize(relative, size);
        return relative;
      },
    });
  } catch (error) {
    if (error instanceof SkillPackageError) throw error;
    throw new SkillPackageError('invalid');
  }
}

function readFolderEntries(files: readonly { path: string; file: File }[]): [string, File][] {
  const entries: [string, File][] = [];
  const trackSize = trackEntrySizes(new Map());
  for (const { path, file } of files) {
    if (isJunkPath(path)) continue;
    trackSize(path, file.size);
    entries.push([path, file]);
  }
  return entries;
}

/** A root SKILL.md marks a single skill. Otherwise, each top-level
 * directory must contain its own SKILL.md and is treated as a backup item. */
async function parsePackage(source: SkillImportSource): Promise<ParsedPackage> {
  const allFiles = source instanceof Blob ? await readArchiveEntries(source) : readFolderEntries(source);
  if (allFiles.length === 0) throw new SkillPackageError('invalid');

  const isSingle = allFiles.some(([path]) => path === SKILL_ENTRY_FILE);
  const perSkill = new Map<string, Map<string, ImportFile>>();

  if (isSingle) {
    // Single-skill package: pack every entry as-is under the implicit root
    // skill. Subdirectories like `scripts/` and `references/` are preserved
    // verbatim because the zip is meant to mirror the on-disk layout.
    perSkill.set('', new Map<string, ImportFile>(allFiles));
    return { packageType: 'cebian.skill', perSkill, warnings: [] };
  }

  // Backup package: every file must live under `<dirName>/<rest>` where
  // `<dirName>` has no leading dot and is itself a valid relative segment.
  // Reject any stray top-level file (it would have nowhere to belong).
  for (const [path, file] of allFiles) {
    const slash = path.indexOf('/');
    if (slash <= 0) throw new SkillPackageError('invalid');
    const dirName = path.slice(0, slash);
    const rel = path.slice(slash + 1);
    if (!rel) throw new SkillPackageError('unsafePath', path);
    let bucket = perSkill.get(dirName);
    if (!bucket) {
      bucket = new Map<string, Uint8Array>();
      perSkill.set(dirName, bucket);
    }
    bucket.set(rel, file);
  }
  // Invariant: empty zips are rejected above and any non-empty path in the
  // backup branch adds a bucket, so `perSkill.size > 0` here by construction.
  return { packageType: 'cebian.skills.backup', perSkill, warnings: [] };
}

/**
 * Parse + validate a package and report what would be imported, given the
 * current state of the VFS. Does NOT touch the VFS itself.
 *
 * Supports both single-skill packages and full backups — the UI uses
 * `packageType` and the items list to decide what to render.
 */
export async function inspectSkillPackage(source: SkillImportSource): Promise<SkillImportPreview> {
  const parsed = await parsePackage(source);
  const skillsRoot = normalizePath(CEBIAN_SKILLS_DIR);
  const items: SkillImportPreviewItem[] = [];

  for (const [zipDirName, fileMap] of parsed.perSkill) {
    const skillMd = fileMap.get(SKILL_ENTRY_FILE);
    if (!skillMd) throw new SkillPackageError('missingEntry');

    const fm = readSkillFrontmatter(strFromU8(await readImportFile(skillMd)));
    assertPermissionsAllowed(fm.permissions);

    // For single-skill packages the zip does not carry a directory name,
    // so we fall back to the frontmatter `name` (and finally a generic
    // placeholder). For backups, the zip directory is the source of truth.
    const sourceDirName = zipDirName || fm.name || 'imported-skill';
    assertSkillName(sourceDirName);

    const conflicts = await vfs.exists(`${skillsRoot}/${sourceDirName}`);
    const targetDirName = conflicts
      ? await uniqueSkillName(skillsRoot, sourceDirName)
      : sourceDirName;

    const fileEntries = Array.from(fileMap.entries());
    items.push({
      sourceDirName,
      targetDirName,
      conflicts,
      name: fm.name || sourceDirName,
      description: fm.description,
      permissions: fm.permissions,
      hasScripts: fileEntries.some(([rel]) => rel.startsWith('scripts/') || rel.endsWith('.py') || rel.endsWith('.js')),
      fileCount: fileEntries.length,
      totalBytes: fileEntries.reduce((sum, [, file]) => sum + fileSize(file), 0),
    });
  }

  return { packageType: parsed.packageType, items, warnings: parsed.warnings };
}

/**
 * Apply an import. Re-parses + re-validates the source (so the same package
 * the user reviewed in the preview is the same one written to disk — we
 * never trust a stale `SkillImportPreview` object), then writes files.
 *
 * On `overwrite`, the existing directory is removed AND the stored "always
 * allow" permission grant for that name is cleared, forcing the user to
 * re-confirm before any new script can run with elevated permissions.
 */
export async function importSkillPackage(
  source: SkillImportSource,
  options: SkillImportOptions,
): Promise<SkillImportResult> {
  const parsed = await parsePackage(source);
  const skillsRoot = normalizePath(CEBIAN_SKILLS_DIR);
  const installed: SkillImportResult['installed'] = [];

  // Pre-pass: validate every skill in the package BEFORE writing any of
  // them. Without this, a backup `[A, B]` where B has an unsupported
  // permission would still write A to disk (and on `overwrite` would have
  // already cleared A's permission grant). Atomic-ish behavior matters
  // most for backups; for a single-skill package this is just a cheap
  // re-check of what `inspectSkillPackage` already did.
  const validated: Array<{
    files: [string, Uint8Array][];
    sourceDirName: string;
  }> = [];
  for (const [zipDirName, fileMap] of parsed.perSkill) {
    const skillMd = fileMap.get(SKILL_ENTRY_FILE);
    if (!skillMd) throw new SkillPackageError('missingEntry');
    const skillMdBytes = await readImportFile(skillMd);
    const fm = readSkillFrontmatter(strFromU8(skillMdBytes));
    assertPermissionsAllowed(fm.permissions);
    const sourceDirName = zipDirName || fm.name || 'imported-skill';
    assertSkillName(sourceDirName);
    // Read every selected file before modifying any installed skill. A local
    // file can become unreadable between preview and confirmation.
    const files: [string, Uint8Array][] = [];
    for (const [path, file] of fileMap) {
      files.push([path, path === SKILL_ENTRY_FILE ? skillMdBytes : await readImportFile(file)]);
    }
    validated.push({ files, sourceDirName });
  }

  for (const { files, sourceDirName } of validated) {
    let targetDirName = sourceDirName;
    let overwritten = false;
    const sourceExists = await vfs.exists(`${skillsRoot}/${sourceDirName}`);
    if (sourceExists) {
      if (options.conflictStrategy === 'overwrite') {
        await vfs.rm(`${skillsRoot}/${sourceDirName}`, { recursive: true, force: true });
        await clearSkillGrant(sourceDirName);
        overwritten = true;
      } else {
        targetDirName = await uniqueSkillName(skillsRoot, sourceDirName);
      }
    }

    const targetAbs = `${skillsRoot}/${targetDirName}`;
    await vfs.mkdir(targetAbs, { recursive: true });
    for (const [rel, bytes] of files) {
      await vfs.writeFile(`${targetAbs}/${rel}`, bytes);
    }
    installed.push({ targetDirName, overwritten });
  }

  // 导入成功后设置页可以立即关闭，必须先持久化目录索引。
  await vfs.flush();
  return { installed };
}

// ─── Naming ───

/**
 * Find a free `<base>` / `<base>-1` / ... name under `dir`. Mirrors the
 * scheme used by `createSkillTemplate` so import collisions and "new
 * skill" collisions look the same to the user.
 *
 * `base` is truncated (and any resulting trailing hyphen trimmed) to leave
 * room for a `-NNN` suffix without overflowing the 64-char skill-name cap.
 */
export async function uniqueSkillName(dir: string, base: string): Promise<string> {
  if (!(await vfs.exists(`${dir}/${base}`))) return base;
  // Reserve up to 4 chars for `-N` ... `-999`; trim trailing hyphen so the
  // result still satisfies SKILL_NAME_RE.
  const MAX_BASE_LEN = 60;
  let safeBase = base.length > MAX_BASE_LEN ? base.slice(0, MAX_BASE_LEN) : base;
  while (safeBase.endsWith('-')) safeBase = safeBase.slice(0, -1);
  if (!safeBase) safeBase = 'imported-skill';
  for (let n = 1; n < 1000; n++) {
    const candidate = `${safeBase}-${n}`;
    if (!(await vfs.exists(`${dir}/${candidate}`))) return candidate;
  }
  // 1000 collisions on the same base name is a runaway script, not a real
  // user. Fall back to a UUID-suffixed name rather than spinning forever.
  return `${safeBase}-${crypto.randomUUID().slice(0, 8)}`;
}
