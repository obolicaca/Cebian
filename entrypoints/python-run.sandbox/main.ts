import workerSource from './worker.js?raw';
import JavaScriptWorker from './javascript-worker?worker&inline';

window.addEventListener('message', (event) => {
  const origin = 'chrome-extension://' + location.host;
  if (event.source !== parent || event.origin !== origin ||
    (event.data?.type !== 'python-skill:run' && event.data?.type !== 'code:run')) return;

  const projectRun = event.data.type === 'code:run';
  const indexURL = new URL('./pyodide/', location.href).href;
  const javascript = projectRun && event.data.language === 'javascript';
  const blob = javascript ? undefined : URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  const worker = blob ? new Worker(blob) : new JavaScriptWorker();
  const finish = (result: unknown) => {
    worker.terminate();
    if (blob) URL.revokeObjectURL(blob);
    parent.postMessage({ type: projectRun ? 'code:result' : 'python-skill:result', result }, origin);
  };
  worker.onmessage = ({ data }) => {
    if (data?.type === 'code:invoke' || data?.type === 'code:capability') parent.postMessage(data, origin);
    else finish(data);
  };
  worker.onerror = () => finish({ error: `${javascript ? 'JavaScript' : 'Python'} worker failed to start or execute` });
  if (projectRun) window.addEventListener('message', response => {
    if (response.source === parent && response.origin === origin &&
      (response.data?.type === 'code:invoke-result' || response.data?.type === 'code:capability-result')) {
      worker.postMessage(response.data);
    }
  });
  worker.postMessage({ ...event.data, indexURL });
}, { once: true });
