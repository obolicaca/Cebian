import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archiveCompactedHistory,
  archiveToolOutput,
  clearContextArchive,
} from '@/lib/agent/context-archive';
import { vfs } from '@/lib/persistence/vfs';
import {
  CONTEXT_ARCHIVE_DIR,
  contextArchiveDirForSession,
  isContextArchivePath,
} from '@/lib/persistence/vfs-paths';
import { sessionSkillRoot } from '@/lib/tools/vfs-whitelist';

const SID = '00000000-0000-4000-8000-0000000000cc';

describe('context-archive (会话 VFS 无损归档与路径安全)', () => {
  afterEach(async () => {
    await clearContextArchive(SID);
  });

  it('把大工具输出与历史转录落盘到 .context-archive/，可原文回读并在清空时彻底移除', async () => {
    const toolPath = await archiveToolOutput(SID, {
      index: 4,
      toolName: 'read_page',
      target: 'url="https://example.com"',
      text: '完整网页原文内容：价格 ¥998，型号 X-200',
      isError: false,
    });
    expect(toolPath).toMatch(/^\/workspaces\/00000000-0000-4000-8000-0000000000cc\/\.context-archive\/tool-004-read_page-[a-z0-9]+\.txt$/);
    expect(isContextArchivePath(toolPath!)).toBe(true);
    expect(isContextArchivePath(`/workspaces/${SID}/report.md`)).toBe(false);

    const raw = await vfs.readFile(toolPath!, 'utf8');
    expect(raw).toContain('- tool: read_page');
    expect(raw).toContain('- target: url="https://example.com"');
    expect(raw).toContain('完整网页原文内容：价格 ¥998，型号 X-200');

    const histPath = await archiveCompactedHistory(SID, {
      seq: 1,
      text: '[User]: 请核对合同第 12 条',
    });
    expect(histPath).toContain('/.context-archive/history-001-');
    expect(await vfs.readFile(histPath!, 'utf8')).toBe('[User]: 请核对合同第 12 条');

    // 同内容重压传入 existingPaths 时直接复用原归档文件，不写出重复 history-002
    const reusedPath = await archiveCompactedHistory(SID, {
      seq: 2,
      text: '[User]: 请核对合同第 12 条',
      existingPaths: [histPath!],
    });
    expect(reusedPath).toBe(histPath);

    await clearContextArchive(SID);
    expect(await vfs.exists(contextArchiveDirForSession(SID))).toBe(false);
    await expect(clearContextArchive(SID)).resolves.toBeUndefined();
  });

  it('拒绝非法 sessionId 且阻止 skill 沙箱越权挂载 .context-archive', async () => {
    expect(await archiveToolOutput('../escape', {
      index: 0,
      toolName: 'read_page',
      text: 'bad',
    })).toBeNull();
    expect(await archiveCompactedHistory('../escape', { seq: 1, text: 'bad' })).toBeNull();
    await expect(clearContextArchive('../escape')).resolves.toBeUndefined();
    expect(() => sessionSkillRoot(SID, CONTEXT_ARCHIVE_DIR)).toThrow(/reserved/i);
  });
});
