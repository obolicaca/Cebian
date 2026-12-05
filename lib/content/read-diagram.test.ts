import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { readDrawio, readVisio } from './read-diagram';

const encode = (text: string) => new TextEncoder().encode(text);

describe('diagram attachment extraction', () => {
  it('reads node and edge labels from plain and compressed draw.io pages', async () => {
    const graph = '<mxGraphModel><root>'
      + '<object id="1" label="Start"><mxCell vertex="1"/></object>'
      + '<mxCell id="2" vertex="1" value="Finish"/>'
      + '<mxCell edge="1" source="1" target="2" value="Approved"/>'
      + '</root></mxGraphModel>';
    const compressed = deflateRawSync(encodeURIComponent(graph)).toString('base64');
    const text = await readDrawio(encode(
      `<mxfile><diagram name="Plain">${graph}</diagram><diagram name="Compressed">${compressed}</diagram></mxfile>`,
    ));
    expect(text).toContain('## Plain');
    expect(text).toContain('## Compressed');
    expect(text.match(/Start → Finish \(Approved\)/gu)).toHaveLength(2);
  });

  it('follows the Visio page relationship and joins connector endpoints', () => {
    const files = zipSync({
      'visio/pages/pages.xml': encode('<Pages><Page Name="Workflow"><Rel xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="page"/></Page></Pages>'),
      'visio/pages/_rels/pages.xml.rels': encode('<Relationships><Relationship Id="page" Target="page2.xml"/></Relationships>'),
      'visio/pages/page2.xml': encode('<PageContents><Shapes><Shape ID="1"><Text>Draft</Text></Shape><Shape ID="2"><Text>Review</Text></Shape></Shapes>'
        + '<Connects><Connect FromSheet="3" FromCell="BeginX" ToSheet="1"/><Connect FromSheet="3" FromCell="EndX" ToSheet="2"/></Connects></PageContents>'),
    });
    expect(readVisio(files)).toContain('Draft → Review');
  });
});
