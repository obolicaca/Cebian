import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { getBrowserMcpConfig, updateBrowserMcpConfig } from '@/lib/mcp/browser-source-store';
import { defaultBrowserMcpConfig, type BrowserMcpConfig } from '@/lib/mcp/browser-sources';
import { createBackup } from '../collect';
import { inspectBackup, restoreBackup } from '../restore';
import { packArchive, unpackArchive } from '../archive';
import { PAYLOAD_FILES } from '../payload-format';
import {
  normalizeBrowserMcpConfig,
  planBrowserMcpRestore,
  restoreBrowserMcp,
  validateBrowserMcp,
} from './browser-mcp';

const EXT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EXT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SELF_ID = 'cccccccccccccccccccccccccccccccc';

beforeEach(async () => {
  fakeBrowser.reset();
  await updateBrowserMcpConfig(defaultBrowserMcpConfig);
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValue({ version: '1.12.2' } as chrome.runtime.Manifest);
});

afterEach(async () => {
  await updateBrowserMcpConfig(defaultBrowserMcpConfig);
  vi.restoreAllMocks();
});

describe('normalizeBrowserMcpConfig & validateBrowserMcp', () => {
  it('过滤非法扩展 ID、自身扩展 ID 与非法 WebMCP origin 并去重', () => {
    const clean = normalizeBrowserMcpConfig(
      {
        extensions: {
          [EXT_A]: true,
          [SELF_ID]: true,
          'not-a-valid-id': true,
          [EXT_B]: false,
        },
        web: {
          enabled: true,
          origins: [
            'https://example.com',
            'https://example.com',
            'https://example.com/with-path',
            'javascript:alert(1)',
            'http://localhost:3000',
          ],
        },
      },
      SELF_ID,
    );
    expect(clean).toEqual({
      extensions: { [EXT_A]: true, [EXT_B]: false },
      web: { enabled: true, origins: ['https://example.com', 'http://localhost:3000'] },
    });
  });

  it('validateBrowserMcp 拒绝畸形载荷', () => {
    expect(validateBrowserMcp(null)).toBe(false);
    expect(validateBrowserMcp({ extensions: [], web: { enabled: true, origins: [] } })).toBe(false);
    expect(validateBrowserMcp({ extensions: { [EXT_A]: 'yes' }, web: { enabled: true, origins: [] } })).toBe(false);
    expect(validateBrowserMcp({ extensions: {}, web: { enabled: 'yes', origins: [] } })).toBe(false);
    expect(validateBrowserMcp({ extensions: {}, web: { enabled: true, origins: [123] } })).toBe(false);
    expect(validateBrowserMcp({ extensions: { [EXT_A]: true }, web: { enabled: true, origins: ['https://a.test'] } })).toBe(true);
  });
});

describe('planBrowserMcpRestore', () => {
  const incoming: BrowserMcpConfig = {
    extensions: { [EXT_A]: true, [EXT_B]: false, [SELF_ID]: true },
    web: { enabled: true, origins: ['https://a.example', 'https://b.example'] },
  };

  it('replace：整体替换为清洗后的备份配置，且排除自身扩展 ID', () => {
    const local: BrowserMcpConfig = {
      extensions: { [EXT_B]: true },
      web: { enabled: false, origins: ['https://local.example'] },
    };
    expect(planBrowserMcpRestore(local, incoming, 'replace', SELF_ID)).toEqual({
      extensions: { [EXT_A]: true, [EXT_B]: false },
      web: { enabled: true, origins: ['https://a.example', 'https://b.example'] },
    });
  });

  it('merge（全新未配置）：补入 WebMCP enabled 与 origins、补入全部扩展源', () => {
    expect(planBrowserMcpRestore(defaultBrowserMcpConfig, incoming, 'merge', SELF_ID)).toEqual({
      extensions: { [EXT_A]: true, [EXT_B]: false },
      web: { enabled: true, origins: ['https://a.example', 'https://b.example'] },
    });
  });

  it('merge（本地已有配置）：保留本地已有扩展开关与 web.enabled，origins 取去重并集', () => {
    const local: BrowserMcpConfig = {
      extensions: { [EXT_B]: true },
      web: { enabled: false, origins: ['https://local.example', 'https://a.example'] },
    };
    expect(planBrowserMcpRestore(local, incoming, 'merge', SELF_ID)).toEqual({
      extensions: { [EXT_B]: true, [EXT_A]: true },
      web: { enabled: false, origins: ['https://local.example', 'https://a.example', 'https://b.example'] },
    });
  });
});

describe('createBackup / restoreBackup — Browser MCP 端到端', () => {
  it('随 settings 分类往返恢复，损坏载荷报 corruptBackup，旧备份缺省保留本地配置', async () => {
    const saved: BrowserMcpConfig = {
      extensions: { [EXT_A]: true },
      web: { enabled: true, origins: ['https://docs.example', 'https://app.example'] },
    };
    await updateBrowserMcpConfig(saved);

    const zip = await createBackup({
      name: 'Browser MCP',
      description: '',
      categories: ['settings'],
      includeWorkspaces: false,
    });
    expect(inspectBackup(zip).categories.settings).toEqual({ included: true, hasBrowserMcp: true });

    // 清空本地并恢复
    await updateBrowserMcpConfig(defaultBrowserMcpConfig);
    await restoreBackup(zip, undefined, { strategy: 'replace', categories: ['settings'] });
    expect(await getBrowserMcpConfig()).toEqual(saved);

    // 畸形 browser-mcp.json 报 corruptBackup 且不破坏本地
    const damaged = await unpackArchive(zip);
    damaged.files[PAYLOAD_FILES.browserMcp] = new TextEncoder().encode(JSON.stringify({ extensions: 'bad' }));
    await expect(
      restoreBackup(await packArchive(damaged), undefined, { strategy: 'replace', categories: ['settings'] }),
    ).rejects.toMatchObject({ code: 'corruptBackup' });
    expect(await getBrowserMcpConfig()).toEqual(saved);

    // 模拟旧版无 browser-mcp.json 的备份：恢复 settings 保留本地 Browser MCP 不被清空
    const legacy = await unpackArchive(zip);
    delete legacy.files[PAYLOAD_FILES.browserMcp];
    delete legacy.manifest.categories.settings.hasBrowserMcp;
    await restoreBackup(await packArchive(legacy), undefined, { strategy: 'replace', categories: ['settings'] });
    expect(await getBrowserMcpConfig()).toEqual(saved);
  });

  it('restoreBrowserMcp 优先经由 chrome.runtime.sendMessage（保留 receiver）通知后台同步', async () => {
    const incoming: BrowserMcpConfig = {
      extensions: { [EXT_A]: true },
      web: { enabled: true, origins: ['https://bridge.example'] },
    };
    let receiverOk = false;
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async function (this: unknown, msg: unknown) {
      receiverOk = this === chrome.runtime;
      const payload = msg as { type: string; extensions: BrowserMcpConfig['extensions']; web: BrowserMcpConfig['web'] };
      expect(payload).toEqual({
        type: 'mcp_browser_config',
        extensions: incoming.extensions,
        web: incoming.web,
      });
      return updateBrowserMcpConfig({ extensions: payload.extensions, web: payload.web });
    });

    const result = await restoreBrowserMcp(incoming, 'replace');
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(receiverOk).toBe(true);
    expect(result).toEqual(incoming);
    expect(await getBrowserMcpConfig()).toEqual(incoming);
  });
});
