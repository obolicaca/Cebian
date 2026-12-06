import { describe, expect, it } from 'vitest';
import { findFileLinkCorrection, fileOutputHash, readFileOutput } from './file-output';

const sessionId = 'aedb831e-1285-4030-bd82-8c9581b5107f';
const folder = `/workspaces/${sessionId}/`;
const path = folder + '哔哩哔哩首页内容摘要.docx';
const wrongLink = fileOutputHash(folder + '哔哩哩首页内容摘要.docx');

describe('Office output paths', () => {
  it('uses the filename shown in the reply and the tool receipt to repair the original missing-character link', () => {
    expect(findFileLinkCorrection(wrongLink, '下载/打开《哔哩哔哩首页内容摘要.docx》', [path]))
      .toEqual({ requested: folder + '哔哩哩首页内容摘要.docx', saved: path });
  });

  it('preserves links that cannot be identified by the displayed name, directory and extension', () => {
    expect(findFileLinkCorrection(wrongLink, '下载', [path])).toBeUndefined();
    const otherDir = fileOutputHash(folder + 'archive/哔哩哩首页内容摘要.docx');
    expect(findFileLinkCorrection(otherDir, '哔哩哔哩首页内容摘要.docx', [path])).toBeUndefined();
    const other = folder + '另一个.docx';
    expect(findFileLinkCorrection(wrongLink, '哔哩哔哩首页内容摘要.docx 和另一个.docx', [path, other])).toBeUndefined();
    expect(findFileLinkCorrection('https://example.com/report.docx', path, [path])).toBeUndefined();
    expect(findFileLinkCorrection(fileOutputHash(folder + 'old-report.docx'),
      '下载 old-report.docx', [folder + 'report.docx'])).toBeUndefined();
    expect(findFileLinkCorrection(fileOutputHash(folder + 'other.docx'),
      '下载 e\u0301report.docx', [folder + 'report.docx'])).toBeUndefined();
  });

  it('recognizes current and historical receipts and rejects failed or cross-workspace results', () => {
    const receipt = {
      toolName: 'fs_create_office',
      isError: false,
      content: [{ type: 'text', text: `Created ${path}. Link to the file with [DOCX](${fileOutputHash(path)}).` }],
    };
    expect(readFileOutput(receipt, sessionId)).toBe(path);
    expect(readFileOutput({ ...receipt, details: { writtenPath: path }, content: [] }, sessionId)).toBe(path);
    expect(readFileOutput({ ...receipt, isError: true }, sessionId)).toBeUndefined();
    expect(readFileOutput(receipt, 'other')).toBeUndefined();
    expect(fileOutputHash(folder + 'Report (2).docx')).toMatch(/Report%20%282%29\.docx$/);
  });

  it.each(['md', 'html', 'txt'])('uses the saved .%s path in current and historical file results', extension => {
    const saved = folder + '测试测试报告.' + extension;
    const requested = folder + '测试试报告.' + extension;
    const result = {
      toolName: 'fs_create_file',
      isError: false,
      content: [{ type: 'text', text: `Created ${saved} (24 bytes)` }],
    };
    expect(readFileOutput(result, sessionId)).toBe(saved);
    expect(readFileOutput({ ...result, details: { writtenPath: saved }, content: [] }, sessionId)).toBe(saved);
    expect(readFileOutput({ ...result, toolName: 'fs_read_file' }, sessionId)).toBeUndefined();
    expect(readFileOutput(result, 'another-session')).toBeUndefined();
    expect(readFileOutput({ ...result, content: [
      { type: 'text', text: `Created ${folder}/测试测试报告.${extension} (24 bytes)` },
    ] }, sessionId)).toBe(saved);
    expect(readFileOutput({ ...result, details: { writtenPath: folder + '\ud800.' + extension } }, sessionId)).toBeUndefined();
    expect(findFileLinkCorrection(fileOutputHash(requested), `打开《测试测试报告.${extension}》`, [saved]))
      .toEqual({ requested, saved });
    expect(findFileLinkCorrection(fileOutputHash(requested), 'Download', [saved])).toBeUndefined();
    expect(findFileLinkCorrection(fileOutputHash(folder + 'old report.' + extension),
      'Open old report.' + extension, [folder + 'report.' + extension])).toBeUndefined();
    expect(findFileLinkCorrection(fileOutputHash(folder + 'report.' + extension),
      'Open old report.' + extension, [folder + 'old report.' + extension]))
      .toEqual({ requested: folder + 'report.' + extension, saved: folder + 'old report.' + extension });
  });
});
