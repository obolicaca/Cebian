import quickjsWasmUrl from '@jitl/quickjs-wasmfile-release-sync/wasm?url';
import {
  CODE_TIMEOUT_MS, MAX_CODE_ARGS, MAX_PROJECT_CAPABILITY_BYTES, codeLanguage, resolveProjectPath,
  type CodeReply, type CodeRun, type CodeRunRequest, type StagedProjectFile,
} from '@/lib/tools/code-project-protocol';
import { takeProjectFiles } from '@/lib/persistence/code-project-files';

const activeRuns = new Map<string, () => void>();
const skillFrames = new Map<string, Window>();
const MAX_CHILD_RUNS = 8;
const MAX_CALL_DEPTH = 3;
let quickjsWasm: Promise<ArrayBuffer> | undefined;

function loadQuickJS() {
  return quickjsWasm ??= fetch(quickjsWasmUrl).then(response => {
    if (!response.ok) throw new Error('Bundled JavaScript runtime is unavailable');
    return response.arrayBuffer();
  }).catch(error => {
    quickjsWasm = undefined;
    throw error;
  });
}

export function cancelCodeProject(id: string): void {
  activeRuns.get(id)?.();
}

export function deliverProjectSkillResponse(message: { type: string; [key: string]: unknown }): boolean {
  if (typeof message.id !== 'string') return false;
  const frame = skillFrames.get(message.id);
  if (!frame || !message.type.endsWith('_result')) return false;
  const overLimit = (JSON.stringify(message.result)?.length ?? 0) > MAX_PROJECT_CAPABILITY_BYTES * 2;
  const result = overLimit ? { error: 'Skill capability response exceeds the byte limit' } :
    { result: message.result, error: message.error };
  frame.postMessage({ type: 'code:capability-result', callId: message.callId, result }, '*');
  return true;
}

async function relaySkillCapability(id: string, message: { kind: string; callId: string; payload: Record<string, unknown> }) {
  const { kind, callId, payload } = message;
  const base = { id, callId };
  switch (kind) {
    case 'chrome':
      return chrome.runtime.sendMessage({ ...base, type: 'sandbox:chrome_call', namespace: payload.namespace,
        method: payload.method, args: payload.args });
    case 'page':
      return chrome.runtime.sendMessage({ ...base, type: 'sandbox:page_exec', code: payload.code });
    case 'vfs':
      return chrome.runtime.sendMessage({ ...base, type: 'sandbox:vfs_call', method: payload.method, args: payload.args });
    case 'fetch':
      return chrome.runtime.sendMessage({ ...base, type: 'sandbox:bg_fetch', url: payload.url, init: payload.init });
    default:
      throw new Error('Unknown Skill capability');
  }
}

export function runCodeProject(request: CodeRunRequest): Promise<CodeReply> {
  if (activeRuns.has(request.id)) return Promise.resolve({ error: 'Duplicate code run' });

  return new Promise(resolve => {
    const pending = new Set<(error: string) => void>();
    let childCount = 0;
    let closed = false;
    let files: StagedProjectFile[] | undefined;
    const finish = (result: CodeReply) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      activeRuns.delete(request.id);
      skillFrames.delete(request.id);
      for (const stop of pending) stop('Code execution ended');
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: 'Code execution timed out' }), CODE_TIMEOUT_MS);
    activeRuns.set(request.id, () => finish({ error: 'Code execution cancelled' }));

    function runFrame(input: CodeRun, chain: string[]): Promise<CodeReply> {
      return new Promise(resolveFrame => {
        const frame = document.createElement('iframe');
        const skill = chain.length === 1 && input.language === 'javascript' ? request.skill : undefined;
        let finished = false;
        const reply = (result: CodeReply) => {
          if (finished) return;
          finished = true;
          pending.delete(stop);
          window.removeEventListener('message', receive);
          frame.remove();
          resolveFrame(result);
        };
        const stop = (error: string) => reply({ error });
        const receive = (event: MessageEvent) => {
          if (event.origin !== 'null' || event.source !== frame.contentWindow) return;
          const message = event.data;
          if (message?.type === 'code:result') {
            const data = message.result;
            if (typeof data?.error === 'string') stop(data.error.slice(0, 8192));
            else if (typeof data?.resultJson === 'string' && data.resultJson.length <= 32768 &&
              typeof data.stdout === 'string' && data.stdout.length <= 8192 &&
              typeof data.stderr === 'string' && data.stderr.length <= 8192) reply(data);
            else stop('Invalid execution result');
          } else if (message?.type === 'code:invoke' && typeof message.callId === 'string') {
            void invoke(input, chain, message).then(result => {
              frame.contentWindow?.postMessage({ type: 'code:invoke-result', callId: message.callId, result }, '*');
            });
          } else if (message?.type === 'code:capability' && typeof message.callId === 'string') {
            const relay = skill && message.payload && typeof message.payload === 'object'
              ? relaySkillCapability(request.id, message)
              : Promise.reject(new Error('Skill capability was not authorised'));
            void relay.catch(error => frame.contentWindow?.postMessage({
              type: 'code:capability-result', callId: message.callId, result: { error: String(error) },
            }, '*'));
          }
        };
        pending.add(stop);
        window.addEventListener('message', receive);
        frame.hidden = true;
        frame.sandbox.add('allow-scripts');
        frame.src = chrome.runtime.getURL('python-run.html');
        frame.onload = () => {
          const wasm = input.language === 'javascript' ? loadQuickJS() : Promise.resolve(undefined);
          void wasm.then(binary => {
            if (!finished && frame.contentWindow) {
              if (skill) skillFrames.set(request.id, frame.contentWindow);
              frame.contentWindow.postMessage({ type: 'code:run', ...input, skill, wasm: binary }, '*');
            }
          }).catch(error => stop(String(error)));
        };
        document.body.append(frame);
      });
    }

    async function invoke(
      parent: CodeRun, chain: string[], message: { entry?: unknown; argsJson?: unknown },
    ): Promise<CodeReply> {
      try {
        if (!request.mixed || !files || closed) throw new Error('Cross-language execution was not authorised');
        if (++childCount > MAX_CHILD_RUNS || chain.length >= MAX_CALL_DEPTH) {
          throw new Error('Cross-language call limit exceeded');
        }
        if (typeof message.entry !== 'string' || typeof message.argsJson !== 'string' ||
          message.argsJson.length > MAX_CODE_ARGS) throw new Error('Invalid cross-language arguments');
        const entry = resolveProjectPath(message.entry);
        const language = codeLanguage(entry);
        if (!language || language === parent.language || !files.some(file => file.path === entry)) {
          throw new Error(`Cross-language entry not found: ${entry}`);
        }
        if (chain.includes(entry)) throw new Error(`Circular cross-language call: ${entry}`);
        return await runFrame({ entry, language, argsJson: message.argsJson, files }, [...chain, entry]);
      } catch (error) {
        return { error: String(error) };
      }
    }

    const { language, entry, argsJson, code } = request;
    const staged = request.hasProjectFiles ? takeProjectFiles(request.id) : Promise.resolve(undefined);
    void staged.then(projectFiles => {
      if (closed) return;
      files = projectFiles;
      return runFrame({ language, entry, argsJson, code, files }, [entry]).then(finish);
    }).catch(error => finish({ error: String(error) }));
  });
}
