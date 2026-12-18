import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OFFICE_BYTES } from '@/lib/content/office-formats';
import { vfs } from '@/lib/persistence/vfs';
import {
  CEBIAN_HOME,
  contextArchiveDirForSession,
  shellOutputsDirForSession,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import {
  CEBIAN_CUSTOM_SHELL_COMMANDS,
  createCebianCustomCommands,
} from '@/lib/shell/custom-commands';
import { createShellEngine } from '@/lib/shell/engine';
import type { ShellDocumentExtractor } from '@/lib/shell/types';
import { ShellVfsAdapter } from '@/lib/shell/vfs-adapter';

const SID_MAIN = '66666666-6666-4666-8666-666666666666';
const SID_OTHER = '77777777-7777-4777-8777-777777777771';
const ROOT_MAIN = workspaceRootForSession(SID_MAIN);
const ROOT_OTHER = workspaceRootForSession(SID_OTHER);
const PROTECTED_DOC = `${CEBIAN_HOME}/skills/secret.docx`;
const PROTECTED_PDF = `${CEBIAN_HOME}/memories/secret.pdf`;

async function removeTreeSafely(targetPath: string): Promise<void> {
  let st;
  try {
    st = await vfs.lstat(targetPath);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return;
    throw error;
  }
  if (st.isSymbolicLink() || st.isFile()) {
    await vfs.unlink(targetPath);
    return;
  }
  if (st.isDirectory()) {
    for (const name of await vfs.readdir(targetPath)) {
      if (name === '.' || name === '..') continue;
      await removeTreeSafely(`${targetPath}/${name}`);
    }
    await vfs.rmdir(targetPath);
  }
}

describe('Cebian built-in custom shell commands (office2txt / pdf2txt / emit)', () => {
  beforeEach(async () => {
    await vfs.writeFile(`${ROOT_MAIN}/report.xlsx`, new Uint8Array([1, 2, 3, 4]));
    await vfs.writeFile(`${ROOT_MAIN}/sub/deck.pptx`, new Uint8Array([5, 6, 7]));
    await vfs.writeFile(`${ROOT_MAIN}/-dash.docx`, new Uint8Array([8, 9]));
    await vfs.writeFile(`${ROOT_MAIN}/paper.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    await vfs.writeFile(`${ROOT_MAIN}/sub/-dash.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    await vfs.writeFile(`${ROOT_MAIN}/notes.txt`, 'plain text\n');
    await vfs.writeFile(`${ROOT_MAIN}/summary.csv`, 'region,sales\neast,120\nwest,80\n');
    await vfs.writeFile(`${ROOT_MAIN}/sub/final.md`, '# Final\n');
    await vfs.writeFile(`${ROOT_MAIN}/-leading.csv`, 'a,b\n1,2\n');
    await vfs.writeFile(`${ROOT_MAIN}/run.sh`, '#!/bin/sh\necho hi\n');
    await vfs.writeFile(`${ROOT_MAIN}/trace.log`, 'log line\n');
    await vfs.writeFile(`${ROOT_MAIN}/.hidden.csv`, 'secret,1\n');
    await vfs.writeFile(`${shellOutputsDirForSession(SID_MAIN)}/call-1.log`, 'spill\n');
    await vfs.writeFile(`${contextArchiveDirForSession(SID_MAIN)}/archive-1.txt`, 'archived\n');
    await vfs.writeFile(`${ROOT_OTHER}/other.docx`, new Uint8Array([1, 2]));
    await vfs.writeFile(`${ROOT_OTHER}/other.pdf`, new Uint8Array([1, 2]));
    await vfs.writeFile(`${ROOT_OTHER}/other.csv`, 'a,b\n');
    await vfs.writeFile(PROTECTED_DOC, new Uint8Array([1, 2]));
    await vfs.writeFile(PROTECTED_PDF, new Uint8Array([1, 2]));
  });

  afterEach(async () => {
    await removeTreeSafely(ROOT_MAIN);
    await removeTreeSafely(ROOT_OTHER);
    await removeTreeSafely(`${CEBIAN_HOME}/skills/secret.docx`);
    await removeTreeSafely(PROTECTED_PDF);
  });

  function setupShell(options: {
    mode?: 'readonly' | 'readwrite';
    extractor?: ShellDocumentExtractor;
    cwd?: string;
  } = {}) {
    const adapter = new ShellVfsAdapter({
      sessionId: SID_MAIN,
      mode: options.mode ?? 'readonly',
    });
    const emitted: string[] = [];
    const extractOfficeText = vi.fn(async (absPath: string) => {
      if (absPath.endsWith('report.xlsx')) {
        return '华东区\t产品A\t120\n华北区\t产品B\t80\n华东区\t产品C\t180';
      }
      return `office:${absPath}`;
    });
    const extractPdfText = vi.fn(async (absPath: string, opts?: { pageRange?: string }) => {
      return `## Page 1\nbenchmark score 95 (${opts?.pageRange ?? 'all'})\n## Page 2\nother content from ${absPath}`;
    });
    const extractor: ShellDocumentExtractor = options.extractor ?? {
      extractOfficeText,
      extractPdfText,
    };
    const commands = createCebianCustomCommands({
      adapter,
      documentExtractor: extractor,
      onEmit: (p) => emitted.push(p),
    });
    const bash = createShellEngine({
      fs: adapter,
      cwd: options.cwd ?? ROOT_MAIN,
      env: { HOME: ROOT_MAIN },
      customCommands: commands,
    });
    return { adapter, bash, emitted, extractOfficeText, extractPdfText };
  }

  it('exports the canonical custom command names', () => {
    expect(CEBIAN_CUSTOM_SHELL_COMMANDS).toEqual(['office2txt', 'pdf2txt', 'emit']);
  });

  it('pipes office2txt raw output cleanly into grep and awk, supports -- and relative cwd', async () => {
    const { adapter, bash, extractOfficeText } = setupShell();
    try {
      const piped = await bash.exec(
        'office2txt report.xlsx | grep "华东区" | awk -F\'\t\' \'{sum+=$3} END{print sum}\'',
      );
      expect(piped.exitCode).toBe(0);
      expect(piped.stdout.trim()).toBe('300');
      expect(piped.stderr).toBe('');
      expect(extractOfficeText).toHaveBeenCalledWith(`${ROOT_MAIN}/report.xlsx`, undefined);

      const dashRes = await bash.exec('office2txt -- -dash.docx');
      expect(dashRes.exitCode).toBe(0);
      expect(dashRes.stdout).toBe(`office:${ROOT_MAIN}/-dash.docx\n`);

      const subRes = await bash.exec('cd sub && office2txt deck.pptx');
      expect(subRes.exitCode).toBe(0);
      expect(subRes.stdout).toBe(`office:${ROOT_MAIN}/sub/deck.pptx\n`);
      expect(adapter.securityViolation).toBeNull();
    } finally {
      adapter.dispose();
    }
  });

  it('validates office2txt CLI args, file existence, extension, directory, /tmp, and oversized files', async () => {
    const { adapter, bash } = setupShell();
    try {
      expect((await bash.exec('office2txt')).exitCode).toBe(2);
      expect((await bash.exec('office2txt a.docx b.docx')).exitCode).toBe(2);
      expect((await bash.exec('office2txt -x report.xlsx')).exitCode).toBe(2);
      expect((await bash.exec('office2txt -')).exitCode).toBe(2);

      const missing = await bash.exec('office2txt missing.docx');
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toMatch(/No such file/i);

      const dir = await bash.exec('office2txt sub');
      expect(dir.exitCode).toBe(1);
      expect(dir.stderr).toMatch(/Is a directory/i);

      const wrongExt = await bash.exec('office2txt notes.txt');
      expect(wrongExt.exitCode).toBe(1);
      expect(wrongExt.stderr).toMatch(/unsupported Office/i);

      const tmpRes = await bash.exec('office2txt /tmp/temp.xlsx');
      expect(tmpRes.exitCode).toBe(1);
      expect(tmpRes.stderr).toMatch(/workspace/i);
      expect(adapter.securityViolation).toBeNull();

      // 超大文件拦截
      const statSpy = vi.spyOn(adapter, 'stat').mockResolvedValueOnce({
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        mode: 0o644,
        size: MAX_OFFICE_BYTES + 1,
        mtime: new Date(0),
      });
      const huge = await bash.exec('office2txt report.xlsx');
      statSpy.mockRestore();
      expect(huge.exitCode).toBe(1);
      expect(huge.stderr).toMatch(/maximum size limit/i);
    } finally {
      adapter.dispose();
    }
  });

  it('extracts pdf2txt with -p / --pages / --pages= / -p<range> / -- and rejects invalid flags or non-pdf', async () => {
    const { adapter, bash, extractPdfText } = setupShell();
    try {
      const r1 = await bash.exec('pdf2txt -p 1-3 paper.pdf | grep -n "benchmark"');
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).toContain('2:benchmark score 95 (1-3)');
      expect(extractPdfText).toHaveBeenLastCalledWith(
        `${ROOT_MAIN}/paper.pdf`,
        expect.objectContaining({ pageRange: '1-3' }),
      );

      const r2 = await bash.exec('pdf2txt --pages 2,5 paper.pdf');
      expect(r2.exitCode).toBe(0);
      expect(r2.stdout).toContain('(2,5)');

      const r3 = await bash.exec('pdf2txt --pages=1-2,4 paper.pdf');
      expect(r3.exitCode).toBe(0);
      expect(r3.stdout).toContain('(1-2,4)');

      const r4 = await bash.exec('pdf2txt -p3 -- sub/-dash.pdf');
      expect(r4.exitCode).toBe(0);
      expect(r4.stdout).toContain('(3)');
      expect(r4.stdout).toContain(`${ROOT_MAIN}/sub/-dash.pdf`);

      // 非法参数与非 PDF 扩展名
      expect((await bash.exec('pdf2txt')).exitCode).toBe(2);
      expect((await bash.exec('pdf2txt -p')).exitCode).toBe(2);
      expect((await bash.exec('pdf2txt --pages')).exitCode).toBe(2);
      expect((await bash.exec('pdf2txt --pages= paper.pdf')).exitCode).toBe(2);
      expect((await bash.exec('pdf2txt -p abc paper.pdf')).exitCode).toBe(2);
      expect((await bash.exec('pdf2txt --unknown paper.pdf')).exitCode).toBe(2);
      expect((await bash.exec('pdf2txt paper.pdf extra.pdf')).exitCode).toBe(2);

      const nonPdf = await bash.exec('pdf2txt report.xlsx');
      expect(nonPdf.exitCode).toBe(1);
      expect(nonPdf.stderr).toMatch(/\.pdf/i);
      expect(adapter.securityViolation).toBeNull();
    } finally {
      adapter.dispose();
    }
  });

  it('validates emit <file>, records canonical workspace paths, and rejects hidden/internal/tmp/directories', async () => {
    const { adapter, bash, emitted } = setupShell({ mode: 'readwrite' });
    try {
      await bash.exec('echo "tmp" > /tmp/scratch.csv');

      const ok1 = await bash.exec('emit summary.csv && emit sub/final.md && emit -- -leading.csv');
      expect(ok1.exitCode).toBe(0);
      expect(ok1.stdout).toBe('');
      expect(ok1.stderr).toBe('');
      expect(emitted).toEqual([
        `${ROOT_MAIN}/summary.csv`,
        `${ROOT_MAIN}/sub/final.md`,
        `${ROOT_MAIN}/-leading.csv`,
      ]);

      expect((await bash.exec('emit')).exitCode).toBe(2);
      expect((await bash.exec('emit summary.csv sub/final.md')).exitCode).toBe(2);
      expect((await bash.exec('emit -x summary.csv')).exitCode).toBe(2);

      for (const bad of [
        'emit /tmp/scratch.csv',
        'emit .shell-outputs/call-1.log',
        'emit .context-archive/archive-1.txt',
        'emit .hidden.csv',
        'emit sub',
        'emit missing.csv',
      ]) {
        const res = await bash.exec(bad);
        expect(res.exitCode, bad).toBe(1);
        expect(res.stderr.trim().length, bad).toBeGreaterThan(0);
      }
      for (const unsupported of ['emit run.sh', 'emit trace.log', 'emit paper.pdf']) {
        const res = await bash.exec(unsupported);
        expect(res.exitCode, unsupported).toBe(1);
        expect(res.stderr, unsupported).toMatch(/unsupported artifact extension/i);
        expect(res.stderr, unsupported).toContain('.csv');
        expect(res.stderr, unsupported).toContain('.md');
        expect(res.stderr, unsupported).toContain('.docx');
      }
      expect(emitted).toHaveLength(3);
      expect(adapter.securityViolation).toBeNull();
    } finally {
      adapter.dispose();
    }
  });

  it('short-circuits office2txt, pdf2txt, and emit without invoking documentExtractor or onEmit when adapter.securityViolation is already set', async () => {
    const { adapter, bash, emitted, extractOfficeText, extractPdfText } = setupShell({ mode: 'readonly' });
    try {
      // `rm notes.txt` 在只读模式下触发 adapter.securityViolation 并以退出码 1 返回，随后 `||` 分支运行内置命令
      const resOffice = await bash.exec('rm notes.txt || office2txt report.xlsx');
      expect(resOffice.exitCode).toBe(1);
      expect(resOffice.stderr).toMatch(/Permission denied/i);
      expect(adapter.securityViolation?.code).toBe('readonly-write');
      expect(extractOfficeText).not.toHaveBeenCalled();

      const resPdf = await bash.exec('pdf2txt paper.pdf');
      expect(resPdf.exitCode).toBe(1);
      expect(resPdf.stderr).toMatch(/Permission denied/i);
      expect(extractPdfText).not.toHaveBeenCalled();

      const resEmit = await bash.exec('emit summary.csv');
      expect(resEmit.exitCode).toBe(1);
      expect(resEmit.stderr).toMatch(/Permission denied/i);
      expect(emitted).toEqual([]);
    } finally {
      adapter.dispose();
    }
  });

  it('triggers adapter.securityViolation and fails closed on protected paths, cross-session paths, traversal, and symlink escapes', async () => {
    await vfs.symlink(PROTECTED_DOC, `${ROOT_MAIN}/sym-office.docx`);
    await vfs.symlink(PROTECTED_PDF, `${ROOT_MAIN}/sym-pdf.pdf`);
    await vfs.symlink(`${ROOT_OTHER}/other.csv`, `${ROOT_MAIN}/sym-emit.csv`);
    await vfs.symlink(`${ROOT_MAIN}/summary.csv`, `${ROOT_MAIN}/in-workspace-link.csv`);

    const attacks: Array<[string, string]> = [
      [`office2txt "${PROTECTED_DOC}"`, 'protected-path'],
      [`office2txt "${ROOT_OTHER}/other.docx"`, 'cross-session'],
      ['office2txt ../../other.docx', 'path-escape'],
      ['office2txt sym-office.docx', 'symlink-escape'],
      [`pdf2txt "${PROTECTED_PDF}"`, 'protected-path'],
      [`pdf2txt "${ROOT_OTHER}/other.pdf"`, 'cross-session'],
      ['pdf2txt -p 1-2 ../../secret.pdf', 'path-escape'],
      ['pdf2txt sym-pdf.pdf', 'symlink-escape'],
      [`emit "${PROTECTED_DOC}"`, 'protected-path'],
      [`emit "${ROOT_OTHER}/other.csv"`, 'cross-session'],
      ['emit ../../escape.csv', 'path-escape'],
      ['emit sym-emit.csv', 'symlink-escape'],
      ['emit __proto__/a.csv', 'invalid-path'],
    ];

    for (const [cmd, expectedCode] of attacks) {
      const { adapter, bash, emitted, extractOfficeText, extractPdfText } = setupShell();
      try {
        const res = await bash.exec(cmd);
        expect(res.exitCode, cmd).toBe(1);
        expect(adapter.securityViolation?.code, cmd).toBe(expectedCode);
        expect(emitted).toEqual([]);
        expect(extractOfficeText).not.toHaveBeenCalled();
        expect(extractPdfText).not.toHaveBeenCalled();
      } finally {
        adapter.dispose();
      }
    }

    // 工作区内部合法符号链接应解析为规范目标路径且不误报违例
    const { adapter, bash, emitted } = setupShell();
    try {
      const res = await bash.exec('emit in-workspace-link.csv');
      expect(res.exitCode).toBe(0);
      expect(emitted).toEqual([`${ROOT_MAIN}/summary.csv`]);
      expect(adapter.securityViolation).toBeNull();
    } finally {
      adapter.dispose();
    }
  });
});
