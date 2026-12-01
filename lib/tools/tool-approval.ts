import type { AuthorizeAction } from '@/lib/agent/tool-permissions';
import type { AgentTool, BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { getRawUserText } from '@/lib/agent/message-helpers';
import { approvalLabel, approvalOrigin, type ApprovalAction } from '@/lib/agent/approval-policy';
import { isProtectedVfsRoot, normalizePath, vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { assertFileAccess } from '@/lib/browser/file-access';
import { isInjectablePage } from '@/lib/browser/tab-actions';
import { isValidSessionId } from '@/lib/utils';
import { isChromeCallAllowed } from './chrome-api-whitelist';
import { parsePermission } from './permissions';
import * as tools from './names';

const ordinary = { kind: 'ordinary', title: '', permissions: [] } as const;
const blocked = (reason: string): ApprovalAction => ({ kind: 'blocked', reason });
const manual = (title: string, ...permissions: string[]): ApprovalAction => ({ kind: 'manual', title, permissions });

interface ToolApproval {
  action: ApprovalAction;
  revalidate?: () => Promise<void>;
  documentId?: string;
}

// pi-agent-core 在 preflight 和 execute 间传递同一个已校验参数对象。
interface BoundToolApproval {
  callId: string;
  signature: string;
  check?: () => Promise<void>;
  documentId?: string;
  publicRequest?: boolean;
  authorize: AuthorizeAction;
  signal?: AbortSignal;
}

const approved = new WeakMap<object, BoundToolApproval | 'used'>();

function bindToolApproval(
  callId: string, args: unknown, authorize: AuthorizeAction,
  { action, revalidate, documentId }: ToolApproval, signal?: AbortSignal,
): void {
  if (args && typeof args === 'object') {
    approved.set(args, { callId, signature: JSON.stringify(args), check: revalidate, documentId, publicRequest: action.kind === 'publicRequest', authorize, signal });
  }
}

async function consumeToolApproval(callId: string, args: object, signal?: AbortSignal) {
  const approval = approved.get(args);
  if (!approval) return undefined;
  if (approval === 'used') throw new Error('This tool approval has expired.');
  approved.set(args, 'used');
  const assertCurrent = () => {
    approval.signal?.throwIfAborted();
    signal?.throwIfAborted();
    if (approval.callId !== callId || approval.signature !== JSON.stringify(args)) {
      throw new Error('The tool arguments changed after approval. Request permission again.');
    }
  };
  const check = async () => {
    assertCurrent();
    await approval.check?.();
    assertCurrent();
  };
  await check();
  return { ...approval, check };
}

const searchDestinations = new WeakMap<AgentTool<any>, (args: unknown) => string[]>();

function registerSearchDestinations(tool: AgentTool<any>, destinations: (args: unknown) => string[]): void {
  searchDestinations.set(tool, destinations);
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function pathTarget(value: unknown): string {
  return typeof value === 'string' ? approvalLabel(normalizePath(value)) : 'unknown path';
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//u.test(approvalOrigin(value));
}

function httpMethod(value: unknown): string {
  const method = typeof value === 'string' ? value.toUpperCase() : '';
  return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method) ? method : 'request';
}

/** 拒绝符号链接及非目录父节点，避免显示的路径与实际写入路径不一致。 */
async function checkVfsPath(path: string) {
  const segments = normalizePath(path).slice(1).split('/');
  let prefix = '';
  for (const [index, segment] of segments.entries()) {
    prefix += '/' + segment;
    let stat;
    try {
      stat = await vfs.lstat(prefix);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
    if (stat.isSymbolicLink() || (index < segments.length - 1 && !stat.isDirectory())) {
      throw new Error('The VFS target contains a symbolic link or a non-directory parent.');
    }
    if (index === segments.length - 1) return stat;
  }
}

async function identifyVfsPath(path: string) {
  const stat = await checkVfsPath(path);
  return {
    stat,
    async check() {
      const current = await checkVfsPath(path);
      if (current?.ino !== stat?.ino || current?.isFile() !== stat?.isFile() ||
        current?.mtimeMs !== stat?.mtimeMs || current?.size !== stat?.size) {
        throw new Error('The VFS target changed after approval. Request permission again.');
      }
    },
  };
}

async function tabTarget(tabId: unknown, frameId?: unknown) {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
    throw new Error('The operation requires a valid tab ID.');
  }
  const tab = await chrome.tabs.get(tabId);
  const targetFrame = typeof frameId === 'number' ? frameId : 0;
  const frame = chrome.webNavigation?.getFrame
    ? await chrome.webNavigation.getFrame({ tabId, frameId: targetFrame }).catch(error => {
      if (targetFrame !== 0) throw error;
      return undefined;
    }) : undefined;
  if (typeof frameId === 'number' && frameId !== 0 && !frame) {
    throw new Error('The selected frame is unavailable.');
  }
  return { url: frame?.url ?? tab.url, documentId: frame?.documentId, pendingUrl: tab.pendingUrl };
}

async function identifyTab(tabId: unknown, frameId?: unknown) {
  const { url, documentId, pendingUrl } = await tabTarget(tabId, frameId);
  return {
    url,
    documentId,
    label: `tab ${tabId}${typeof frameId === 'number' ? `, frame ${frameId}` : ''} (${approvalOrigin(url)})`,
    async check() {
      const current = await tabTarget(tabId, frameId);
      if (current.url !== url || current.documentId !== documentId || current.pendingUrl !== pendingUrl) {
        throw new Error('The page changed after approval. Request permission again.');
      }
    },
  };
}

function chromeAction(namespace: string, method: string, args: unknown): ApprovalAction {
  if (namespace === 'help') return { ...ordinary, permissions: [] };
  if (!isChromeCallAllowed(namespace, method)) return blocked('This Chrome API call is outside the tool whitelist.');
  if (namespace === 'tabs' && ['query', 'get'].includes(method) ||
    namespace === 'windows' && ['get', 'getAll', 'getCurrent', 'getLastFocused'].includes(method) ||
    namespace === 'webNavigation') return { ...ordinary, permissions: [] };
  const list = Array.isArray(args) ? args : [];
  const details = fields(list[0]);
  const url = details.url ?? fields(list[1]).url;
  const id = details.tabId ?? details.windowId ?? list[0];
  const target = typeof url === 'string' ? ` on ${approvalOrigin(url)}` :
    typeof id === 'number' ? ` (ID ${id})` : '';
  return manual(`Call chrome.${namespace}.${method}${target}`, `chrome.${namespace}`);
}

function scriptApprovalPermissions(language: 'Python' | 'JavaScript', capabilities: string[], mixed: boolean): string[] {
  const permissions = capabilities.map(capability => {
    const parsed = parsePermission(capability);
    if (parsed?.kind === 'bgFetch') return 'bgFetch';
    return parsed ? capability : 'Unrecognized script capability';
  });
  if (!capabilities.length) permissions.unshift(language === 'Python' ? 'python.offline' : 'javascript.offline');
  if (mixed) permissions.push('code.crossLanguage');
  return [...new Set(permissions)];
}

/** 仅使用侧栏最近一条独立文本请求。带附件、模板、引用等混合来源的信封不参与自动放行。 */
function isExplicitPublicDownload(context: BeforeToolCallContext, url: string): boolean {
  const user = context.context.messages.findLast(message => message.role === 'user');
  if (user?.role !== 'user' || (Array.isArray(user.content) &&
    (user.content.length !== 1 || user.content[0]?.type !== 'text'))) return false;
  const envelope = getRawUserText(user);
  const match = /^<reminder-instructions>\n<\/reminder-instructions>\n\n<context>\n(?:(?!<\/?(?:context|user-request)\b)[\s\S])*<\/context>\n\n<user-request>\n(?:download|\u4e0b\u8f7d)[ \t]+(https:\/\/[^\s<>]+)\n<\/user-request>$/iu.exec(envelope);
  if (match?.[1] !== url) return false;

  // 只接受公开文档端点的规范 URL。任意域名、查询串和用户信息都需要人工确认。
  return /^https:\/\/www\.rfc-editor\.org\/rfc\/rfc[1-9][0-9]*\.(?:txt|html|pdf)$/u.test(url);
}

async function classifyToolCall(context: BeforeToolCallContext, sessionId?: string): Promise<ToolApproval> {
  const { name } = context.toolCall;
  const tool = context.context.tools?.find(tool => tool.name === name);
  const args = fields(context.args);
  switch (name) {
    case tools.TOOL_ASK_USER:
    case tools.TOOL_FS_READ_FILE:
    case tools.TOOL_FS_LIST:
    case tools.TOOL_FS_SEARCH:
      return { action: { ...ordinary, permissions: [] } };
    case tools.TOOL_FS_CREATE_FILE:
    case tools.TOOL_FS_EDIT_FILE:
    case tools.TOOL_FS_MKDIR:
    case tools.TOOL_FS_DELETE:
    case tools.TOOL_FS_RENAME:
    case tools.TOOL_FS_SAVE_URL: {
      const path = name === tools.TOOL_FS_SAVE_URL ? args.dest
        : name === tools.TOOL_FS_RENAME ? args.old_path : args.path;
      const paths = name === tools.TOOL_FS_RENAME ? [path, args.new_path] : [path];
      if (paths.some(p => typeof p !== 'string' || !p || p.includes('\0') || isProtectedVfsRoot(p))) {
        return { action: blocked('The VFS target is invalid or protected.') };
      }
      const target = path as string;
      const [targetPath, ...otherPaths] = await Promise.all(paths.map(p => identifyVfsPath(p as string)));
      const check = async () => {
        await targetPath.check();
        for (const otherPath of otherPaths) await otherPath.check();
      };
      const workspace = sessionId && isValidSessionId(sessionId) &&
        normalizePath(target).startsWith(workspaceRootForSession(sessionId) + '/');
      let action: ApprovalAction;
      switch (name) {
        case tools.TOOL_FS_CREATE_FILE: {
          if (targetPath.stat) return { action: blocked('The file already exists.') };
          action = { kind: workspace ? 'ordinary' : 'manual', title: `Create ${pathTarget(path)}`, permissions: ['vfs.write'] };
          break;
        }
        case tools.TOOL_FS_EDIT_FILE:
          action = { kind: workspace && targetPath.stat?.isFile() ? 'workspaceEdit' : 'manual',
            title: `Edit ${pathTarget(path)}`, permissions: ['vfs.write'] };
          break;
        case tools.TOOL_FS_DELETE:
          action = manual(`Delete ${pathTarget(path)}`, 'vfs.write');
          break;
        case tools.TOOL_FS_RENAME:
          action = manual(`Move ${pathTarget(path)} to ${pathTarget(args.new_path)}`, 'vfs.write');
          break;
        case tools.TOOL_FS_SAVE_URL: {
          if (!isHttpUrl(args.url)) return { action: blocked('Downloads require an HTTP(S) URL.') };
          const write = targetPath.stat?.isFile() ? 'overwrite' : 'save to';
          const init = fields(args.init);
          const publicRequest = workspace && !targetPath.stat && !target.endsWith('/') &&
            fields(args.save).overwrite !== true &&
            Object.keys(init).every(key => ['method', 'credentials', 'redirect', 'referrerPolicy'].includes(key)) &&
            (init.method === undefined || init.method === 'GET') &&
            (init.credentials === undefined || init.credentials === 'omit') &&
            (init.redirect === undefined || init.redirect === 'error') &&
            (init.referrerPolicy === undefined || init.referrerPolicy === 'no-referrer') &&
            isExplicitPublicDownload(context, args.url);
          if (publicRequest) {
            action = {
              kind: 'publicRequest',
              title: `Download from ${approvalOrigin(args.url)} to ${pathTarget(path)}`,
              permissions: ['bgFetch', 'vfs.write'],
            };
            break;
          }
          action = manual(`${httpMethod(init.method ?? 'GET')} ${approvalOrigin(args.url)} and ${write} ${pathTarget(path)}`,
            'bgFetch', 'vfs.write',
            ...(init.body !== undefined ? ['Request body'] : []),
            ...(init.headers !== undefined ? ['Request headers'] : []),
            ...(init.credentials === 'include' ? ['Browser credentials'] : []));
          break;
        }
        default:
          action = manual(`Create directory ${pathTarget(path)}`, 'vfs.write');
      }
      return { action, revalidate: check };
    }
    case tools.TOOL_TAB:
      if (args.action === 'open') {
        return { action: isHttpUrl(args.url)
          ? manual(`Open tab at ${approvalOrigin(args.url)}`, 'chrome.tabs')
          : blocked('Tabs can only be opened at HTTP(S) URLs.') };
      }
      if (args.action === 'list_frames') return { action: { ...ordinary, permissions: [] } };
      if (args.action === 'switch' || args.action === 'close' || args.action === 'reload') {
        const tab = await identifyTab(args.tabId);
        return { action: manual(`${args.action} ${tab.label}`, 'chrome.tabs'), revalidate: tab.check };
      }
      break;
    case tools.TOOL_READ_PAGE:
      if (!args.outputPath) return { action: { ...ordinary, permissions: [] } };
      // 同时读取网页并写入明确的 VFS 路径。
      break;
    case tools.TOOL_INSPECT:
      return { action: { ...ordinary, permissions: [] } };
    case tools.TOOL_PDF:
    case tools.TOOL_SCREENSHOT:
    case tools.TOOL_INTERACT:
    case tools.TOOL_EXECUTE_JS:
      break;
    case tools.TOOL_CHROME_API:
      return { action: chromeAction(String(args.namespace), String(args.method), args.args) };
    case tools.TOOL_WEB_SEARCH: {
      const origins = tool && searchDestinations.get(tool)?.(context.args);
      if (!origins?.length) return { action: blocked('No enabled search engine supports redirect-constrained search.') };
      return { action: manual(`Send search terms to ${origins.join(', ')}`, 'bgFetch') };
    }
    case 'package_browser_tabs': {
      const tabs = await Promise.all((Array.isArray(args.tabIds) ? args.tabIds : []).map(id => identifyTab(id)));
      if (!tabs.length || tabs.some(tab => !isInjectablePage(tab.url))) return { action: blocked('The selected tabs cannot be packaged.') };
      return {
        action: manual(`Package ${tabs.map(tab => tab.label).join(', ')} as ${approvalLabel(String(args.name))}.zip`, 'vfs.write'),
        revalidate: async () => { await Promise.all(tabs.map(tab => tab.check())); },
      };
    }
    default: {
      const label = name.startsWith('mcp__') && tool ? tool.label : name;
      return { action: manual(`Run ${approvalLabel(label)}`, ...(name.startsWith('mcp__') ? ['MCP', ...(Object.keys(args).length ? ['Tool arguments'] : [])] : [])) };
    }
  }

  if (name === tools.TOOL_TAB) return { action: manual('Manage browser tabs', 'chrome.tabs') };
  const tab = await identifyTab(args.tabId, args.frameId);
  if ([tools.TOOL_INTERACT, tools.TOOL_EXECUTE_JS].some(tool => tool === name) && !isInjectablePage(tab.url)) {
    return { action: blocked('The selected page is outside the browser tool boundary.') };
  }
  if ((name === tools.TOOL_EXECUTE_JS || name === tools.TOOL_READ_PAGE ||
    (name === tools.TOOL_INTERACT && args.action !== 'wait_navigation')) && !tab.documentId) {
    return { action: blocked('The browser cannot bind this operation to the selected document.') };
  }
  if (name === tools.TOOL_PDF) {
    if (!tab.url) return { action: blocked('The PDF tab has no accessible URL.') };
    await assertFileAccess(tab.url);
  }
  const verb = name === tools.TOOL_PDF ? 'Fetch PDF from'
    : name === tools.TOOL_SCREENSHOT ? 'Capture'
    : name === tools.TOOL_READ_PAGE ? 'Read'
    : name === tools.TOOL_EXECUTE_JS ? 'Run JavaScript on'
    : args.action === 'sequence' ? 'Perform an interaction sequence on'
    : args.action === 'type' ? 'Enter text on'
    : args.action === 'click' ? 'Click on'
    : 'Interact with';
  const path = typeof args.outputPath === 'string' && args.outputPath ? args.outputPath : undefined;
  if (path && (path.includes('\0') || isProtectedVfsRoot(path))) return { action: blocked('The VFS target is protected.') };
  const output = path ? await identifyVfsPath(path) : undefined;
  const action = manual(`${verb} ${tab.label}${path ? ` and save to ${pathTarget(path)}` : ''}`,
    ...(name === tools.TOOL_PDF ? ['bgFetch'] : name === tools.TOOL_READ_PAGE ? [] : ['page.executeJs']),
    ...(path ? ['vfs.write'] : []));
  return { action, documentId: tab.documentId, revalidate: async () => {
    await tab.check();
    await output?.check();
  } };
}

export { bindToolApproval, checkVfsPath, identifyVfsPath, chromeAction, classifyToolCall, consumeToolApproval, httpMethod, identifyTab, manual, registerSearchDestinations, scriptApprovalPermissions };
