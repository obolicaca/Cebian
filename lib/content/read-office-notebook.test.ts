import { describe, expect, it } from 'vitest';
import { readOfficeNotebook } from './read-office-notebook';

describe('reading a notebook attachment', () => {
  it('preserves source and saved text but omits binary outputs', () => {
    const parsed = readOfficeNotebook(JSON.stringify({ nbformat: 4, cells: [
      { cell_type: 'markdown', source: ['# Budget\n', 'Notes'] },
      { cell_type: 'code', source: 'print(42)', outputs: [
        { output_type: 'stream', text: ['42\n'] },
        { output_type: 'display_data', data: { 'text/plain': 'Figure', 'image/png': 'BINARY_MARKER' } },
      ] },
    ] }));
    expect(parsed).toContain('# Budget\nNotes');
    expect(parsed).toContain('print(42)');
    expect(parsed).toContain('### Saved output\n\n42');
    expect(parsed).toContain('Figure');
    expect(parsed).not.toContain('BINARY_MARKER');
  });

  it('rejects ordinary JSON that is not a supported notebook', () => {
    expect(() => readOfficeNotebook('{"cells":[]}')).toThrow('Jupyter Notebook');
  });
});
