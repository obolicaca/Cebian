import { Readability } from '@mozilla/readability';
export function snapshot() {
  const doc = document.cloneNode(true) as Document;
  doc
    .querySelectorAll(
      'cebian-page-actions,script,style,noscript,form,textarea,[contenteditable=true],[hidden],[data-cebian-translation]',
    )
    .forEach((el) => el.remove());
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#')) continue;
    try {
      const url = new URL(href, document.baseURI);
      if (/^https?:$/.test(url.protocol)) a.append(' (' + url.href + ')');
    } catch {}
  }
  const fallback = doc.body.textContent;
  let body = '';
  try {
    body = new Readability(doc).parse()?.textContent?.trim() ?? '';
  } catch {}
  body = body || fallback?.trim() || '';
  return {
    text: document.title + '\n' + location.href + '\n' + body.slice(0, 60000),
    long: body.length > 60000,
    empty: !body,
  };
}
