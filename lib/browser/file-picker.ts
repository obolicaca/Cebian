type PickerWindow = Window & {
  showOpenFilePicker?: (options: {
    multiple: boolean;
    types?: { accept: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle[]>;
  showDirectoryPicker?: () => Promise<DirectoryHandle>;
};

interface DirectoryHandle extends FileSystemDirectoryHandle {
  values(): AsyncIterable<FileSystemFileHandle | DirectoryHandle>;
}

export const filePicker = window as PickerWindow;

export function pickerCancelled(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError';
}

export async function pickFiles(accept: string, multiple: boolean) {
  const extensions = accept.split(',').filter((type) => type.startsWith('.'));
  const types: Record<string, string[]> = {};
  if (extensions.length) types['application/octet-stream'] = extensions;
  if (accept.includes('image/*')) types['image/*'] = [];
  const handles = await filePicker.showOpenFilePicker!({
    multiple,
    ...(Object.keys(types).length > 0 ? { types: [{ accept: types }] } : {}),
  }).catch((error: unknown) => {
    if (pickerCancelled(error)) return [];
    throw error;
  });
  return Promise.all(handles.map((handle) => handle.getFile()));
}

export async function pickFolder() {
  const folder = await filePicker.showDirectoryPicker!();
  const files: { path: string; file: File }[] = [];
  const directories: string[] = [];
  async function walk(directory: DirectoryHandle, prefix: string) {
    for await (const entry of directory.values()) {
      const path = prefix + entry.name;
      if (entry.kind === 'directory') {
        directories.push(path);
        await walk(entry as DirectoryHandle, path + '/');
      } else {
        files.push({ path, file: await (entry as FileSystemFileHandle).getFile() });
      }
    }
  }
  await walk(folder, '');
  return { name: folder.name, files, directories };
}

export async function pickFolderFiles() {
  return (await pickFolder()).files;
}
