import type { EditorResult, EditorState } from '@/lib/image-editor/model';

export function startEditor(root: ShadowRoot, options: {
  image: HTMLImageElement;
  inSidepanel: boolean;
  capture: boolean;
  applyLabel?: string;
  name: string;
  state?: EditorState;
  onApply: (result: EditorResult) => string | void | Promise<string | void>;
  cancel: () => void;
  signal: AbortSignal;
  copyImage: (png: Promise<Blob>) => Promise<void>;
  saveToLibrary?: (png: Blob) => Promise<void>;
  download: (png: string, filename: string) => Promise<boolean>;
}): void;
