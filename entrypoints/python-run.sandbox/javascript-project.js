(() => {
  const resolve = __cebianResolve;
  const source = __cebianSource;
  const kind = __cebianKind;
  const compile = __cebianCompile;
  const read = __cebianRead;
  const log = __cebianLog;
  const invoke = __cebianInvoke;
  const capability = __cebianCapability;
  const makeURL = __cebianURL;
  const fromBase64 = __cebianFromBase64;
  const toBase64 = __cebianToBase64;
  const utf8Encode = __cebianUtf8Encode;
  const utf8Decode = __cebianUtf8Decode;
  const uuid = __cebianUuid;
  const skill = JSON.parse(__cebianSkill);
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const modules = new Map();
  const args = parse(__cebianArgs);
  function asBuffer(value) {
    return value instanceof ArrayBuffer ? value : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }

  function readFileSync(path, encoding) {
    const format = typeof encoding === 'object' ? encoding?.encoding : encoding;
    const value = read(String(path), format === 'utf8' || format === 'utf-8' ? 'utf8' : '');
    return typeof value === 'string' ? value : new Uint8Array(value);
  }

  const fs = { readFileSync, readFile: async (...args) => readFileSync(...args) };
  fs.promises = { readFile: fs.readFile };

  async function runPython(path, args = {}) {
    const response = parse(await invoke(path, stringify(args)));
    if (response.error) throw new Error(response.error);
    return { result: parse(response.resultJson), stdout: response.stdout, stderr: response.stderr };
  }

  function loadCommonJS(path) {
    if (path === 'fs') return fs;
    if (path === 'fs/promises') return fs.promises;
    if (modules.has(path)) return modules.get(path).exports;
    const type = kind(path);
    if (type === 'esm') throw new Error(`Cannot require ES module ${path}; use import().`);
    if (type === 'json') {
      const value = parse(source(path));
      modules.set(path, { exports: value });
      return value;
    }
    const module = { exports: {} };
    modules.set(path, module);
    try {
      const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
      const require = name => loadCommonJS(resolve(path, name));
      const fn = compile(path, 'false');
      fn(require, module, module.exports, path, directory);
      return module.exports;
    } catch (error) {
      modules.delete(path);
      throw error;
    }
  }

  async function runEntry(path) {
    const module = { exports: undefined };
    const exports = {};
    module.exports = exports;
    modules.set(path, module);
    const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
    const require = name => loadCommonJS(resolve(path, name));
    const fn = compile(path, 'true');
    const returned = await fn(require, module, exports, path, directory);
    return module.exports !== exports || Object.keys(exports).length ? module.exports : returned;
  }

  const print = stream => (...items) => {
    log(stream, items.map(item => typeof item === 'string' ? item : stringify(item) ?? String(item)).join(' '));
  };
  Object.assign(globalThis, {
    args,
    fs,
    project: { runPython, readFile: fs.readFile, readFileSync },
    console: { log: print('stdout'), info: print('stdout'), warn: print('stderr'), error: print('stderr') },
    __cebianLoadCommonJS: loadCommonJS,
    __cebianRunEntry: runEntry,
    atob: value => String.fromCharCode(...new Uint8Array(fromBase64(String(value)))),
    btoa: value => toBase64(Uint8Array.from(String(value), character => character.charCodeAt(0)).buffer),
    crypto: { randomUUID: uuid },
    TextEncoder: class TextEncoder {
      encode(value = '') { return new Uint8Array(utf8Encode(String(value))); }
    },
    TextDecoder: class TextDecoder {
      decode(value = new ArrayBuffer(0)) { return utf8Decode(asBuffer(value)); }
    },
    Headers: class Headers {
      constructor(init = {}) {
        this.valuesByName = new Map();
        const values = init instanceof Headers ? init.entries() : Array.isArray(init) ? init : Object.entries(init);
        for (const [key, value] of values) this.append(key, value);
      }
      append(key, value) {
        const prior = this.get(key);
        this.set(key, prior === null ? value : prior + ', ' + value);
      }
      set(key, value) { this.valuesByName.set(String(key).toLowerCase(), String(value).trim()); }
      get(key) { return this.valuesByName.get(String(key).toLowerCase()) ?? null; }
      has(key) { return this.valuesByName.has(String(key).toLowerCase()); }
      delete(key) { this.valuesByName.delete(String(key).toLowerCase()); }
      entries() { return this.valuesByName.entries(); }
      keys() { return this.valuesByName.keys(); }
      values() { return this.valuesByName.values(); }
      forEach(callback, thisArg) { this.valuesByName.forEach((value, key) => callback.call(thisArg, value, key, this)); }
      [Symbol.iterator]() { return this.entries(); }
    },
    URL: class URL {
      constructor(input, base) {
        this.href = makeURL(String(input), base === undefined ? '' : String(base));
      }
      toString() { return this.href; }
    },
  });
  for (const name of Object.keys(globalThis)) {
    if (name.startsWith('__cebian') && name !== '__cebianLoadCommonJS' && name !== '__cebianRunEntry') delete globalThis[name];
  }

  if (skill) {
    async function rpc(kind, payload) {
      const response = parse(await capability(kind, stringify(payload)));
      if (response.error) throw new Error(response.error);
      return decodeBinary(response.result);
    }

    function decodeBinary(value) {
      if (value && typeof value.__cebianBin === 'string') return new Uint8Array(fromBase64(value.__cebianBin));
      return value;
    }

    function encodeBinary(value) {
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return { __cebianBin: toBase64(asBuffer(value)) };
      }
      return value;
    }

    const { permissions, vfsRoot } = skill;
    if (permissions.some(permission => permission.startsWith('chrome.'))) {
      globalThis.chrome = new Proxy({}, {
        get: (_, namespace) => new Proxy({}, {
          get: (_, method) => (...args) => rpc('chrome', { namespace, method, args }),
        }),
      });
    }
    if (permissions.includes('page.executeJs')) globalThis.executeInPage = code => rpc('page', { code });
    if (vfsRoot) {
      globalThis.vfs = { cwd: vfsRoot };
      for (const method of ['readFile', 'writeFile', 'mkdir', 'readdir', 'stat', 'exists', 'unlink']) {
        globalThis.vfs[method] = (...args) => rpc('vfs', { method, args: args.map(encodeBinary) });
      }
    }
    if (permissions.some(permission => permission === 'bgFetch' || permission.startsWith('bgFetch:'))) {
      globalThis.bgFetch = async (url, init = {}) => {
        const { headers, body, ...options } = init;
        const response = await rpc('fetch', {
          url: String(url),
          init: { ...options, headers: headers && Object.fromEntries(new Headers(headers)), body: encodeBinary(body) },
        });
        const bytes = decodeBinary(response.body);
        const text = async () => utf8Decode(bytes.buffer);
        const arrayBuffer = async () => bytes.buffer.slice(0);
        const responseHeaders = new Headers(response.headersFlat);
        return {
          status: response.status, statusText: response.statusText, redirected: response.redirected, url: response.url,
          ok: response.status >= 200 && response.status < 300, headers: responseHeaders,
          text, json: async () => parse(await text()), bytes: async () => bytes.slice(), arrayBuffer,
          blob: async () => ({ size: bytes.length, type: responseHeaders.get('content-type') ?? '', text, arrayBuffer }),
        };
      };
    }
  }
})();
