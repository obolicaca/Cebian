import { documentPart, elements, parseDocumentXml, readXmlPart, unpackDocument } from './document-container';
import { archivedHtmlText } from './read-web-archive';

function label(text: string): string {
  return (text.includes('<') || text.includes('&') ? archivedHtmlText(text) : text).replace(/\s+/gu, ' ').trim();
}

function asText(name: string, nodes: Map<string, string>, edges: string[]): string {
  return [`## ${name}`, nodes.size ? '### Shapes\n\n' + [...nodes.values()].map(value => '- ' + value).join('\n') : '',
    edges.length ? '### Connections\n\n' + edges.map(value => '- ' + value).join('\n') : ''].filter(Boolean).join('\n\n');
}

async function inflateGraph(encoded: string): Promise<string> {
  const data = Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0));
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const decoder = new TextDecoder();
  let output = '';
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      output += decoder.decode(result.value, { stream: true });
      if (output.length > 16 * 1024 * 1024) throw new Error('Draw.io page exceeds the extraction limit');
    }
    return decodeURIComponent(output + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readDrawio(bytes: Uint8Array): Promise<string> {
  const xml = parseDocumentXml(bytes);
  const root = xml.documentElement;
  if (!root || (root.localName !== 'mxfile' && root.localName !== 'mxGraphModel')) {
    throw new Error('Not a draw.io diagram');
  }
  const pages = root.localName === 'mxGraphModel' ? [root] : elements(xml, 'diagram');
  const sections: string[] = [];
  for (const [index, page] of pages.entries()) {
    const graph = page.localName === 'mxGraphModel' ? page : elements(page, 'mxGraphModel')[0]
      ?? parseDocumentXml(await inflateGraph(page.textContent?.trim() ?? '')).documentElement;
    if (!graph || graph.localName !== 'mxGraphModel') throw new Error('Invalid draw.io page');
    const nodes = new Map<string, string>();
    const edges = [];
    for (const cell of elements(graph, 'mxCell')) {
      const wrapper = cell.parentNode && ['object', 'UserObject'].includes(cell.parentNode.nodeName)
        ? cell.parentNode as typeof cell : undefined;
      const value = label(wrapper?.getAttribute('label') || cell.getAttribute('value') || '');
      const id = cell.getAttribute('id') || wrapper?.getAttribute('id');
      if (cell.getAttribute('vertex') === '1' && id) nodes.set(id, value || `Shape ${id}`);
      if (cell.getAttribute('edge') === '1') edges.push({
        source: cell.getAttribute('source'), target: cell.getAttribute('target'), value,
      });
    }
    sections.push(asText(page.getAttribute('name') || `Page ${index + 1}`, nodes, edges.map(({ source, target, value }) =>
      `${(source && nodes.get(source)) || source || '(unconnected)'} → ${(target && nodes.get(target)) || target || '(unconnected)'}${value ? ` (${value})` : ''}`)));
  }
  return sections.join('\n\n');
}

export function readVisio(bytes: Uint8Array): string {
  const files = unpackDocument(bytes, name => /^visio\/pages\/(?:page\d+\.xml|pages\.xml|_rels\/pages\.xml\.rels)$/iu.test(name));
  const indexPath = 'visio/pages/pages.xml';
  const index = readXmlPart(files, indexPath);
  const relation = readXmlPart(files, 'visio/pages/_rels/pages.xml.rels');
  const paths = new Map(elements(relation, 'Relationship').filter(node => node.getAttribute('TargetMode') !== 'External')
    .map(node => [node.getAttribute('Id'), node.getAttribute('Target')]));
  const sections: string[] = [];
  for (const page of elements(index, 'Page')) {
    const relId = elements(page, 'Rel')[0]?.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    const link = relId && paths.get(relId);
    if (!link) continue;
    const content = readXmlPart(files, documentPart(indexPath, link));
    const nodes = new Map<string, string>();
    for (const shape of elements(content, 'Shape')) {
      const id = shape.getAttribute('ID');
      const text = elements(shape, 'Text').find(child => child.parentNode === shape)?.textContent;
      if (id && text?.trim()) nodes.set(id, label(text));
    }
    const connections = new Map<string, { begin?: string; end?: string }>();
    for (const edge of elements(content, 'Connect')) {
      const id = edge.getAttribute('FromSheet');
      const target = edge.getAttribute('ToSheet');
      const cell = edge.getAttribute('FromCell');
      if (!id || !target || (cell !== 'BeginX' && cell !== 'EndX')) continue;
      const entry = connections.get(id) ?? {};
      if (cell === 'BeginX') entry.begin = target;
      else entry.end = target;
      connections.set(id, entry);
    }
    sections.push(asText(page.getAttribute('Name') || `Page ${sections.length + 1}`, nodes,
      [...connections].map(([id, { begin, end }]) => {
        const connectorLabel = nodes.get(id);
        return `${begin ? nodes.get(begin) || `Shape ${begin}` : '(unconnected)'} → ${end ? nodes.get(end) || `Shape ${end}` : '(unconnected)'}${connectorLabel ? ` (${connectorLabel})` : ''}`;
      })));
  }
  return sections.join('\n\n');
}
