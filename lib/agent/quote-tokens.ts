import { escapeXml } from '@/lib/utils';

export function historyReferenceTitle(title: string): string {
  return `“${escapeXml(title)}”`;
}

/** 带来源（VFS 文件等）时生成 snippet 胶囊：标题 + 来源随引用传给模型；否则保持裸引用胶囊。 */
export function quoteToken(text: string, source?: QuoteSource): string {
  if (source) return snippetQuoteToken(source.title, text, source);
  const encoded = JSON.stringify(text).replaceAll('<', '\\u003c').replaceAll('/', '\\u002f')
    .replaceAll('⟦', '\\u27e6').replaceAll('⟧', '\\u27e7');
  return `⟦cebian-quote:${encoded}⟧`;
}

export const MAX_HISTORY_REFERENCE_LENGTH = 12_000;

export function historyQuoteToken(title: string, transcript: string, sessionId?: string): string {
  return `⟦cebian-history:${encodeURIComponent(JSON.stringify([title, transcript, sessionId]))}⟧`;
}

/** Saved selections are already bounded by the favorite, not the rolling chat excerpt budget. */
export function snippetQuoteToken(title: string, text: string, source?: QuoteSource): string {
  return `⟦cebian-snippet:${encodeURIComponent(JSON.stringify(source ? [title, text, source] : [title, text]))}⟧`;
}

export type QuoteSource = { title: string; url?: string };

interface QuoteToken {
  from: number;
  to: number;
  quote: string;
  title?: string;
  sessionId?: string;
  source?: QuoteSource;
}

export function findQuoteTokens(text: string): QuoteToken[] {
  return Array.from(text.matchAll(/⟦cebian-(?:quote:("(?:[^"\\]|\\.)*")|(history|snippet):([^⟧\s]+))⟧/gu)).flatMap<QuoteToken>((match) => {
    const range = { from: match.index, to: match.index + match[0].length };
    try {
      if (match[2]) {
        const value: unknown = JSON.parse(decodeURIComponent(match[3]));
        if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string'
          && (match[2] === 'snippet' || (value[0].length <= 512 && value[1].length <= MAX_HISTORY_REFERENCE_LENGTH))) {
          const source = match[2] === 'snippet' && typeof value[2]?.title === 'string'
            ? { title: value[2].title, url: typeof value[2].url === 'string' ? value[2].url : undefined }
            : undefined;
          return [{ ...range, title: value[0], quote: value[1], sessionId: typeof value[2] === 'string' ? value[2] : undefined,
            ...(source && { source }) }];
        }
        return [];
      }
      const quote: unknown = JSON.parse(match[1]);
      return typeof quote === 'string' ? [{ ...range, quote, title: undefined }] : [];
    } catch {
      return [];
    }
  });
}

export function displayQuotedText(text: string): string {
  return findQuoteTokens(text).reverse().reduce((value, item) =>
    value.slice(0, item.from) + '“' + (item.title ?? item.quote) + '”' + value.slice(item.to), text);
}
