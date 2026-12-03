const pending = new Map();
let nextCall = 0;

self.cebianRunJavaScript = (entry, argsJson) => new Promise((resolve, reject) => {
  const callId = String(++nextCall);
  pending.set(callId, { resolve, reject });
  self.postMessage({ type: 'code:invoke', callId, entry, argsJson });
});

const projectBootstrap = `
import ast
import inspect
import json
import os
import sys
import types
from pathlib import Path
from js import cebianRunJavaScript

_missing = object()

async def _run_js(entry, args=_missing):
    reply = json.loads(await cebianRunJavaScript(entry, json.dumps({} if args is _missing else args, allow_nan=False)))
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply

async def _run_project(entry, args_json):
    root = Path("/project")
    source = root / entry
    os.chdir(root)
    sys.path[:0] = [str(root), str(source.parent)]
    package = []
    directory = source.parent
    while directory != root and (directory / "__init__.py").is_file():
        package.insert(0, directory.name)
        directory = directory.parent
    sys.path.insert(0, str(directory))
    project = types.ModuleType("cebian_project")
    project.run_js = _run_js
    sys.modules["cebian_project"] = project
    main = types.ModuleType("__main__")
    sys.modules["__main__"] = main
    variables = main.__dict__
    variables.update(__file__=str(source), __package__=".".join(package),
                     args=json.loads(args_json), result=None, project=project)
    program = compile(source.read_bytes(), str(source), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    value = eval(program, variables)
    if inspect.isawaitable(value):
        await value
    return json.dumps(variables["result"], ensure_ascii=False, allow_nan=False)
`;

let started = false;
self.onmessage = async ({ data }) => {
  if (data.type === 'code:invoke-result') {
    const call = pending.get(data.callId);
    if (!call) return;
    pending.delete(data.callId);
    const { result } = data;
    call.resolve(JSON.stringify('error' in result ? result : {
      result: JSON.parse(result.resultJson), stdout: result.stdout, stderr: result.stderr,
    }));
    return;
  }
  if (started) return;
  started = true;
  try {
    importScripts(data.indexURL + 'pyodide.js');
    const python = await loadPyodide({ indexURL: data.indexURL });
    let stdout = '';
    let stderr = '';
    python.setStdout({ batched: (line) => { stdout = (stdout + line + '\n').slice(0, 8192); } });
    python.setStderr({ batched: (line) => { stderr = (stderr + line + '\n').slice(0, 8192); } });
    python.globals.set('_cebian_args_json', data.argsJson);
    let resultJson;
    if (data.files) {
      for (const { path, data: content } of data.files) {
        const target = '/project/' + path;
        python.FS.mkdirTree(target.slice(0, target.lastIndexOf('/')));
        python.FS.writeFile(target, new Uint8Array(await content.arrayBuffer()), { canOwn: true });
      }
      python.globals.set('_cebian_entry', data.entry);
      python.runPython(projectBootstrap);
      resultJson = await python.runPythonAsync('await _run_project(_cebian_entry, _cebian_args_json)');
    } else {
      python.runPython('import json as _cebian_json\nargs = _cebian_json.loads(_cebian_args_json)\nresult = None');
      await python.runPythonAsync(data.code);
      resultJson = python.runPython('import json as _cebian_json\n_cebian_json.dumps(result, ensure_ascii=False, allow_nan=False)');
    }
    if (resultJson.length > 32768) throw new Error('Python result exceeds the output limit');
    self.postMessage({ resultJson, stdout, stderr });
  } catch (error) {
    self.postMessage({ error: String(error).slice(0, 8192) });
  }
};
