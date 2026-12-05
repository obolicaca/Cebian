function lines(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value) && value.every(part => typeof part === 'string') ? value.join('') : '';
}

export function readOfficeNotebook(input: string): string {
  const notebook: { nbformat?: unknown; cells?: unknown } = JSON.parse(input);
  if (notebook?.nbformat !== 4 || !Array.isArray(notebook.cells)) throw new Error('Expected a Jupyter Notebook version 4 file');
  return notebook.cells.flatMap((cell, index) => {
    if (!cell || typeof cell !== 'object') return [];
    const { source, cell_type: kind, outputs } = cell;
    if (kind !== 'markdown' && kind !== 'code' && kind !== 'raw') return [];
    const savedOutputs = kind === 'code' && Array.isArray(outputs) ? outputs.flatMap(output => {
      if (!output || typeof output !== 'object') return [];
      if (output.output_type === 'stream') return [lines(output.text)];
      if (output.output_type === 'display_data' || output.output_type === 'execute_result') return [lines(output.data?.['text/plain'])];
      if (output.output_type === 'error') {
        return [`${typeof output.ename === 'string' ? output.ename : 'Error'}: ${typeof output.evalue === 'string' ? output.evalue : ''}`];
      }
      return [];
    }).filter(Boolean) : [];
    const text = lines(source);
    if (!text.trim() && !savedOutputs.length) return [];
    return [`## Cell ${index + 1} (${kind})\n\n${text}`,
      ...(savedOutputs.length ? [`### Saved output\n\n${savedOutputs.join('\n\n')}`] : [])];
  }).join('\n\n');
}
