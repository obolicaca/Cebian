import { unified } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { oneLine } from '@/lib/utils';
import type { PageSearchSource } from './types';

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);

function destination(url: string): string {
  return `<${url.replace(/[<>\s]/g, encodeURIComponent)}>`;
}

export function searchResultMarkdown(answer: string, sources: PageSearchSource[], sourcesHeading: string): string {
  if (!sources.length) return answer;
  let citedAnswer = answer;
  visit(parser.parse(answer), (node) => {
    if (node.type === 'link' || node.type === 'linkReference') return SKIP;
    if (node.type !== 'text') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    const rewritten = answer.slice(start, end).replace(/(?<!\\)\[(\d+)\]/g, (citation, number: string) => {
      const source = sources[Number(number) - 1];
      return source ? `[&#91;${number}&#93;](${destination(source.url)})` : citation;
    });
    citedAnswer = citedAnswer.slice(0, start) + rewritten + citedAnswer.slice(end);
  }, true);
  const links = sources.map(({ title, url }, index) => {
    const label = oneLine(title || url).replace(/[\\[\]<>*`_]/g, '\\$&');
    return `${index + 1}. [${label}](${destination(url)})`;
  });
  return `${citedAnswer}\n\n### ${sourcesHeading}\n\n${links.join('\n')}`;
}
