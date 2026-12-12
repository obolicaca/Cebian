import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

export function selectionToMarkdown(range: Range, block: Element, textOnly = false): string {
  let contents: Node = range.cloneContents();
  let ancestor = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
  while (ancestor && ancestor !== block) {
    const wrapper = ancestor.cloneNode(false);
    wrapper.appendChild(contents);
    contents = wrapper;
    ancestor = ancestor.parentElement;
  }
  const container = document.createElement('div');
  container.appendChild(contents);
  const original = container.textContent;
  container.querySelectorAll('button, [data-copy-ignore]').forEach(node => node.remove());
  if (textOnly) {
    container.querySelectorAll('img, picture, video, audio, script, style, iframe, [hidden]').forEach(node => node.remove());
    if (container.textContent?.replace(/\s+/gu, ' ').trim() !== original?.replace(/\s+/gu, ' ').trim()) return '';
    if (/^https?:/iu.test(document.baseURI)) {
      for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href]')) link.setAttribute('href', link.href);
    }
  }
  const converter = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  converter.use(gfm);
  return converter.turndown(container);
}
