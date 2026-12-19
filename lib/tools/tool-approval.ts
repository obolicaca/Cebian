import type { AuthorizeAction } from '@/lib/agent/tool-permissions';
import type { AgentTool, BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { getRawUserText } from '@/lib/agent/message-helpers';
import { approvalLabel, approvalOrigin, type ApprovalAction, type ApprovalPolicy } from '@/lib/agent/approval-policy';
import { vfs } from '@/lib/persistence/vfs';
import { isSystemVfsPath, isWorkspacePathForSession, normalizePath } from '@/lib/persistence/vfs-paths';
import { assertFileAccess } from '@/lib/browser/file-access';
import { isInjectablePage } from '@/lib/browser/tab-actions';
import { isChromeCallAllowed } from './chrome-api-whitelist';
import { bindReloadTarget, boundPage } from './page-target';
import { grantsPageExec, parsePermission } from './permissions';
import * as tools from './names';
import { bindDraftBatch } from './draft-task';
import { t } from '@/lib/i18n';

const ordinary = { kind: 'ordinary', title: '', permissions: [] } as const;
const blocked = (reason: string): ApprovalAction => ({ kind: 'blocked', reason });
const manual = (title: string, ...permissions: string[]) => ({ kind: 'manual' as const, title, permissions });
const browserAction = (title: string, ...permissions: string[]) => ({ kind: 'browserNetwork' as const, title, permissions });
const pageScriptAction = (title: string, ...permissions: string[]) => ({ kind: 'browserNetwork' as const, title, permissions });
/** 工作区以外的写入：「总是允许」按同一类事在本会话内复用。 */
const OUTSIDE_WRITE_SCOPE = ['outside-write'] as const;
const outsideWrite = (title: string, ...permissions: string[]): ApprovalAction =>
  ({ kind: 'manual', title, permissions, conversationScope: OUTSIDE_WRITE_SCOPE });

interface ToolApproval {
  action: ApprovalAction;
  revalidate?: () => Promise<void>;
  documentId?: string;
  anonymousDownload?: boolean;
  chromeTarget?: Awaited<ReturnType<typeof identifyImplicitChromeTarget>>;
}

// pi-agent-core 在 preflight 和 execute 间传递同一个已校验参数对象。
interface BoundToolApproval {
  callId: string;
  signature: string;
  check?: () => Promise<void>;
  documentId?: string;
  anonymousDownload?: boolean;
  chromeTarget?: ToolApproval['chromeTarget'];
  authorize: AuthorizeAction;
  signal?: AbortSignal;
}

const approved = new WeakMap<object, BoundToolApproval | 'used'>();

function bindToolApproval(
  callId: string, args: unknown, authorize: AuthorizeAction,
  { action, revalidate, documentId, anonymousDownload, chromeTarget }: ToolApproval, signal?: AbortSignal,
): void {
  if (args && typeof args === 'object') {
    approved.set(args, { callId, signature: JSON.stringify(args), check: revalidate, documentId,
      anonymousDownload: anonymousDownload ?? false, chromeTarget, authorize, signal });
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

interface SearchDestination {
  origin: string;
  builtinOrigin: boolean;
  template: string;
}

const searchDestinations = new WeakMap<AgentTool<any>, (args: unknown) => SearchDestination[]>();
const mcpApprovalScopes = new WeakMap<AgentTool<any>, readonly unknown[]>();

function registerSearchDestinations(tool: AgentTool<any>, destinations: (args: unknown) => SearchDestination[]): void {
  searchDestinations.set(tool, destinations);
}

function registerMcpApprovalScope(tool: AgentTool<any>, scope: readonly unknown[]): void {
  mcpApprovalScopes.set(tool, scope);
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

function assertValidMove(source: string, destination: string): void {
  const from = normalizePath(source);
  const to = normalizePath(destination);
  if (from === '/' || to === from || to.startsWith(from + '/')) {
    throw new Error('Cannot move a path into itself or one of its descendants.');
  }
}

function isRoutinePageInteraction(args: Record<string, unknown>): boolean {
  const routine = (action: unknown) =>
    ['hover', 'focus', 'scroll', 'wait', 'wait_hidden', 'wait_navigation'].includes(String(action));
  return args.action === 'sequence'
    ? Array.isArray(args.steps) && args.steps.every(step => routine(fields(step).action))
    : routine(args.action);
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
    identity: stat && [stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size, stat.isDirectory()],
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
  return { url: frame?.url ?? tab.url, topUrl: tab.url, documentId: frame?.documentId, pendingUrl: tab.pendingUrl };
}

async function identifyTab(tabId: unknown, frameId?: unknown) {
  const { url, topUrl, documentId, pendingUrl } = await tabTarget(tabId, frameId);
  return {
    url,
    topUrl,
    documentId,
    label: `tab ${tabId}${typeof frameId === 'number' ? `, frame ${frameId}` : ''} (${approvalOrigin(url)})`,
    async check() {
      const current = await tabTarget(tabId, frameId);
      if (current.url !== url || current.topUrl !== topUrl ||
        current.documentId !== documentId || current.pendingUrl !== pendingUrl) {
        throw new Error('The page changed after approval. Request permission again.');
      }
    },
  };
}

let tabGrantSession: Promise<string> | undefined;

function getTabGrantSession(): Promise<string> {
  return tabGrantSession ??= (async () => {
    const id = crypto.randomUUID();
    const storage = chrome.storage?.session;
    if (!storage) return id;
    const key = 'approvalTabSession';
    const previous = (await storage.get(key))[key];
    if (typeof previous === 'string') return previous;
    await storage.set({ [key]: id });
    return id;
  })().catch(() => crypto.randomUUID());
}

async function pageScope(tab: Awaited<ReturnType<typeof identifyTab>>, tabId: unknown, frameId: unknown = 0) {
  if (!isInjectablePage(tab.topUrl) || !isInjectablePage(tab.url)) return undefined;
  return [await getTabGrantSession(), String(tabId), String(frameId ?? 0), approvalOrigin(tab.topUrl), approvalOrigin(tab.url)];
}

async function reloadGrant(tab: Awaited<ReturnType<typeof identifyTab>>, tabId: unknown) {
  return { conversationFamily: 'page-interaction' as const, conversationScope: await pageScope(tab, tabId) };
}

async function identifySkillPageDocument(tabId: number | undefined, permissions: string[]): Promise<string | undefined> {
  if (tabId == null || !grantsPageExec(permissions)) return;
  // A missing document blocks page execution, but the Skill may do unrelated work.
  const tab = await identifyTab(tabId).catch(() => undefined);
  if (tab && isInjectablePage(tab.url)) return tab.documentId;
}

async function identifyImplicitChromeTarget(namespace: string, method: string, args: unknown) {
  const list = Array.isArray(args) ? args : [];
  const [first, second] = list;
  if (namespace === 'sessions' && method === 'restore' && first == null) {
    const [session] = await chrome.sessions.getRecentlyClosed({ maxResults: 1 });
    const id = session?.tab?.sessionId ?? session?.window?.sessionId;
    if (!id) throw new Error('The recently closed session is unavailable.');
    return {
      label: session.tab ? approvalOrigin(session.tab.url) : 'recently closed window',
      scope: [id],
      args: [id],
      recheckResult: false,
    };
  }
  if (namespace !== 'tabs') return;
  const capture = method === 'captureVisibleTab';
  if (!capture && (!['update', 'reload'].includes(method) || typeof first === 'number')) return;
  const window = capture && typeof first === 'number' && first >= 0 ? { windowId: first } : { currentWindow: true };
  const [active] = await chrome.tabs.query({ ...window, active: true });
  const id = active?.id;
  if (id === undefined) throw new Error('The active tab is unavailable.');
  const tab = await identifyTab(id);
  const options = first == null || typeof first === 'number' ? second : first;
  return {
    label: tab.label,
    documentId: tab.documentId,
    scope: [id, active.windowId, tab.url, tab.documentId],
    args: [capture ? active.windowId : id, ...(options === undefined ? [] : [options])],
    recheckResult: capture,
    async check() {
      await tab.check();
      if (capture) {
        const [current] = await chrome.tabs.query({ windowId: active.windowId, active: true });
        if (current?.id !== id) throw new Error('The active tab changed after approval.');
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
  // 「总是允许」按浏览器能力（如 Cookie、历史记录、书签）分别记住，不与其他未细分的操作混用。
  return { ...manual(`Call chrome.${namespace}.${method}${target}`, `chrome.${namespace}`), conversationScope: ['chrome', namespace] };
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

function scriptApprovalKind(language: 'Python' | 'JavaScript', capabilities: string[], mixed: boolean) {
  if (capabilities.length === 0) return 'offlineScript';
  if (language === 'JavaScript' && !mixed && capabilities.every(permission => {
    const kind = parsePermission(permission)?.kind;
    return kind === 'pageExecuteJs' || kind === 'vfsRead' || kind === 'vfsWrite';
  })) {
    return 'browserNetwork';
  }
  return 'manual';
}

/** 仅使用侧栏最近一条独立文本请求。带附件、模板、引用等混合来源的信封不参与自动放行。 */
function isExplicitPublicDownload(context: BeforeToolCallContext, url: string): boolean {
  const user = context.context.messages.findLast(message => message.role === 'user');
  if (user?.role !== 'user' || (Array.isArray(user.content) &&
    (user.content.length !== 1 || user.content[0]?.type !== 'text'))) return false;
  const envelope = getRawUserText(user);
  const match = /^<reminder-instructions>\n<\/reminder-instructions>\n\n<context>\n(?:(?!<\/?(?:context|user-request)\b)[\s\S])*<\/context>\n\n<user-request>\n(?:download|\u4e0b\u8f7d)[ \t]+(https:\/\/[^\s<>]+)\n<\/user-request>$/iu.exec(envelope);
  return match?.[1] === url;
}

async function classifyToolCall(context: BeforeToolCallContext, sessionId?: string, policy?: ApprovalPolicy): Promise<ToolApproval> {
  const { name } = context.toolCall;
  const tool = context.context.tools?.find(tool => tool.name === name);
  const args = fields(context.args);
  switch (name) {
    case 'request_mcp_connection':
      return { action: manual(t('settings.mcp.qwennote.approvalTitle'), t('settings.mcp.qwennote.approvalScope')) };
    case tools.TOOL_DRAFT_TASK:
      bindDraftBatch(context);
      return { action: { ...ordinary, permissions: [] } };
    case tools.TOOL_ASK_USER:
    case tools.TOOL_FS_READ_FILE:
    case tools.TOOL_FS_LIST:
    case tools.TOOL_FS_SEARCH:
      return { action: { ...ordinary, permissions: [] } };
    case tools.TOOL_FS_CREATE_FILE:
    case tools.TOOL_FS_CREATE_OFFICE:
    case tools.TOOL_FS_EDIT_FILE:
    case tools.TOOL_FS_MKDIR:
    case tools.TOOL_FS_DELETE:
    case tools.TOOL_FS_RENAME:
    case tools.TOOL_FS_SAVE_URL: {
      const path = name === tools.TOOL_FS_SAVE_URL ? args.dest
        : name === tools.TOOL_FS_RENAME ? args.old_path : args.path;
      const paths = name === tools.TOOL_FS_RENAME ? [path, args.new_path] : [path];
      if (paths.some(p => typeof p !== 'string' || !p || p.includes('\0') || isSystemVfsPath(p))) {
        return { action: blocked('The VFS target is invalid or a protected system directory.') };
      }
      const target = path as string;
      if (name === tools.TOOL_FS_RENAME) assertValidMove(target, paths[1] as string);
      const [targetPath, ...otherPaths] = await Promise.all(paths.map(p => identifyVfsPath(p as string)));
      const check = async () => {
        await targetPath.check();
        for (const otherPath of otherPaths) await otherPath.check();
      };
      const workspace = isWorkspacePathForSession(target, sessionId);
      let action: ApprovalAction;
      switch (name) {
        case tools.TOOL_FS_CREATE_FILE:
        case tools.TOOL_FS_CREATE_OFFICE: {
          if (targetPath.stat && name === tools.TOOL_FS_CREATE_FILE) return { action: blocked('The file already exists.') };
          // 覆盖已有文件等同删除：「帮我批准」下也要询问。
          action = targetPath.stat
            ? { kind: 'delete', title: `Overwrite ${pathTarget(path)}`, permissions: ['vfs.write'] }
            : workspace
              ? { kind: 'workspaceEdit', title: `Create ${pathTarget(path)}`, permissions: ['vfs.write'] }
              : outsideWrite(`Create ${pathTarget(path)}`, 'vfs.write');
          break;
        }
        case tools.TOOL_FS_EDIT_FILE:
          action = workspace && targetPath.stat?.isFile()
            ? { kind: 'workspaceEdit', title: `Edit ${pathTarget(path)}`, permissions: ['vfs.write'] }
            : outsideWrite(`Edit ${pathTarget(path)}`, 'vfs.write');
          break;
        case tools.TOOL_FS_DELETE:
          action = { kind: 'delete', title: `Delete ${pathTarget(path)}`, permissions: ['vfs.write'],
            grantScope: [args, targetPath.identity] };
          break;
        case tools.TOOL_FS_RENAME: {
          const title = `Move ${pathTarget(path)} to ${pathTarget(args.new_path)}`;
          // 覆盖已有目标等同删除；工作区内移动归工作区写入；否则归工作区以外写入。
          action = otherPaths[0].stat
            ? { kind: 'delete', title, permissions: ['vfs.write'] }
            : workspace && targetPath.stat && isWorkspacePathForSession(paths[1] as string, sessionId)
              ? { kind: 'workspaceEdit', title, permissions: ['vfs.write'] }
              : outsideWrite(title, 'vfs.write');
          break;
        }
        case tools.TOOL_FS_SAVE_URL: {
          if (!isHttpUrl(args.url)) return { action: blocked('Downloads require an HTTP(S) URL.') };
          const write = targetPath.stat?.isFile() ? 'overwrite' : 'save to';
          const init = fields(args.init);
          const url = new URL(args.url);
          const directory = target.endsWith('/');
          const anonymousDownload = workspace && (directory ? !targetPath.stat || targetPath.stat.isDirectory() : !targetPath.stat) &&
            fields(args.save).overwrite !== true &&
            url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
            Object.keys(init).every(key => ['method', 'credentials', 'redirect', 'referrerPolicy'].includes(key)) &&
            (init.method === undefined || init.method === 'GET') &&
            (init.credentials === undefined || init.credentials === 'omit') &&
            (init.redirect === undefined || init.redirect === 'error') &&
            (init.referrerPolicy === undefined || init.referrerPolicy === 'no-referrer') &&
            isExplicitPublicDownload(context, args.url);
          const publicRfc = !directory && /^https:\/\/www\.rfc-editor\.org\/rfc\/rfc[1-9][0-9]*\.(?:txt|html|pdf)$/u.test(args.url);
          if (anonymousDownload && (publicRfc || policy === 'full')) {
            return {
              action: {
                kind: 'publicRequest',
                title: `Download from ${approvalOrigin(args.url)} to ${pathTarget(path)}`,
                permissions: ['bgFetch', 'vfs.write'],
                conversationScope: ['network', approvalOrigin(args.url)],
              },
              anonymousDownload,
              revalidate: check,
            };
          }
          // 联网下载：「总是允许」按同一网站复用，不论存到哪个文件。
          action = {
            // 覆盖已有文件等同删除：「帮我批准」下也要询问。
            kind: write === 'overwrite' ? 'delete' : 'publicRequest',
            title: `${httpMethod(init.method ?? 'GET')} ${approvalOrigin(args.url)} and ${write} ${pathTarget(path)}`,
            permissions: ['bgFetch', 'vfs.write',
              ...(init.body !== undefined ? ['Request body'] : []),
              ...(init.headers !== undefined ? ['Request headers'] : []),
              ...(init.credentials === 'include' ? ['Browser credentials'] : [])],
            conversationScope: ['network', approvalOrigin(args.url)],
          };
          return { action, anonymousDownload: false, revalidate: check };
        }
        default:
          action = workspace
            ? { kind: 'workspaceEdit', title: `Create directory ${pathTarget(path)}`, permissions: ['vfs.write'] }
            : outsideWrite(`Create directory ${pathTarget(path)}`, 'vfs.write');
      }
      return { action, revalidate: check };
    }
    case tools.TOOL_TAB:
      if (args.action === 'open') {
        if (!isHttpUrl(args.url)) return { action: blocked('Tabs can only be opened at HTTP(S) URLs.') };
        return { action: args.active === true
          ? { ...browserAction(`Open foreground tab at ${approvalOrigin(args.url)}`, 'chrome.tabs'),
            conversationFamily: 'page-interaction', conversationScope: ['foreground-open', approvalOrigin(args.url)] }
          : { ...ordinary, permissions: [] } };
      }
      if (args.action === 'list_frames') return { action: { ...ordinary, permissions: [] } };
      if (args.action === 'switch' || args.action === 'close' || args.action === 'reload') {
        const tab = await identifyTab(args.tabId);
        return { action: { ...browserAction(`${args.action} ${tab.label}`, 'chrome.tabs'), grantScope: [args, tab.url],
          ...(args.action === 'reload' ? await reloadGrant(tab, args.tabId) : {}) }, documentId: tab.documentId, revalidate: tab.check };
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
    case tools.TOOL_CHROME_API: {
      const action = chromeAction(String(args.namespace), String(args.method), args.args);
      const apiArgs = Array.isArray(args.args) ? args.args : [];
      const properties = apiArgs.length === 1 ? apiArgs[0]
        : args.method === 'update' && apiArgs.length === 2 && typeof apiArgs[0] === 'number' ? apiArgs[1] : undefined;
      const tabUrl = fields(properties).url;
      const webTab = properties && typeof properties === 'object' && !Array.isArray(properties) &&
        (tabUrl === undefined || tabUrl === 'about:blank' || isHttpUrl(tabUrl));
      if (action.kind === 'manual' && args.namespace === 'tabs' && args.method === 'create' &&
        webTab && isHttpUrl(tabUrl) && fields(properties).active !== false &&
        Object.keys(fields(properties)).every(key => key === 'url' || key === 'active')) {
        return { action: { ...action, kind: 'browserNetwork', conversationFamily: 'page-interaction',
          conversationScope: ['foreground-open', approvalOrigin(tabUrl)] } };
      }
      const targetedTab = (args.method === 'remove' && apiArgs.length === 1) ||
        (args.method === 'reload' && (apiArgs.length === 1 || apiArgs.length === 2));
      if (action.kind === 'manual' && args.namespace === 'tabs' && targetedTab && typeof apiArgs[0] === 'number') {
        const tab = await identifyTab(apiArgs[0]);
        return { action: { ...action, kind: 'browserNetwork', grantScope: [args, tab.url],
          ...(args.method === 'reload' ? await reloadGrant(tab, apiArgs[0]) : {}) }, documentId: tab.documentId, revalidate: tab.check };
      }
      const routineTab = args.namespace === 'tabs' &&
        (['duplicate', 'move', 'group', 'ungroup'].includes(String(args.method)) ||
          ((args.method === 'create' || args.method === 'update') && webTab));
      const routineRead =
        (args.namespace === 'bookmarks' && ['getTree', 'getChildren', 'get', 'search'].includes(String(args.method))) ||
        (args.namespace === 'alarms' && ['get', 'getAll'].includes(String(args.method))) ||
        (args.namespace === 'notifications' && args.method === 'getPermissionLevel');
      if (action.kind !== 'manual') return { action };
      const classified = { ...action, kind: routineTab || routineRead ? 'browserNetwork' as const : 'manual' as const };
      const target = await identifyImplicitChromeTarget(String(args.namespace), String(args.method), apiArgs);
      if (!target) return { action: classified };
      if (args.namespace === 'tabs' && args.method === 'reload' && typeof target.args[0] === 'number') {
        bindReloadTarget(args, target.args[0]);
      }
      return {
        action: { ...classified, title: `${classified.title} on ${target.label}`, grantScope: [args, target.scope] },
        revalidate: target.check,
        documentId: target.documentId,
        chromeTarget: target,
      };
    }
    case tools.TOOL_WEB_SEARCH: {
      const destinations = tool && searchDestinations.get(tool)?.(context.args);
      if (!destinations?.length) return { action: blocked('No enabled search engine supports redirect-constrained search.') };
      const overriddenOrigins = [...new Set(destinations.filter(destination => !destination.builtinOrigin).map(destination => destination.origin))];
      if (overriddenOrigins.length) return {
        action: { ...browserAction(`Send search terms to ${overriddenOrigins.join(', ')}`, 'bgFetch'),
          grantScope: [args, destinations.map(({ origin, template }) => [origin, template])],
          conversationScope: destinations.map(({ origin, template }) => JSON.stringify([origin, template])).sort() },
      };
      return { action: { ...ordinary, permissions: [] } };
    }
    case 'package_browser_tabs': {
      const tabs = await Promise.all((Array.isArray(args.tabIds) ? args.tabIds : []).map(id => identifyTab(id)));
      if (!tabs.length || tabs.some(tab => !isInjectablePage(tab.url))) return { action: blocked('The selected tabs cannot be packaged.') };
      return {
        action: {
          ...browserAction(`Package ${tabs.map(tab => tab.label).join(', ')} as ${approvalLabel(String(args.name))}.zip`, 'vfs.write'),
          grantScope: [args, tabs.map(tab => tab.url)],
        },
        revalidate: async () => { await Promise.all(tabs.map(tab => tab.check())); },
      };
    }
    default: {
      const label = name.startsWith('mcp__') && tool ? tool.label : name;
      const action = manual(`Run ${approvalLabel(label)}`, ...(name.startsWith('mcp__') ? ['MCP', ...(Object.keys(args).length ? ['Tool arguments'] : [])] : []));
      const scope = tool && mcpApprovalScopes.get(tool);
      // 「总是允许」按同一个外部服务复用（服务配置变更后自动失效）。
      return { action: scope ? { ...action, grantScope: [args, scope], conversationScope: ['external', JSON.stringify(scope.slice(0, 4))] } : action, documentId: boundPage(tool)?.documentId };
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
  if (path && (path.includes('\0') || isSystemVfsPath(path))) return { action: blocked('The VFS target is a protected system directory.') };
  const output = path ? await identifyVfsPath(path) : undefined;
  const requireWriteApproval = path && (!isWorkspacePathForSession(path, sessionId) || output?.stat);
  const requirePageApproval = name === tools.TOOL_INTERACT && !isRoutinePageInteraction(args);
  const classify = requireWriteApproval || requirePageApproval ? manual
    : name === tools.TOOL_EXECUTE_JS && !path ? pageScriptAction : browserAction;
  const action = output?.stat
    // 输出覆盖已有文件等同删除：「帮我批准」下也要询问。
    ? { kind: 'delete' as const, title: `${verb} ${tab.label} and overwrite ${pathTarget(path)}`, permissions: [
      ...(name === tools.TOOL_PDF ? ['bgFetch'] : name === tools.TOOL_READ_PAGE ? [] : ['page.executeJs']), 'vfs.write'] }
    : classify(
    `${verb} ${tab.label}${path ? ` and save to ${pathTarget(path)}` : ''}`,
    ...(name === tools.TOOL_PDF ? ['bgFetch'] : name === tools.TOOL_READ_PAGE ? [] : ['page.executeJs']),
    ...(path ? ['vfs.write'] : []));
  const perTabScope = name === tools.TOOL_INTERACT || name === tools.TOOL_SCREENSHOT;
  const conversationScope = perTabScope && !path ? await pageScope(tab, args.tabId, args.frameId) : undefined;
  return { action: { ...action, grantScope: [args, tab.url, !!output?.stat], conversationScope,
    conversationFamily: name === tools.TOOL_INTERACT ? 'page-interaction' : undefined }, documentId: tab.documentId, revalidate: async () => {
    await tab.check();
    await output?.check();
  } };
}

export { assertValidMove, bindToolApproval, browserAction, checkVfsPath, identifyVfsPath, chromeAction, classifyToolCall, consumeToolApproval, httpMethod, identifyImplicitChromeTarget, identifySkillPageDocument, identifyTab, manual, pageScriptAction, registerMcpApprovalScope, registerSearchDestinations, scriptApprovalKind, scriptApprovalPermissions };
