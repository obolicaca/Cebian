import { describe, expect, it } from 'vitest';
import { searchResultMarkdown } from './search-markdown';

describe('searchResultMarkdown', () => {
  it('links prose citations while preserving Markdown links and code', () => {
    const answer = [
      '## Result',
      '',
      '**Evidence [1]** and [3]. See [Example [1]](https://example.com) and `arr[1]`.',
      '',
      '```js',
      'const item = arr[1];',
      '```',
    ].join('\n');
    const result = searchResultMarkdown(answer, [{ title: 'Source', url: 'https://example.com/source' }], 'Sources');
    expect(result).toBe(answer.replace('Evidence [1]', 'Evidence [&#91;1&#93;](<https://example.com/source>)') +
      '\n\n### Sources\n\n1. [Source](<https://example.com/source>)');
  });
});
