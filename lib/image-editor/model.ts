interface Point { x: number; y: number }
interface Erasure { width: number; points: Point[] }
interface Mark {
  kind: string;
  a: Point;
  b: Point;
  color: string;
  width: number;
  points?: Point[];
  erasures?: Erasure[];
  text?: string;
  font?: string;
  bold?: boolean;
  italic?: boolean;
  number?: number;
}

export interface EditorState {
  crop: { x: number; y: number; w: number; h: number };
  marks: Mark[];
}

export interface EditorResult {
  png: string;
  state: EditorState;
}

export interface EditableImage {
  source: string;
  state?: EditorState;
}

export function pngFilename(name: string) {
  const stem = name.replace(/\.[^.]+$/, '').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  return (stem || 'image') + '.png';
}
