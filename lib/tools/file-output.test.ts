import { describe, expect, it } from 'vitest';
import {
  findFileLinkCorrection,
  fileOutputHash,
  isShellArtifactPath,
  readFileOutput,
  readShellSpillOutput,
} from './file-output';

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

describe('run_shell output artifacts and spill logs', () => {
  it.each(['md', 'markdown', 'html', 'htm', 'txt', 'csv', 'tsv', 'json', 'xml', 'svg', 'docx', 'xlsx', 'pptx'])(
    'recognizes valid run_shell .%s user artifacts in readFileOutput and link correction',
    (extension) => {
      const saved = `${folder}reports/summary.${extension}`;
      const result = {
        toolName: 'run_shell',
        isError: false,
        content: [{ type: 'text', text: `Output file: ${saved}` }],
        details: { outputFilePath: saved },
      };
      expect(isShellArtifactPath(saved)).toBe(true);
      expect(readFileOutput(result, sessionId)).toBe(saved);
      expect(readShellSpillOutput(result, sessionId)).toBeUndefined();
      expect(
        findFileLinkCorrection(
          fileOutputHash(`${folder}reports/sum.${extension}`),
          `Open summary.${extension}`,
          [saved],
        ),
      ).toEqual({ requested: `${folder}reports/sum.${extension}`, saved });
    },
  );

  it('rejects error, cross-session, invalid-session, hidden, internal, traversal, and non-artifact run_shell paths', () => {
    const otherSession = '11111111-1111-4111-8111-111111111111';
    const cases = [
      { path: `${folder}report.md`, isError: true },
      { path: `/workspaces/${otherSession}/report.md`, isError: false },
      { path: `${folder}.shell-outputs/call-1.log`, isError: false },
      { path: `${folder}.shell-outputs/call-1.md`, isError: false },
      { path: `${folder}.context-archive/tool-1.txt`, isError: false },
      { path: `${folder}.hidden.md`, isError: false },
      { path: `${folder}.secret/report.md`, isError: false },
      { path: `${folder}sub/../../${sessionId}/report.md`, isError: false },
      { path: `${folder}__proto__/report.md`, isError: false },
      { path: `${folder}bad\0.md`, isError: false },
      { path: `${folder}\ud800.md`, isError: false },
      { path: `${folder}script.sh`, isError: false },
      { path: `${folder}output.log`, isError: false },
      { path: 'report.md', isError: false },
      { path: `workspaces/${sessionId}/report.md`, isError: false },
      { path: `workspaces/${sessionId}/sub/../../${otherSession}/../${sessionId}/report.md`, isError: false },
      { path: `~/../workspaces/${sessionId}/report.md`, isError: false },
    ];

    for (const c of cases) {
      expect(
        readFileOutput(
          { toolName: 'run_shell', isError: c.isError, content: [], details: { outputFilePath: c.path } },
          sessionId,
        ),
        JSON.stringify(c),
      ).toBeUndefined();
    }

    expect(
      readFileOutput(
        { toolName: 'run_shell', isError: false, content: [], details: { outputFilePath: `${folder}report.md` } },
        '../invalid-session',
      ),
    ).toBeUndefined();
  });

  it('reads .shell-outputs/<callId>.log exclusively via readShellSpillOutput and rejects unsafe spill paths', () => {
    const spill = `${folder}.shell-outputs/call_abc-123.log`;
    const spillResult = {
      toolName: 'run_shell',
      isError: false,
      content: [],
      details: { spillPath: spill },
    };
    expect(readShellSpillOutput(spillResult, sessionId)).toBe(spill);
    expect(readFileOutput(spillResult, sessionId)).toBeUndefined();

    const rejected = [
      { toolName: 'run_shell', isError: true, details: { spillPath: spill } },
      { toolName: 'fs_create_file', isError: false, details: { spillPath: spill } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}.shell-outputs/sub/a.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}.shell-outputs/.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}.shell-outputs/.hidden.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}.shell-outputs/call.txt` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}report.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}.shell-outputs/../report.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}.shell-outputs/__proto__.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `${folder}.shell-outputs/a\0.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `workspaces/${sessionId}/.shell-outputs/call.log` } },
      { toolName: 'run_shell', isError: false, details: { spillPath: `workspaces/${sessionId}/.shell-outputs/sub/../../.shell-outputs/call.log` } },
    ];
    for (const item of rejected) {
      expect(readShellSpillOutput(item, sessionId), JSON.stringify(item)).toBeUndefined();
    }
    expect(readShellSpillOutput(spillResult, '11111111-1111-4111-8111-111111111111')).toBeUndefined();
    expect(readShellSpillOutput(spillResult, '../bad-session')).toBeUndefined();
  });
});
