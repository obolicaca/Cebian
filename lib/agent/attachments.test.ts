import { describe, it, expect } from 'vitest';
import { COMPOSER_FILE_EXTENSIONS, COMPOSER_IMAGE_EXTENSIONS, MAX_IMAGE_SIZE, MAX_TEXT_FILE_SIZE, planFileIntake } from '@/lib/agent/attachments';
import { MAX_FOLDER_BYTES } from '@/lib/agent/folder-attachment';

/** 造一个指定体积的 File；内容无关紧要，只看 name / type / size。 */
function makeFile(name: string, type: string, size = 10): File {
  return new File([new Uint8Array(size)], name, { type });
}

const png = (name = 'a.png', size?: number) => makeFile(name, 'image/png', size);
const md = (name = 'a.md', size?: number) => makeFile(name, 'text/markdown', size);

describe('planFileIntake', () => {
  it('accepts office documents at the upload boundary through the file picker and intake plan', () => {
    const names = ['contract.DOCX', 'budget.xls', 'slides.ppt', 'book.epub', 'numbers.numbers', 'article.pdf', 'memo.odt'];
    const files = names.map(name => makeFile(name, 'application/octet-stream'));
    const accepted = planFileIntake(files, { remaining: 10, supportsImage: false }).accepted;
    expect(accepted).toEqual(files.map(file => ({ file, kind: 'document' })));
    expect(COMPOSER_FILE_EXTENSIONS.split(',')).toEqual(expect.arrayContaining(names.map(name => name.slice(name.lastIndexOf('.')).toLowerCase())));
  });

  it('accepts Office variants, email, notebooks and legacy tables in ordinary chat', () => {
    const names = ['data.XLSM', 'data.xlsb', 'word.docm', 'slides.pptm', 'show.pps', 'show.ppsx', 'show.ppsm',
      'template.pot', 'mail.eml', 'mail.msg', 'report.ipynb', 'table.fods', 'table.et', 'table.dbf'];
    const files = names.map(name => makeFile(name, 'application/octet-stream'));
    expect(planFileIntake(files, { remaining: files.length, supportsImage: false }).accepted).toEqual(
      files.map(file => ({ file, kind: 'document' })),
    );
    expect(COMPOSER_FILE_EXTENSIONS.split(',')).toEqual(expect.arrayContaining(
      names.map(name => name.slice(name.lastIndexOf('.')).toLowerCase()),
    ));
    expect(planFileIntake(files, { remaining: files.length, supportsImage: false, office: false }).accepted).toEqual([]);
  });

  it('allows exactly 300 MiB and rejects a file one byte larger without consuming a slot', () => {
    const atLimit = makeFile('limit.pdf', 'application/pdf');
    const overLimit = makeFile('large.docx', 'application/octet-stream');
    Object.defineProperty(atLimit, 'size', { value: 314_572_800 });
    Object.defineProperty(overLimit, 'size', { value: 314_572_801 });
    const plan = planFileIntake([overLimit, atLimit], { remaining: 1, supportsImage: false });
    expect(plan.accepted).toEqual([{ file: atLimit, kind: 'document' }]);
    expect(plan.rejected).toEqual([{ file: overLimit, reason: 'too-large', maxSize: 314_572_800 }]);
  });
  it.each([
    ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'],
    ['gif', 'image/gif'], ['webp', 'image/webp'], ['svg', 'image/svg+xml'],
  ])('shows .%s in the picker and accepts the corresponding image in a draft', (extension, mimeType) => {
    expect(COMPOSER_IMAGE_EXTENSIONS.split(',')).toContain('.' + extension);
    const file = makeFile('image.' + extension, mimeType);
    expect(planFileIntake([file], { remaining: 1, supportsImage: true }).accepted).toEqual([{ file, kind: 'image' }]);
  });

  it('includes the gzip extension required by the macOS file list filter', () => {
    expect(COMPOSER_FILE_EXTENSIONS.split(',')).toEqual(expect.arrayContaining(['.gz', '.tar.gz', '.tgz']));
  });

  it('accepts gzip-compressed TAR projects, but rejects a standalone gzip file', () => {
    const names = ['delivery.tar.gz', 'SOURCE.TGZ', 'data.gz'];
    const plan = planFileIntake(names.map((name) => makeFile(name, 'application/gzip')), {
      remaining: 10,
      supportsImage: false,
    });
    expect(plan.accepted.map(({ file, kind }) => [file.name, kind])).toEqual([
      ['delivery.tar.gz', 'archive'],
      ['SOURCE.TGZ', 'archive'],
    ]);
    expect(plan.rejected.map(({ file, reason }) => [file.name, reason])).toEqual([['data.gz', 'unsupported']]);
  });

  it('按传入顺序接受图片与文本文件，并标出类别', () => {
    const files = [md('1.md'), png('2.png'), md('3.md')];
    const plan = planFileIntake(files, { remaining: 10, supportsImage: true });
    expect(plan.accepted.map((a) => [a.file.name, a.kind])).toEqual([
      ['1.md', 'text'],
      ['2.png', 'image'],
      ['3.md', 'text'],
    ]);
    expect(plan.rejected).toEqual([]);
    expect(plan.skipped).toBe(0);
  });

  it('名额只计合格文件：前面不支持的文件不挤掉后面合格的', () => {
    const bad = makeFile('x.exe', 'application/octet-stream');
    const plan = planFileIntake([bad, md('1.md'), md('2.md')], { remaining: 2, supportsImage: true });
    expect(plan.accepted.map((a) => a.file.name)).toEqual(['1.md', '2.md']);
    expect(plan.rejected).toEqual([{ file: bad, reason: 'unsupported' }]);
    expect(plan.skipped).toBe(0);
  });

  it('名额用尽后，合格文件计入 skipped；不合格的仍照常报原因', () => {
    const big = { name: 'big.md', type: 'text/markdown', size: MAX_FOLDER_BYTES + 1 };
    const plan = planFileIntake([md('1.md'), md('2.md'), big, md('3.md')], { remaining: 1, supportsImage: true });
    expect(plan.accepted.map((a) => a.file.name)).toEqual(['1.md']);
    expect(plan.skipped).toBe(2);
    expect(plan.rejected).toEqual([{ file: big, reason: 'too-large', maxSize: MAX_FOLDER_BYTES }]);
  });

  it('accepts a 300 MiB text upload as a workspace file and keeps small text inline', () => {
    const file = { name: 'big.md', type: 'text/markdown', size: 300 * 1024 * 1024 };
    const inline = md('inline.md', MAX_TEXT_FILE_SIZE);
    const options = { remaining: 2, supportsImage: false };
    expect(planFileIntake([inline, file], options).accepted.map(({ kind }) => kind)).toEqual(['text', 'workspace-file']);
    expect(planFileIntake([file], { ...options, workspaceFiles: false }).rejected).toEqual([
      { file, reason: 'too-large', maxSize: MAX_TEXT_FILE_SIZE },
    ]);
  });

  it('remaining 为 0 或负数时一个都不接受', () => {
    expect(planFileIntake([md()], { remaining: 0, supportsImage: true }).skipped).toBe(1);
    expect(planFileIntake([md()], { remaining: -2, supportsImage: true }).accepted).toEqual([]);
  });

  it('当前模型不支持图片时拒绝图片，文本照常接受', () => {
    const img = png();
    const plan = planFileIntake([img, md()], { remaining: 10, supportsImage: false });
    expect(plan.rejected).toEqual([{ file: img, reason: 'no-image-model' }]);
    expect(plan.accepted.map((a) => a.kind)).toEqual(['text']);
  });

  it('模型不支持图片时，超大图片也按 no-image-model 报（模型能力优先于体积）', () => {
    const big = png('big.png', MAX_IMAGE_SIZE + 1);
    const plan = planFileIntake([big], { remaining: 10, supportsImage: false });
    expect(plan.rejected).toEqual([{ file: big, reason: 'no-image-model' }]);
  });

  it('图片与文本各按自己的体积上限判定（恰好等于上限算合格）', () => {
    const okImg = png('ok.png', MAX_IMAGE_SIZE);
    const bigImg = png('big.png', MAX_IMAGE_SIZE + 1);
    const okText = md('ok.md', MAX_TEXT_FILE_SIZE);
    const plan = planFileIntake([okImg, bigImg, okText], { remaining: 10, supportsImage: true });
    expect(plan.accepted.map((a) => a.file.name)).toEqual(['ok.png', 'ok.md']);
    expect(plan.rejected).toEqual([{ file: bigImg, reason: 'too-large', maxSize: MAX_IMAGE_SIZE }]);
  });

  it('图片按 MIME 白名单判定：白名单外的 image/* 视为不支持', () => {
    const bmp = makeFile('a.bmp', 'image/bmp');
    const plan = planFileIntake([bmp], { remaining: 10, supportsImage: true });
    expect(plan.rejected).toEqual([{ file: bmp, reason: 'unsupported' }]);
  });

  it('文本按扩展名判定，与 MIME 无关', () => {
    const plan = planFileIntake([makeFile('notes.TXT', '')], { remaining: 10, supportsImage: true });
    expect(plan.accepted.map((a) => a.kind)).toEqual(['text']);
  });
});
