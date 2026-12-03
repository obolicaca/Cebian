import variant from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSDeferredPromise } from 'quickjs-emscripten-core';
import { parse } from 'es-module-lexer/js';
import { parse as parseCommonJS } from 'cjs-module-lexer';
import { MAX_PROJECT_CAPABILITY_BYTES, resolveProjectPath, type CodeReply, type CodeRun } from '@/lib/tools/code-project-protocol';
import bootstrap from './javascript-project.js?raw';

declare const FileReaderSync: new () => { readAsArrayBuffer(blob: Blob): ArrayBuffer };

type WorkerRequest = CodeRun & { wasm: ArrayBuffer; skill?: { permissions: string[]; vfsRoot: string | null } };
type BridgeReply = { type: 'code:invoke-result' | 'code:capability-result'; callId: string; result: CodeReply | unknown };

const pending = new Map<string, QuickJSDeferredPromise>();
let serial = 0;
let settleBridge: ((response: BridgeReply) => void) | undefined;

function reply(result: CodeReply) {
  self.postMessage(result);
}

function dirname(path: string) {
  const cut = path.lastIndexOf('/');
  return cut === -1 ? '' : path.slice(0, cut);
}

async function run(request: WorkerRequest) {
  const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant, {
    wasmBinary: request.wasm,
    wasmLocation: 'runtime.wasm',
  }));
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(64 * 1024 * 1024);
  runtime.setMaxStackSize(1024 * 1024);
  const context = runtime.newContext();
  const project = new Map(request.files?.map(file => [file.path, file.data]));
  const stdout: string[] = [];
  const stderr: string[] = [];
  const decoder = new TextDecoder();
  const reader = new FileReaderSync();
  const fileBytes = (path: string) => {
    const data = project.get(path);
    if (data === undefined) throw new Error(`Project file not found: ${path}`);
    return new Uint8Array(reader.readAsArrayBuffer(data));
  };
  const source = (path: string) => path === request.entry && request.code !== undefined
    ? request.code
    : decoder.decode(fileBytes(path));

  function moduleType(path: string): 'esm' | 'commonjs' | 'json' {
    if (path.endsWith('.json')) return 'json';
    if (path.endsWith('.mjs')) return 'esm';
    if (path.endsWith('.cjs')) return 'commonjs';
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      const manifest = dir ? dir + '/package.json' : 'package.json';
      if (project.has(manifest)) {
        const type = (JSON.parse(source(manifest)) as { type?: string }).type;
        if (type === 'module') return 'esm';
        if (type === 'commonjs') return 'commonjs';
        break;
      }
      if (!dir) break;
    }
    return parse(source(path))[3] ? 'esm' : 'commonjs';
  }

  function resolveModule(from: string, specifier: string): string {
    if (['fs', 'fs/promises', 'node:fs', 'node:fs/promises'].includes(specifier)) {
      return specifier.replace(/^node:/, '');
    }
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
      throw new Error(`Unsupported module "${specifier}" in ${from}`);
    }
    const path = resolveProjectPath(specifier, dirname(from));
    const match = [path, path + '.js', path + '.mjs', path + '.cjs', path + '.json',
      path + '/index.js', path + '/index.mjs', path + '/index.cjs'].find(candidate => project.has(candidate));
    if (!match) throw new Error(`Module "${specifier}" not found in ${from}`);
    return match;
  }

  function moduleSource(path: string) {
    let code = source(path);
    const url = 'file:///project/' + path.split('/').map(encodeURIComponent).join('/');
    // QuickJS 的自定义模块加载器不会自动填充 import.meta.url。
    for (const item of parse(code)[0].filter(item => item.d === -2).reverse()) {
      code = code.slice(0, item.s) + `({url: ${JSON.stringify(url)}})` + code.slice(item.e);
    }
    return code;
  }

  runtime.setModuleLoader(name => {
    const path = name.replace(/^\/project\//u, '');
    if (path === 'fs' || path === 'fs/promises') {
      const target = path === 'fs' ? 'globalThis.fs' : 'globalThis.fs.promises';
      return `const api = ${target}; export default api; export const readFile = api.readFile, readFileSync = api.readFileSync, promises = api.promises;`;
    }
    const type = moduleType(path);
    if (type === 'esm') return moduleSource(path);
    const named = type === 'commonjs' ? parseCommonJS(source(path)).exports : [];
    const bindings = named.filter(name => name !== 'default').map((name, index) =>
      `const binding${index} = value[${JSON.stringify(name)}]; export { binding${index} as ${JSON.stringify(name)} };`);
    return `const value = globalThis.__cebianLoadCommonJS(${JSON.stringify(path)}); export default value; ${bindings.join('\n')}`;
  }, (from, specifier) => {
    if (from === '<entry>' && specifier === '/project/' + request.entry) return specifier;
    const path = resolveModule(from.replace(/^\/project\//u, ''), specifier);
    return path === 'fs' || path === 'fs/promises' ? path : '/project/' + path;
  });

  function globals(name: string, value: ReturnType<typeof context.newString>) {
    context.setProp(context.global, name, value);
    value.dispose();
  }

  function hostFunction(name: string, fn: Parameters<typeof context.newFunction>[1]) {
    globals(name, context.newFunction(name, fn));
  }

  function output(buffer: string[], line: string) {
    const left = 8192 - buffer.reduce((total, chunk) => total + chunk.length, 0);
    if (left > 0) buffer.push((line + '\n').slice(0, left));
  }

  function jobs() {
    const state = runtime.executePendingJobs();
    if (state.error) {
      const details = context.dump(state.error);
      state.error.dispose();
      throw new Error(JSON.stringify(details));
    }
  }

  function requestHost(type: 'code:invoke' | 'code:capability', value: object) {
    if (pending.size >= 8) throw new Error('Too many pending project calls');
    const callId = String(++serial);
    const deferred = context.newPromise();
    pending.set(callId, deferred);
    self.postMessage({ type, callId, ...value });
    return deferred.handle;
  }

  try {
    globals('__cebianArgs', context.newString(request.argsJson));
    globals('__cebianSkill', context.newString(JSON.stringify(request.skill ?? null)));
    hostFunction('__cebianLog', (stream, line) => output(context.getString(stream) === 'stderr' ? stderr : stdout, context.getString(line)));
    hostFunction('__cebianResolve', (from, specifier) => context.newString(resolveModule(context.getString(from), context.getString(specifier))));
    hostFunction('__cebianSource', path => context.newString(source(context.getString(path))));
    hostFunction('__cebianKind', path => context.newString(moduleType(context.getString(path))));
    hostFunction('__cebianCompile', (file, asynchronous) => {
      const path = context.getString(file);
      const code = source(path).replace(/^#![^\n]*\n/u, '\n');
      const keyword = context.getString(asynchronous) === 'true' ? 'async ' : '';
      return context.unwrapResult(context.evalCode(
        `(${keyword}function(require, module, exports, __filename, __dirname) {\n${code}\n})`,
        '/project/' + path,
      ));
    });
    hostFunction('__cebianRead', (path, encoding) => {
      const raw = context.getString(path);
      const input = raw.startsWith('file:///project/') ? decodeURIComponent(raw.slice('file:///project/'.length)) :
        raw.replace(/^\/project\//u, '');
      const bytes = fileBytes(resolveProjectPath(input));
      return context.getString(encoding) === 'utf8'
        ? context.newString(decoder.decode(bytes))
        : context.newArrayBuffer(bytes.buffer);
    });
    hostFunction('__cebianURL', (input, base) => context.newString(new URL(context.getString(input), context.getString(base) || undefined).href));
    hostFunction('__cebianFromBase64', data => {
      const bytes = Uint8Array.from(atob(context.getString(data)), character => character.charCodeAt(0));
      return context.newArrayBuffer(bytes.buffer);
    });
    hostFunction('__cebianToBase64', buffer => context.getArrayBuffer(buffer).consume(({ value: bytes }) => {
      if (bytes.length > MAX_PROJECT_CAPABILITY_BYTES) throw new Error('Skill capability input exceeds the byte limit');
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      return context.newString(btoa(binary));
    }));
    hostFunction('__cebianUtf8Encode', value => context.newArrayBuffer(new TextEncoder().encode(context.getString(value)).buffer));
    hostFunction('__cebianUtf8Decode', buffer => context.getArrayBuffer(buffer).consume(({ value }) => context.newString(decoder.decode(value))));
    hostFunction('__cebianUuid', () => context.newString(crypto.randomUUID()));
    hostFunction('__cebianInvoke', (entry, argsJson) => requestHost('code:invoke', {
      entry: context.getString(entry), argsJson: context.getString(argsJson),
    }));
    hostFunction('__cebianCapability', (kind, data) => {
      const raw = context.getString(data);
      if (raw.length > MAX_PROJECT_CAPABILITY_BYTES * 2) throw new Error('Skill capability input exceeds the byte limit');
      return requestHost('code:capability', { kind: context.getString(kind), payload: JSON.parse(raw) as unknown });
    });
    settleBridge = message => {
      const deferred = pending.get(message.callId);
      if (!deferred) return;
      pending.delete(message.callId);
      const value = context.newString(JSON.stringify(message.result ?? null));
      deferred.resolve(value);
      value.dispose();
      deferred.dispose();
      jobs();
    };

    context.unwrapResult(context.evalCode(bootstrap, '<project>')).dispose();
    const entry = JSON.stringify(request.entry);
    const program = moduleType(request.entry) === 'esm'
      ? `import(${JSON.stringify('/project/' + request.entry)}).then(value => JSON.stringify(Object.hasOwn(value, 'default') ? value.default : value.result ?? null))`
      : `globalThis.__cebianRunEntry(${entry}).then(value => JSON.stringify(value ?? null))`;
    const promise = context.unwrapResult(context.evalCode(program, '<entry>'));
    const result = context.resolvePromise(promise);
    promise.dispose();
    jobs();
    const value = context.unwrapResult(await result);
    const resultJson = context.getString(value);
    value.dispose();
    if (resultJson.length > 32768) throw new Error('JavaScript result exceeds the output limit');
    reply({ resultJson, stdout: stdout.join(''), stderr: stderr.join('') });
  } finally {
    settleBridge = undefined;
    for (const value of pending.values()) value.dispose();
    pending.clear();
    context.dispose();
    runtime.dispose();
  }
}

self.onmessage = ({ data }: MessageEvent<WorkerRequest | BridgeReply>) => {
  if ('type' in data && (data.type === 'code:invoke-result' || data.type === 'code:capability-result')) {
    try {
      settleBridge?.(data);
    } catch (error) {
      reply({ error: String(error).slice(0, 8192) });
    }
    return;
  }
  if ('wasm' in data) void run(data).catch((error: unknown) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    reply({ error: detail.slice(0, 8192) });
  });
};
