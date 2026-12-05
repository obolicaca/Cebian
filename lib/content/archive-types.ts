const TAR_GZIP_EXTENSIONS = ['.tar.gz', '.tgz'];

// macOS 的文件列表按 .gz 匹配 gzip 类型，具体容器仍由导入方校验。
const TAR_GZIP_ACCEPT = [...TAR_GZIP_EXTENSIONS, '.gz'].join(',');

function isTarGzipFilename(name: string): boolean {
  const lowerName = name.toLowerCase();
  return TAR_GZIP_EXTENSIONS.some((extension) => lowerName.endsWith(extension));
}

function isGzipHeader(bytes: Uint8Array): boolean {
  return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function hasArchivePathConflict(paths: ReadonlyMap<string, boolean>): boolean {
  for (const path of paths.keys()) {
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      if (paths.get(path.slice(0, slash)) === false) return true;
    }
  }
  return false;
}

export { hasArchivePathConflict, isGzipHeader, isTarGzipFilename, TAR_GZIP_ACCEPT };
