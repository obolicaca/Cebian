import { Type, type Static } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { TOOL_FS_CREATE_OFFICE } from './names';
import { checkVfsPath, consumeToolApproval } from './tool-approval';
import { fileOutputHash } from './file-output';

const Text = Type.String({ maxLength: 20_000 });
const Path = Type.String({ description: 'Absolute path of the new file inside the current conversation workspace.' });
const OfficeOutput = Type.Union([
  Type.Object({
    format: Type.Literal('docx'), path: Path, title: Type.Optional(Text),
    blocks: Type.Array(Type.Union([
      Type.Object({ kind: Type.Literal('heading'), text: Text }),
      Type.Object({ kind: Type.Literal('paragraph'), text: Text }),
      Type.Object({ kind: Type.Literal('bullet'), text: Text }),
      Type.Object({ kind: Type.Literal('table'), rows: Type.Array(Type.Array(Text, { maxItems: 20 }), { minItems: 1, maxItems: 100 }) }),
    ]), { maxItems: 250 }),
  }),
  Type.Object({
    format: Type.Literal('xlsx'), path: Path,
    sheets: Type.Array(Type.Object({
      name: Type.String({ minLength: 1, maxLength: 31 }),
      rows: Type.Array(Type.Array(Type.Union([Text, Type.Number(), Type.Boolean(), Type.Null()]), { maxItems: 100 }), { maxItems: 5_000 }),
    }), { minItems: 1, maxItems: 30 }),
  }),
  Type.Object({
    format: Type.Literal('pptx'), path: Path,
    slides: Type.Array(Type.Object({
      title: Type.String({ maxLength: 100 }),
      body: Type.Array(Type.String({ maxLength: 180 }), { maxItems: 7 }),
    }), { minItems: 1, maxItems: 80 }),
  }),
]);

export async function generateOfficeFile(input: Static<typeof OfficeOutput>): Promise<Uint8Array> {
  if (input.format === 'docx') {
    const { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, WidthType } = await import('docx');
    const children = input.blocks.map(block => {
      if (block.kind === 'table') {
        if (block.rows.some(row => !row.length)) throw new Error('Every Word table row needs at least one cell.');
        return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: block.rows.map((row, index) =>
          new TableRow({ tableHeader: index === 0, children: row.map(text => new TableCell({ children: [new Paragraph(text)] })) })) });
      }
      return new Paragraph({
        text: block.text,
        ...(block.kind === 'heading' ? { heading: HeadingLevel.HEADING_1 } : {}),
        ...(block.kind === 'bullet' ? { bullet: { level: 0 } } : {}),
      });
    });
    if (input.title) children.unshift(new Paragraph({ text: input.title, heading: HeadingLevel.TITLE }));
    return new Uint8Array(await Packer.toArrayBuffer(new Document({ sections: [{ children }] })));
  }
  if (input.format === 'xlsx') {
    const { utils, write } = await import('xlsx');
    const book = utils.book_new();
    const names = new Set<string>();
    for (const sheet of input.sheets) {
      const name = sheet.name.trim();
      if (!name || /[\\/*?:\[\]]/u.test(name) || /^'|'$/u.test(name) || names.has(name.toLowerCase())) {
        throw new Error(`Invalid or duplicate sheet name: ${sheet.name}`);
      }
      names.add(name.toLowerCase());
      utils.book_append_sheet(book, utils.aoa_to_sheet(sheet.rows), name);
    }
    return new Uint8Array(write(book, { type: 'array', bookType: 'xlsx', compression: true }));
  }
  const { default: PptxGenJS } = await import('pptxgenjs');
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  for (const page of input.slides) {
    const slide = deck.addSlide();
    slide.addText(page.title, { x: 0.65, y: 0.5, w: 12, h: 1, fontSize: 28, bold: true, color: '1F2937' });
    if (page.body.length) slide.addText(page.body.map(text => ({ text, options: { bullet: true, breakLine: true } })), {
      x: 0.9, y: 1.8, w: 11.5, h: 5, valign: 'top', fontSize: 17, fit: 'shrink', color: '1F2937',
    });
  }
  return new Uint8Array(await deck.write({ outputType: 'arraybuffer', compression: true }) as ArrayBuffer);
}

export function createOfficeFileTool(sessionId: string): AgentTool<typeof OfficeOutput> {
  return {
    name: TOOL_FS_CREATE_OFFICE,
    label: 'Create Office File',
    description: 'Generate an editable DOCX, XLSX, or PPTX in the current conversation workspace. Return a clickable hash link. Existing files are preserved.',
    parameters: OfficeOutput,
    async execute(callId, input, signal) {
      const root = `${workspaceRootForSession(sessionId)}/`;
      if (!input.path.isWellFormed() || !input.path.startsWith(root) || !isFolderRelativePath(input.path.slice(root.length))
        || !input.path.toLowerCase().endsWith(`.${input.format}`)) throw new Error('Choose a matching Office filename in the current conversation workspace.');
      const approval = await consumeToolApproval(callId, input, signal);
      signal?.throwIfAborted();
      const bytes = await generateOfficeFile(input);
      let destination = input.path;
      const dot = input.path.lastIndexOf('.');
      for (let i = 2; await vfs.exists(destination); i++) {
        destination = `${input.path.slice(0, dot)} (${i})${input.path.slice(dot)}`;
      }
      await vfs.writeFile(destination, bytes, undefined, async () => {
        await approval?.check?.();
        signal?.throwIfAborted();
        if (await checkVfsPath(destination)) throw new Error('The file already exists. Retry to choose another filename.');
      });
      await vfs.flush();
      const href = fileOutputHash(destination);
      return {
        content: [{ type: 'text', text: `Created ${destination}. Link to the file with [${input.format.toUpperCase()}](${href}).` }],
        details: { writtenPath: destination },
      };
    },
  };
}
