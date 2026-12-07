import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useEmbeddedBrowserPanel } from '@/hooks/useEmbeddedBrowserPanel';
import { filePicker, pickFiles, pickFolder, pickerCancelled } from '@/lib/browser/file-picker';

type Picker = { ready: boolean; picking: boolean; open: () => void };
type Folder = Omit<Awaited<ReturnType<typeof pickFolder>>, 'directories'> & { directories?: string[] };
type Props = { disabled?: boolean; label: string; children: (picker: Picker) => ReactNode; onError: (error: unknown) => void } & (
  | { kind: 'files'; accept: string; multiple?: boolean; onSelect: (files: File[]) => void }
  | { kind: 'folder'; onSelect: (folder: Folder) => void }
);

export function BrowserFilePicker(props: Props) {
  const embedded = useEmbeddedBrowserPanel(props.kind === 'files');
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingInput = useRef<((files: File[]) => void) | null>(null);
  const nativePickerDenied = useRef(false);
  const activePicker = useRef<AbortController | null>(null);
  const [picking, setPicking] = useState(false);
  const ready = props.kind === 'folder' || embedded !== null;

  useLayoutEffect(() => {
    const input = inputRef.current;
    const cancel = () => { pendingInput.current = null; };
    input?.addEventListener('cancel', cancel);
    return () => {
      input?.removeEventListener('cancel', cancel);
      cancel();
      activePicker.current?.abort();
      activePicker.current = null;
    };
  }, []);

  async function selectWithApi<T>(select: () => Promise<T>, onSelect: (value: T) => void) {
    const request = new AbortController();
    activePicker.current = request;
    setPicking(true);
    try {
      // 选择器必须在点击的同一个用户激活窗口内打开。
      const value = await select();
      if (!request.signal.aborted) onSelect(value);
    } catch (error) {
      if (request.signal.aborted || pickerCancelled(error)) return;
      if (error instanceof DOMException && error.name === 'SecurityError') nativePickerDenied.current = true;
      props.onError(error);
    } finally {
      if (activePicker.current === request) {
        activePicker.current = null;
        setPicking(false);
      }
    }
  }

  function open() {
    if (!ready || props.disabled || activePicker.current) return;
    if (props.kind === 'folder' && !nativePickerDenied.current && filePicker.showDirectoryPicker) {
      void selectWithApi(pickFolder, props.onSelect);
      return;
    }
    if (props.kind === 'files' && embedded && !nativePickerDenied.current && filePicker.showOpenFilePicker) {
      const { accept, multiple, onSelect } = props;
      void selectWithApi(() => pickFiles(accept, multiple ?? false), files => {
        if (files.length) onSelect(files);
      });
      return;
    }
    pendingInput.current = props.kind === 'files' ? props.onSelect : files => {
      const name = files[0].webkitRelativePath.split('/')[0];
      const prefix = name + '/';
      props.onSelect({
        name,
        files: files.map(file => ({
          path: file.webkitRelativePath.startsWith(prefix) ? file.webkitRelativePath.slice(prefix.length) : '',
          file,
        })),
      });
    };
    try {
      inputRef.current?.click();
    } catch (error) {
      pendingInput.current = null;
      props.onError(error);
    }
  }

  const folder = props.kind === 'folder';
  return (
    <>
      {props.children({ ready, picking, open })}
      <input
        hidden
        ref={(input) => {
          if (folder) input?.setAttribute('webkitdirectory', '');
          inputRef.current = input;
        }}
        type="file"
        aria-label={props.label}
        accept={props.kind === 'files' ? props.accept : undefined}
        multiple={props.kind === 'files' ? props.multiple : undefined}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          const onSelect = pendingInput.current;
          pendingInput.current = null;
          if (files.length) onSelect?.(files);
        }}
      />
    </>
  );
}
