import { documentPart, elements, readXmlPart, unpackDocument } from './document-container';

export function readOfd(bytes: Uint8Array): string {
  const files = unpackDocument(bytes, name => name.toLowerCase().endsWith('.xml'));
  const manifest = readXmlPart(files, 'OFD.xml');
  const documents = elements(manifest, 'DocRoot');
  if (!documents.length) throw new Error('OFD has no document root');
  const sections: string[] = [];
  for (const root of documents) {
    const location = documentPart('OFD.xml', root.textContent?.trim() ?? '');
    const document = readXmlPart(files, location);
    for (const page of elements(document, 'Pages').flatMap(pages => elements(pages, 'Page'))) {
      const contents = readXmlPart(files, documentPart(location, page.getAttribute('BaseLoc') ?? ''));
      const lines = elements(contents, 'TextObject').map(object => elements(object, 'TextCode')
        .map(code => code.textContent ?? '').join('')).filter(line => line.trim());
      sections.push(`## Page ${sections.length + 1}\n\n${lines.join('\n') || '[No extractable text on this page]'}`);
    }
  }
  if (!sections.some(page => !page.endsWith('[No extractable text on this page]'))) throw new Error('needsOcr');
  return sections.join('\n\n');
}
