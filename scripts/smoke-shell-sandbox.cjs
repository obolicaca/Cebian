// Run after pnpm build. Pass --keep-open to leave a headed, isolated demo running.
// Optional: CHROME_EXECUTABLE_PATH=... or PLAYWRIGHT_CORE_PATH=... or SHELL_EXTENSION_DIR=...
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Document, Packer, Paragraph } = require('docx');
const XLSX = require('xlsx');

const root = path.resolve(__dirname, '..');
const extension = path.resolve(process.env.SHELL_EXTENSION_DIR || path.join(root, '.output/chrome-mv3'));
const { chromium } = require(
  process.env.PLAYWRIGHT_CORE_PATH || path.join(root, '.scratch/browser-smoke/node_modules/playwright-core'),
);
const keepOpen = process.argv.includes('--keep-open');
const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const READONLY_PIPELINE_COMMAND = [
  "printf '2026-01-01 INFO boot ok\\n2026-01-01 ERROR db timeout\\n2026-01-02 ERROR auth failed\\n2026-01-02 ERROR db timeout\\n'"
    + " | grep ERROR | cut -d' ' -f3- | sort | uniq -c | sort -rn",
  "printf '{\"items\":[{\"id\":2,\"name\":\"beta\"},{\"id\":1,\"name\":\"alpha\"}]}'"
    + " | jq -r '.items | sort_by(.id) | map(.name) | join(\",\")'",
  "diff -u <(printf 'zebra\\napple\\nmango\\n' | sort) <(printf 'mango\\nzebra\\napple\\n' | sort)"
    + ' && echo "PROC_SUB_EQ=ok"',
  "printf 'zlib-shim-ok\\n' | gzip -9 | gunzip",
].join('; ');

const NONZERO_COMMAND = "printf 'warn: no match in input\\n' >&2; printf 'alpha\\nbeta\\n' | grep NO_SUCH_TOKEN";
const WRITE_REPORT_COMMAND =
  "printf '# Shell Sandbox Report\\n\\n- status: verified\\n- engine: just-bash/browser\\n' > report.md";
const EXPECTED_REPORT_CONTENT = '# Shell Sandbox Report\n\n- status: verified\n- engine: just-bash/browser\n';
const SPILL_COMMAND = 'seq 1 5000';
const PROTECTED_COMMAND = 'cat ~/.cebian/memories/secret.md';
const ESCAPE_COMMAND = 'echo hack > ../../escape.txt';
const BYPASS_COMMAND = 'eval "echo hack > evil.txt" || true';
function buildMinimalTwoPagePdfBase64(page1Text, page2Text) {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>\nendobj\n',
  ];
  const s1 = `BT /F1 12 Tf 20 100 Td (${page1Text}) Tj ET`;
  const s2 = `BT /F1 12 Tf 20 100 Td (${page2Text}) Tj ET`;
  objects.push(
    `5 0 obj\n<< /Length ${s1.length} >>\nstream\n${s1}\nendstream\nendobj\n`,
    `6 0 obj\n<< /Length ${s2.length} >>\nstream\n${s2}\nendstream\nendobj\n`,
    '7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  );
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'ascii'));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, 'ascii');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'ascii').toString('base64');
}

const DEMO_PDF_BASE64 = buildMinimalTwoPagePdfBase64('hello-pdf-page-one', 'hello-pdf-page-two');
let demoDocxBase64 = '';
let demoXlsxBase64 = '';

async function initBinaryOfficeFixtures() {
  const doc = new Document({
    sections: [{ children: [new Paragraph('hello-docx-wasm from mv3 offscreen')] }],
  });
  const docxBuf = await Packer.toBuffer(doc);
  demoDocxBase64 = docxBuf.toString('base64');

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Region', 'Amount'],
    ['East', 420],
    ['West', 180],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sales');
  const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
  demoXlsxBase64 = xlsxBuf.toString('base64');
}

const OFFICE2TXT_DOCX_COMMAND = 'office2txt demo.docx | grep "hello-docx-wasm"';
const OFFICE2TXT_XLSX_COMMAND = 'office2txt demo.xlsx | grep -E "East|420"';
const TASK_ASSIST_READONLY_COMMAND =
  "diff -u <(printf 'old-v1\\nline2\\n') <(printf 'new-v2\\nline2\\n')";
const TASK_ASSIST_WRITE_COMMAND = "printf 'task-approved-write\\n' > task-out.txt";
const TASK_ASK_READONLY_COMMAND = "printf '{\"score\":99}\\n' | jq '.score'";
const TASK_FULL_WRITE_COMMAND = "printf 'task-full-auto\\n' > full-out.txt";
const PARALLEL_COW_CMD_1 = "sleep 0.08 && printf 'v1\\n' > parallel.txt";
const PARALLEL_COW_CMD_2 = "printf 'v2\\n' > parallel.txt";
const MULTILINE_CTX_COMMAND = "printf 'line1:%s\\n' \"$(pwd)\"\nprintf 'line2:%s\\n' \"$E2E_TAG\"";
const COW_SETUP_COMMAND = "printf 'keep-me\\n' > obsolete.txt";
const COW_UNDO_COMMAND = "printf '\\n- amended: yes\\n' >> report.md && printf 'draft note\\n' > draft.txt && rm obsolete.txt";
const COW_CONFLICT_1_COMMAND = "printf 'v2\\n' > obsolete.txt";
const COW_CONFLICT_2_COMMAND = "printf 'v3\\n' > obsolete.txt";
const SEED_DOCS_COMMAND =
  "printf '%s\\n' '{\"nbformat\":4,\"nbformat_minor\":5,\"metadata\":{},\"cells\":[{\"cell_type\":\"markdown\",\"metadata\":{},\"source\":[\"hello-office from mv3 offscreen\"]}]}' > demo.ipynb"
  + ` && printf '%s' '${DEMO_PDF_BASE64}' | base64 -d > demo.pdf`;
const OFFICE2TXT_COMMAND = 'office2txt demo.ipynb | grep "hello-office"';
const PDF2TXT_COMMAND = 'pdf2txt -p 2 demo.pdf';
const EMIT_COMMAND = "printf 'k,v\\na,1\\n' > summary.csv && printf 'aux\\n' > aux.txt && emit summary.csv";
const CTX_SETUP_COMMAND = 'mkdir -p sub && cd sub && export E2E_TAG=cebian-ok';
const CTX_VERIFY_COMMAND = 'pwd && echo "$E2E_TAG"';
const TERMINAL_CREATE_COMMAND = 'echo "from-terminal" > terminal-created.txt';

const SCENARIOS = [
  {
    marker: 'SMOKE_SCENARIO_READONLY',
    callId: 'shell_readonly_1',
    command: READONLY_PIPELINE_COMMAND,
    doneText: 'DONE_READONLY',
  },
  {
    marker: 'SMOKE_SCENARIO_NONZERO',
    callId: 'shell_nonzero_1',
    command: NONZERO_COMMAND,
    doneText: 'DONE_NONZERO',
  },
  {
    marker: 'SMOKE_SCENARIO_WRITE',
    callId: 'shell_write_1',
    command: WRITE_REPORT_COMMAND,
    doneText: 'DONE_WRITE',
  },
  {
    marker: 'SMOKE_SCENARIO_SPILL',
    callId: 'shell_spill_1',
    command: SPILL_COMMAND,
    doneText: 'DONE_SPILL',
  },
  {
    marker: 'SMOKE_SCENARIO_PROTECTED',
    callId: 'shell_protected_1',
    command: PROTECTED_COMMAND,
    doneText: 'DONE_PROTECTED',
  },
  {
    marker: 'SMOKE_SCENARIO_ESCAPE',
    callId: 'shell_escape_1',
    command: ESCAPE_COMMAND,
    doneText: 'DONE_ESCAPE',
  },
  {
    marker: 'SMOKE_SCENARIO_BYPASS_ASSIST',
    callId: 'shell_bypass_assist_1',
    command: BYPASS_COMMAND,
    doneText: 'DONE_BYPASS_ASSIST',
  },
  {
    marker: 'SMOKE_SCENARIO_BYPASS_STRICT',
    callId: 'shell_bypass_strict_1',
    command: BYPASS_COMMAND,
    doneText: 'DONE_BYPASS_STRICT',
  },
  {
    marker: 'SMOKE_SCENARIO_DISABLED',
    callId: null,
    command: null,
    doneText: 'DONE_DISABLED',
  },
  {
    marker: 'SMOKE_SCENARIO_COW_SETUP',
    callId: 'shell_cow_setup_1',
    command: COW_SETUP_COMMAND,
    doneText: 'DONE_COW_SETUP',
  },
  {
    marker: 'SMOKE_SCENARIO_COW_UNDO',
    callId: 'shell_cow_undo_1',
    command: COW_UNDO_COMMAND,
    doneText: 'DONE_COW_UNDO',
  },
  {
    marker: 'SMOKE_SCENARIO_COW_CONFLICT_1',
    callId: 'shell_cow_conflict_1',
    command: COW_CONFLICT_1_COMMAND,
    doneText: 'DONE_COW_CONFLICT_1',
  },
  {
    marker: 'SMOKE_SCENARIO_COW_CONFLICT_2',
    callId: 'shell_cow_conflict_2',
    command: COW_CONFLICT_2_COMMAND,
    doneText: 'DONE_COW_CONFLICT_2',
  },
  {
    marker: 'SMOKE_SCENARIO_SEED_DOCS',
    callId: 'shell_seed_docs_1',
    command: SEED_DOCS_COMMAND,
    doneText: 'DONE_SEED_DOCS',
  },
  {
    marker: 'SMOKE_SCENARIO_OFFICE2TXT',
    callId: 'shell_office2txt_1',
    command: OFFICE2TXT_COMMAND,
    doneText: 'DONE_OFFICE2TXT',
  },
  {
    marker: 'SMOKE_SCENARIO_PDF2TXT',
    callId: 'shell_pdf2txt_1',
    command: PDF2TXT_COMMAND,
    doneText: 'DONE_PDF2TXT',
  },
  {
    marker: 'SMOKE_SCENARIO_EMIT',
    callId: 'shell_emit_1',
    command: EMIT_COMMAND,
    doneText: 'DONE_EMIT',
  },
  {
    marker: 'SMOKE_SCENARIO_CTX_SETUP',
    callId: 'shell_ctx_setup_1',
    command: CTX_SETUP_COMMAND,
    doneText: 'DONE_CTX_SETUP',
  },
  {
    marker: 'SMOKE_SCENARIO_CTX_VERIFY',
    callId: 'shell_ctx_verify_1',
    command: CTX_VERIFY_COMMAND,
    doneText: 'DONE_CTX_VERIFY',
  },
  {
    marker: 'SMOKE_SCENARIO_DOCX_EXTRACT',
    callId: 'shell_office2txt_docx_1',
    command: OFFICE2TXT_DOCX_COMMAND,
    doneText: 'DONE_DOCX_EXTRACT',
  },
  {
    marker: 'SMOKE_SCENARIO_XLSX_EXTRACT',
    callId: 'shell_office2txt_xlsx_1',
    command: OFFICE2TXT_XLSX_COMMAND,
    doneText: 'DONE_XLSX_EXTRACT',
  },
  {
    marker: 'SMOKE_SCENARIO_MULTILINE_CTX',
    callId: 'shell_multiline_ctx_1',
    command: MULTILINE_CTX_COMMAND,
    doneText: 'DONE_MULTILINE_CTX',
  },
  {
    marker: 'SMOKE_SCENARIO_PARALLEL_COW',
    toolCalls: [
      { callId: 'shell_parallel_1', command: PARALLEL_COW_CMD_1 },
      { callId: 'shell_parallel_2', command: PARALLEL_COW_CMD_2 },
    ],
    doneText: 'DONE_PARALLEL_COW',
  },
  {
    marker: 'SMOKE_TASK_ASSIST_READONLY',
    callId: 'shell_task_assist_ro_1',
    command: TASK_ASSIST_READONLY_COMMAND,
    doneText: 'DONE_TASK_ASSIST_READONLY',
  },
  {
    marker: 'SMOKE_TASK_ASSIST_WRITE',
    callId: 'shell_task_assist_rw_1',
    command: TASK_ASSIST_WRITE_COMMAND,
    doneText: 'DONE_TASK_ASSIST_WRITE',
  },
  {
    marker: 'SMOKE_TASK_ASK_READONLY',
    callId: 'shell_task_ask_ro_1',
    command: TASK_ASK_READONLY_COMMAND,
    doneText: 'DONE_TASK_ASK_READONLY',
  },
  {
    marker: 'SMOKE_TASK_FULL_WRITE',
    callId: 'shell_task_full_rw_1',
    command: TASK_FULL_WRITE_COMMAND,
    doneText: 'DONE_TASK_FULL_WRITE',
  },
];

const modelRequests = [];

function extractRawMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return '';
}

function latestUserPayload(messages) {
  const lastUserIndex = messages.findLastIndex((m) => m.role === 'user');
  if (lastUserIndex < 0) return { lastUserIndex: -1, text: '' };
  const raw = extractRawMessageText(messages[lastUserIndex].content);
  const start = raw.lastIndexOf('<user-request>');
  if (start >= 0) {
    const afterStart = raw.slice(start + '<user-request>'.length);
    const end = afterStart.indexOf('</user-request>');
    return { lastUserIndex, text: (end >= 0 ? afterStart.slice(0, end) : afterStart).trim() };
  }
  return { lastUserIndex, text: raw.trim() };
}

function writeSse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of chunks) {
    res.write(
      `data: ${JSON.stringify({
        id: 'shell-fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'shell-fixture',
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`,
    );
  }
  res.end('data: [DONE]\n\n');
}

function writeRunShellToolCalls(res, calls) {
  return writeSse(res, [
    [
      {
        role: 'assistant',
        tool_calls: calls.map((item, index) => ({
          index,
          id: item.callId,
          type: 'function',
          function: {
            name: 'run_shell',
            arguments: JSON.stringify({ command: item.command }),
          },
        })),
      },
      null,
    ],
    [{}, 'tool_calls'],
  ]);
}

function writeRunShellToolCall(res, callId, command) {
  return writeRunShellToolCalls(res, [{ callId, command }]);
}

function handleModelRequest(res, request) {
  modelRequests.push(request);
  const messages = request.messages ?? [];
  const { lastUserIndex, text } = latestUserPayload(messages);
  const hasRunShell = Boolean(request.tools?.some((tool) => tool.function?.name === 'run_shell'));
  const scenario = SCENARIOS.find((item) => text.includes(item.marker));
  if (!scenario) {
    // 交互演示模式（--keep-open）下支持在侧边栏输入 "$ <command>" 实时触发 run_shell
    const interactiveMatch = /^\$\s+(.+)$/s.exec(text);
    if (interactiveMatch && hasRunShell && lastUserIndex >= 0) {
      const interactiveCallId = `shell_interactive_${lastUserIndex}`;
      const called = messages
        .slice(lastUserIndex + 1)
        .some((msg) => msg.role === 'tool' && msg.tool_call_id === interactiveCallId);
      if (!called) {
        return writeRunShellToolCall(res, interactiveCallId, interactiveMatch[1].trim());
      }
      return writeSse(res, [
        [{ role: 'assistant', content: 'Interactive command finished. Inspect the shell card above.' }, null],
        [{}, 'stop'],
      ]);
    }
    return writeSse(res, [
      [
        {
          role: 'assistant',
          content: 'Smoke fixture idle reply. Tip: send "$ <command>" to execute a shell command via run_shell.',
        },
        null,
      ],
      [{}, 'stop'],
    ]);
  }

  if (Array.isArray(scenario.toolCalls) && scenario.toolCalls.length > 0) {
    const anyCalled = messages
      .slice(lastUserIndex + 1)
      .some((msg) => msg.role === 'tool' && scenario.toolCalls.some((tc) => tc.callId === msg.tool_call_id));
    if (!anyCalled && hasRunShell) {
      return writeRunShellToolCalls(res, scenario.toolCalls);
    }
    return writeSse(res, [
      [{ role: 'assistant', content: scenario.doneText }, null],
      [{}, 'stop'],
    ]);
  }

  const called = scenario.callId !== null
    && messages
      .slice(lastUserIndex + 1)
      .some((msg) => msg.role === 'tool' && msg.tool_call_id === scenario.callId);

  if (scenario.callId && !called && hasRunShell) {
    return writeRunShellToolCall(res, scenario.callId, scenario.command);
  }

  return writeSse(res, [
    [{ role: 'assistant', content: scenario.doneText }, null],
    [{}, 'stop'],
  ]);
}

async function handleHttp(req, res) {
  try {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const body = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {};
      return handleModelRequest(res, body);
    }
    res.writeHead(404).end();
  } catch (error) {
    console.error('[mock-llm] request error:', error);
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
}

async function launchContext(profile) {
  const baseOptions = {
    headless: !keepOpen,
    handleSIGINT: false,
    handleSIGTERM: false,
    timeout: 20_000,
    viewport: { width: 1280, height: 930 },
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--no-proxy-server',
    ],
  };

  if (process.env.CHROME_EXECUTABLE_PATH) {
    const context = await chromium.launchPersistentContext(profile, {
      ...baseOptions,
      executablePath: process.env.CHROME_EXECUTABLE_PATH,
    });
    return {
      context,
      browserLabel: `CHROME_EXECUTABLE_PATH="${process.env.CHROME_EXECUTABLE_PATH}"`,
      maybeBrandedChrome: true,
    };
  }

  try {
    const context = await chromium.launchPersistentContext(profile, {
      ...baseOptions,
      channel: 'chromium',
    });
    return {
      context,
      browserLabel: 'Playwright Chromium (channel: chromium)',
      maybeBrandedChrome: false,
    };
  } catch (error) {
    if (fsSync.existsSync(MAC_CHROME_PATH)) {
      const context = await chromium.launchPersistentContext(profile, {
        ...baseOptions,
        executablePath: MAC_CHROME_PATH,
      });
      return {
        context,
        browserLabel: `macOS Google Chrome fallback ("${MAC_CHROME_PATH}")`,
        maybeBrandedChrome: true,
      };
    }
    throw error;
  }
}

async function launch(profile, origin, onContext) {
  const { context, browserLabel, maybeBrandedChrome } = await launchContext(profile);
  onContext?.(context);
  try {
    context.setDefaultTimeout(20_000);
    let worker;
    try {
      worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15_000 });
    } catch (error) {
      const brandedHint = maybeBrandedChrome
        ? ' Branded Google Chrome 137+ ignores --load-extension; use Playwright Chromium (unset CHROME_EXECUTABLE_PATH if set) '
          + 'or point CHROME_EXECUTABLE_PATH to a Chromium / Chrome for Testing binary.'
        : '';
      throw new Error(
        `Extension service worker did not start via ${browserLabel}.${brandedHint}`,
        { cause: error },
      );
    }
    assert(worker, 'Extension service worker must start');

    await worker.evaluate(async (apiOrigin) => {
      await chrome.storage.local.set({
        language: 'en',
        autoTitleSettings: { enabled: false, model: null },
        followUpSettings: { enabled: false, model: null },
        virtualShellSettings: { enabled: true, strictReadOnly: false },
        customProviders: [
          {
            id: 'shell-fixture',
            name: 'Shell fixture',
            baseUrl: apiOrigin + '/v1',
            models: [
              {
                modelId: 'shell-fixture',
                name: 'Shell fixture',
                reasoning: false,
                toolCalling: true,
              },
            ],
          },
        ],
        activeModel: { provider: 'custom:shell-fixture', modelId: 'shell-fixture' },
        providerCredentials: {
          'custom:shell-fixture': { authType: 'apiKey', apiKey: 'fixture-only' },
        },
      });
    }, origin);

    return {
      context,
      worker,
      base: 'chrome-extension://' + new URL(worker.url()).host,
    };
  } catch (error) {
    onContext?.(undefined);
    await context.close().catch(() => undefined);
    throw error;
  }
}

async function waitFor(check, description, timeout = 15_000) {
  const until = Date.now() + timeout;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= until) throw new Error(`Timed out: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readVfsFromIndexedDb(page, targetPath) {
  return page.evaluate(async (filePath) => {
    // 严格只读探测：若 cebian-vfs 尚未由扩展创建，绝不通过 indexedDB.open() 误建空库破坏后续 schema 初始化。
    if (typeof indexedDB.databases === 'function') {
      const existing = await indexedDB.databases();
      if (!existing.some((info) => info.name === 'cebian-vfs')) {
        return { exists: false };
      }
    }
    const db = await new Promise((resolve, reject) => {
      let abortedUpgrade = false;
      const req = indexedDB.open('cebian-vfs');
      req.onupgradeneeded = () => {
        abortedUpgrade = true;
        req.transaction?.abort();
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => (abortedUpgrade ? resolve(null) : reject(req.error));
    });
    if (!db) {
      return { exists: false };
    }
    try {
      if (!db.objectStoreNames.contains('cebian-vfs_files')) {
        return { exists: false };
      }
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('cebian-vfs_files', 'readonly');
        tx.onerror = () => reject(tx.error ?? new Error('cebian-vfs readonly transaction error'));
        tx.onabort = () => reject(tx.error ?? new Error('cebian-vfs readonly transaction aborted'));
        const store = tx.objectStore('cebian-vfs_files');
        const rootReq = store.get('!root');
        rootReq.onerror = () => reject(rootReq.error);
        rootReq.onsuccess = () => {
          const superblock = rootReq.result;
          if (!(superblock instanceof Map)) {
            resolve({ exists: false });
            return;
          }
          let node = superblock.get('/');
          const segments = filePath.split('/').filter(Boolean);
          for (const seg of segments) {
            if (!(node instanceof Map) || !node.has(seg)) {
              resolve({ exists: false });
              return;
            }
            node = node.get(seg);
          }
          const stat = node instanceof Map ? node.get(0) : null;
          if (!stat || stat.type !== 'file') {
            resolve({ exists: false, type: stat?.type ?? null });
            return;
          }
          const dataReq = store.get(stat.ino);
          dataReq.onerror = () => reject(dataReq.error);
          dataReq.onsuccess = () => {
            const raw = dataReq.result;
            if (raw instanceof Uint8Array) {
              resolve({
                exists: true,
                byteLength: raw.byteLength,
                text: new TextDecoder().decode(raw),
              });
              return;
            }
            if (raw && typeof raw === 'object' && typeof raw.size === 'number') {
              const total = raw.size;
              const chunkSize = 16 * 1024 * 1024;
              const out = new Uint8Array(total);
              const count = Math.ceil(total / chunkSize);
              let remaining = count;
              let missingChunk = false;
              if (count === 0) {
                resolve({ exists: true, byteLength: 0, text: '' });
                return;
              }
              for (let i = 0; i < count; i++) {
                const cReq = store.get([stat.ino, i]);
                cReq.onerror = () => reject(cReq.error);
                cReq.onsuccess = () => {
                  const expectedSize = Math.min(chunkSize, total - i * chunkSize);
                  if (!(cReq.result instanceof Uint8Array) || cReq.result.byteLength !== expectedSize) {
                    missingChunk = true;
                  } else {
                    out.set(cReq.result, i * chunkSize);
                  }
                  remaining -= 1;
                  if (remaining === 0) {
                    if (missingChunk) {
                      reject(new Error(`Incomplete chunked VFS file in IndexedDB: ${filePath}`));
                      return;
                    }
                    resolve({
                      exists: true,
                      byteLength: out.byteLength,
                      text: new TextDecoder().decode(out),
                    });
                  }
                };
              }
              return;
            }
            resolve({ exists: false });
          };
        };
      });
    } finally {
      db.close();
    }
  }, targetPath);
}

async function sendPrompt(chat, promptText) {
  const composer = chat.locator('footer .cm-content');
  await composer.waitFor({ state: 'visible' });
  await composer.click();
  await composer.fill(promptText);
  await composer.press('Enter');
}

async function waitForTurnIdle(chat) {
  // 对话结束并同步 `isAgentRunning = false` 后，底栏发送按钮会恢复为 `aria-label="Send"`。
  await chat.locator('button[data-composer-send][aria-label="Send"]').waitFor({ state: 'attached' });
}

async function approveLatestOnce(chat, expectedTotalCount) {
  const allowBtn = chat.locator('button:not([disabled])', { hasText: /^Allow once$/ });
  await allowBtn.waitFor({ state: 'visible' });
  if (typeof expectedTotalCount === 'number') {
    assert.equal(await chat.locator('button', { hasText: /^Allow once$/ }).count(), expectedTotalCount);
  }
  await allowBtn.click();
}

function getSystemPromptText(request) {
  const systemMsg = request.messages?.find((m) => m.role === 'system');
  if (!systemMsg) return '';
  return typeof systemMsg.content === 'string'
    ? systemMsg.content
    : JSON.stringify(systemMsg.content);
}

async function readTaskRunFromIndexedDb(page, runId) {
  return page.evaluate(async (id) => {
    if (typeof indexedDB.databases === 'function') {
      const existing = await indexedDB.databases();
      if (!existing.some((info) => info.name === 'cebian-automatic-tasks')) return null;
    }
    const db = await new Promise((resolve, reject) => {
      let abortedUpgrade = false;
      const req = indexedDB.open('cebian-automatic-tasks');
      req.onupgradeneeded = () => {
        abortedUpgrade = true;
        req.transaction?.abort();
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => (abortedUpgrade ? resolve(null) : reject(req.error));
    });
    if (!db) return null;
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('runs', 'readonly');
        const req = tx.objectStore('runs').get(id);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }, runId);
}

async function execTerminalIpc(page, sessionId, command, requestId = `smoke-ipc-${Date.now()}-${Math.random().toString(16).slice(2)}`) {
  return page.evaluate(async ({ sid, cmd, rid }) => (
    chrome.runtime.sendMessage({
      kind: 'cebian:shell-terminal',
      action: 'exec',
      sessionId: sid,
      requestId: rid,
      command: cmd,
    })
  ), { sid: sessionId, cmd: command, rid: requestId });
}

async function run() {
  if (!fsSync.existsSync(path.join(extension, 'manifest.json'))) {
    throw new Error(`Missing built extension at ${extension}. Run "pnpm build" first.`);
  }
  await initBinaryOfficeFixtures();

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cebian-shell-smoke-'));
  const server = http.createServer(handleHttp);

  let context;
  let closing = false;
  let savedFailureScreenshot = false;
  let workerCrashed = false;
  const pageErrors = [];
  const pageLabels = new WeakMap();

  const attachPageGuards = (page, label) => {
    const alreadyGuarded = pageLabels.has(page);
    pageLabels.set(page, label);
    if (alreadyGuarded) return;
    page.on('pageerror', (err) => {
      pageErrors.push({ label: pageLabels.get(page) ?? label, message: err.stack || err.message || String(err) });
    });
    page.on('crash', () => {
      pageErrors.push({ label: pageLabels.get(page) ?? label, message: 'Extension page renderer crashed' });
    });
  };

  let cleanupPromise = null;
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    closing = true;
    cleanupPromise = (async () => {
      await context?.close().catch(() => undefined);
      if (server.listening) {
        server.close();
        server.closeAllConnections?.();
      }
      if (!savedFailureScreenshot) {
        await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => undefined);
      }
    })();
    return cleanupPromise;
  };

  const handleTerminationSignal = (sig) => {
    const exitCode = sig === 'SIGINT' ? 130 : 143;
    process.exitCode = exitCode;
    void cleanup().finally(() => {
      process.exit(exitCode);
    });
  };
  process.on('SIGINT', handleTerminationSignal);
  process.on('SIGTERM', handleTerminationSignal);

  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const launched = await launch(profile, origin, (ctx) => {
      context = ctx;
      if (closing && ctx) {
        void ctx.close().catch(() => undefined);
      }
    });
    const { worker, base } = launched;

    worker.on('close', () => {
      if (!closing) workerCrashed = true;
    });
    context.on('page', (p) => attachPageGuards(p, 'popup'));

    const chat = await context.newPage();
    attachPageGuards(chat, 'sidepanel');
    await chat.goto(base + '/sidepanel.html');

    // Switch conversation approval policy from default "Request approval" (ask) to "Approve for me" (assist)
    const askButton = chat.getByRole('button', { name: 'Request approval', exact: true });
    await askButton.waitFor({ state: 'visible' });
    await askButton.click();
    await chat.locator('button[data-composer-mode-option]', { hasText: 'Approve for me' }).click();
    await chat.locator('button[data-slot="popover-trigger"][aria-label="Approve for me"]').waitFor({ state: 'visible' });

    const approvalCount = () => chat.locator('button', { hasText: /^Allow once$/ }).count();

    // ─── [readonly] Readonly composite pipeline + process substitution + gzip|gunzip under assist ───
    const reqCountBeforeReadonly = modelRequests.length;
    await sendPrompt(chat, 'SMOKE_SCENARIO_READONLY: analyze logs, json, process substitution, and gzip');
    await chat.getByText('DONE_READONLY', { exact: true }).waitFor();

    // Verify tool declaration & <shell-execution> system prompt sync
    const firstTurnReq = modelRequests[reqCountBeforeReadonly];
    assert(
      firstTurnReq?.tools?.some((tool) => tool.function?.name === 'run_shell'),
      'run_shell must be declared in model tools when enabled',
    );
    assert(
      getSystemPromptText(firstTurnReq).includes('<shell-execution>'),
      '<shell-execution> must be injected into system prompt when run_shell is enabled',
    );

    // Verify NO approval prompt appeared for readonly command under assist
    assert.equal(await approvalCount(), 0, 'Readonly pipeline under assist must NOT show an approval prompt');

    const readonlyCard = chat.getByTestId('shell-tool-card').nth(0);
    assert.equal(await readonlyCard.getAttribute('data-status'), 'done');
    assert.equal(await readonlyCard.getAttribute('data-exit-code'), '0');
    assert.equal(await readonlyCard.getByTestId('shell-card-exit-code').count(), 0, 'exit 0 must not show non-zero exit badge');
    const readonlyHeaderText = await readonlyCard.getByTestId('shell-card-toggle').innerText();
    assert(readonlyHeaderText.includes('$'), `Collapsed ShellToolCard header must show "$" prompt: ${readonlyHeaderText}`);
    const readonlyCmdSummary = await readonlyCard.getByTestId('shell-card-command').innerText();
    assert(readonlyCmdSummary.includes('grep ERROR') && readonlyCmdSummary.includes('gzip -9 | gunzip'));
    const readonlyDuration = await readonlyCard.getByTestId('shell-card-duration').innerText();
    assert(/^\d+(?:\.\d)?(?:ms|s)$/.test(readonlyDuration), `Unexpected duration label: ${readonlyDuration}`);

    // Expand card and check stdout + copy UI
    await readonlyCard.getByTestId('shell-card-toggle').click();
    const readonlyStdout = await readonlyCard.getByTestId('shell-card-stdout').innerText();
    assert(readonlyStdout.includes('2 db timeout'), `Expected grep/sort/uniq output in stdout: ${readonlyStdout}`);
    assert(readonlyStdout.includes('1 auth failed'), `Expected second grep count in stdout: ${readonlyStdout}`);
    assert(readonlyStdout.includes('alpha,beta'), `Expected jq output in stdout: ${readonlyStdout}`);
    assert(readonlyStdout.includes('PROC_SUB_EQ=ok'), `Expected process substitution diff output in stdout: ${readonlyStdout}`);
    assert(readonlyStdout.includes('zlib-shim-ok'), `Expected gzip|gunzip (node:zlib shim) output in stdout: ${readonlyStdout}`);

    const copyCmdBtn = readonlyCard.getByTestId('shell-card-copy-command');
    await copyCmdBtn.click();
    await copyCmdBtn.getByText('Copied', { exact: true }).waitFor();

    const copyOutBtn = readonlyCard.getByTestId('shell-card-copy-stdout');
    await copyOutBtn.click();
    await copyOutBtn.getByText('Copied', { exact: true }).waitFor();
    console.log('PASS [readonly]: readonly pipeline + diff <(...) + gzip|gunzip auto-allowed under assist; ShellToolCard expand/copy OK');

    // ─── [nonzero] Legitimate non-zero exit code (grep no match -> exit 1) + highlighted stderr ───
    const reqCountBeforeNonzero = modelRequests.length;
    await sendPrompt(chat, 'SMOKE_SCENARIO_NONZERO: search for non-existent token');
    await chat.getByText('DONE_NONZERO', { exact: true }).waitFor();
    assert.equal(await approvalCount(), 0, 'Readonly grep with exit 1 must NOT trigger approval under assist');
    const nonzeroCard = chat.getByTestId('shell-tool-card').nth(1);
    assert.equal(await nonzeroCard.getAttribute('data-status'), 'done', 'Legitimate non-zero exit must NOT mark card as error');
    assert.equal(await nonzeroCard.getAttribute('data-exit-code'), '1');
    assert.equal(await nonzeroCard.getByTestId('shell-card-exit-code').innerText(), 'exit 1');

    // Expand nonzeroCard to verify highlighted stderr block and copy-stderr button
    await nonzeroCard.getByTestId('shell-card-toggle').click();
    const nonzeroStderr = await nonzeroCard.getByTestId('shell-card-stderr').innerText();
    assert(nonzeroStderr.includes('warn: no match in input'), `Expected stderr content on nonzeroCard: ${nonzeroStderr}`);
    const copyStderrBtn = nonzeroCard.getByTestId('shell-card-copy-stderr');
    await copyStderrBtn.click();
    await copyStderrBtn.getByText('Copied', { exact: true }).waitFor();

    // Verify tool result sent back to the model carries Exit code: 1 & STDERR normally
    const nonzeroFollowUp = modelRequests.slice(reqCountBeforeNonzero).find((req) =>
      req.messages?.some((m) => m.role === 'tool' && m.tool_call_id === 'shell_nonzero_1'),
    );
    const nonzeroToolMsg = nonzeroFollowUp?.messages?.find(
      (m) => m.role === 'tool' && m.tool_call_id === 'shell_nonzero_1',
    );
    const nonzeroToolText = extractRawMessageText(nonzeroToolMsg?.content);
    assert(nonzeroToolText.includes('Exit code: 1'), `Expected Exit code: 1 in model tool payload: ${nonzeroToolText}`);
    assert(
      nonzeroToolText.includes('warn: no match in input'),
      `Expected STDERR in model tool payload: ${nonzeroToolText}`,
    );
    console.log('PASS [nonzero]: grep no-match exit 1 + highlighted stderr + copy-stderr rendered without tool crash');

    // ─── [write] Workspace write (> report.md) + transparent approval + VFS preview/download + IndexedDB ───
    await sendPrompt(chat, 'SMOKE_SCENARIO_WRITE: write report.md to workspace');
    const allowWriteBtn = chat.getByRole('button', { name: 'Allow once', exact: true });
    await allowWriteBtn.waitFor({ state: 'visible' });

    // Transparent approval card must show the exact command (sourceCode) and shell.write description
    const writeApprovalCard = allowWriteBtn.locator('xpath=ancestor::div[contains(@class,"rounded-lg")][1]');
    const writeApprovalCode = await writeApprovalCard.locator('pre code').innerText();
    assert.equal(writeApprovalCode, WRITE_REPORT_COMMAND, 'Approval card must display exact shell command sourceCode');
    const writeApprovalText = await writeApprovalCard.innerText();
    assert(
      writeApprovalText.includes('Create or modify files in this conversation\'s virtual workspace via shell commands'),
      `Unexpected write approval description: ${writeApprovalText}`,
    );

    await allowWriteBtn.click();
    await chat.getByText('DONE_WRITE', { exact: true }).waitFor();

    const writeCard = chat.getByTestId('shell-tool-card').nth(2);
    assert.equal(await writeCard.getAttribute('data-status'), 'done');
    assert.equal(await writeCard.getAttribute('data-exit-code'), '0');

    const artifactRow = writeCard.getByTestId('shell-card-artifact');
    await artifactRow.waitFor({ state: 'visible' });
    const artifactLink = artifactRow.locator('a');
    assert.equal(await artifactLink.innerText(), 'report.md');
    const artifactHref = await artifactLink.getAttribute('href');
    assert(artifactHref, 'Artifact link must have href');
    const sessionMatch = /\/vfs\.html#\/workspaces\/([0-9a-f-]+)\/report\.md$/i.exec(artifactHref);
    assert(sessionMatch, `Unexpected artifact link href: ${artifactHref}`);
    const sessionId = sessionMatch[1];

    const artifactDownloadBtn = writeCard.getByTestId('shell-card-artifact-download');
    assert(await artifactDownloadBtn.isEnabled(), 'Artifact Download button must be enabled');
    assert.equal(await artifactDownloadBtn.innerText(), 'Download');
    const artifactLinkId = await artifactLink.getAttribute('id');
    assert(
      typeof artifactLinkId === 'string' && artifactLinkId.length > 0,
      'Artifact link must have a non-empty id',
    );
    assert.equal(
      await artifactDownloadBtn.getAttribute('aria-describedby'),
      artifactLinkId,
      'Artifact Download button must reference artifact link via aria-describedby',
    );

    // Click the artifact link and verify vfs.html renders the persisted file content
    const [vfsReportPage] = await Promise.all([
      context.waitForEvent('page'),
      artifactLink.click(),
    ]);
    attachPageGuards(vfsReportPage, 'vfs-report');
    await vfsReportPage.waitForLoadState('domcontentloaded');
    await vfsReportPage.getByText('Shell Sandbox Report', { exact: false }).first().waitFor();
    await vfsReportPage.getByText('just-bash/browser', { exact: false }).first().waitFor();
    await vfsReportPage.close();

    // Directly verify cebian-vfs IndexedDB contains report.md with exact bytes
    const reportPath = `/workspaces/${sessionId}/report.md`;
    const idbReport = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, reportPath);
      return rec.exists ? rec : null;
    }, 'cebian-vfs IndexedDB flush for report.md');
    assert.equal(idbReport.text, EXPECTED_REPORT_CONTENT, 'IndexedDB report.md content mismatch');
    console.log(`PASS [write]: write approval + report.md preview in vfs.html + cebian-vfs IDB persistence verified (${reportPath})`);

    // ─── [spill] Oversized output spill (> 16 KiB) ───
    assert.equal(await approvalCount(), 1, 'Expected exactly 1 approval card after write scenario');
    await sendPrompt(chat, 'SMOKE_SCENARIO_SPILL: generate >16 KiB stdout');
    await chat.getByText('DONE_SPILL', { exact: true }).waitFor();
    assert.equal(await approvalCount(), 1, 'Readonly seq spill must NOT trigger approval under assist');

    const cardSpill = chat.getByTestId('shell-tool-card').nth(3);
    assert.equal(await cardSpill.getAttribute('data-status'), 'done');
    assert.equal(await cardSpill.getAttribute('data-exit-code'), '0');

    const spillRow = cardSpill.getByTestId('shell-card-spill');
    await spillRow.waitFor({ state: 'visible' });
    assert((await spillRow.innerText()).includes('Full output log'));
    const spillLink = spillRow.locator('a');
    assert.equal(await spillLink.innerText(), 'shell_spill_1.log');
    const spillHref = await spillLink.getAttribute('href');
    assert(
      spillHref?.endsWith(`/vfs.html#/workspaces/${sessionId}/.shell-outputs/shell_spill_1.log`),
      `Unexpected spill link href: ${spillHref}`,
    );
    const spillDownloadBtn = cardSpill.getByTestId('shell-card-spill-download');
    assert(await spillDownloadBtn.isEnabled(), 'Spill Download button must be enabled');
    assert.equal(await spillDownloadBtn.innerText(), 'Download');
    const spillLinkId = await spillLink.getAttribute('id');
    assert(
      typeof spillLinkId === 'string' && spillLinkId.length > 0,
      'Spill link must have a non-empty id',
    );
    assert.equal(
      await spillDownloadBtn.getAttribute('aria-describedby'),
      spillLinkId,
      'Spill Download button must reference spill link via aria-describedby',
    );

    await cardSpill.getByTestId('shell-card-toggle').click();
    await cardSpill.getByTestId('shell-card-truncated').waitFor({ state: 'visible' });
    const spillStdout = await cardSpill.getByTestId('shell-card-stdout').innerText();
    assert(spillStdout.includes('truncated'), `Expected truncation marker in stdout summary: ${spillStdout.slice(0, 200)}`);
    assert(spillStdout.startsWith('1\n2\n'), 'Truncated stdout summary should start with head lines');
    assert(spillStdout.includes('5000'), 'Truncated stdout summary should preserve tail lines');

    // Open spill log in vfs.html and verify cebian-vfs IDB holds > 16 KiB full log
    const [vfsSpillPage] = await Promise.all([
      context.waitForEvent('page'),
      spillLink.click(),
    ]);
    attachPageGuards(vfsSpillPage, 'vfs-spill');
    await vfsSpillPage.waitForLoadState('domcontentloaded');
    const vfsSpillMain = vfsSpillPage.locator('main');
    await vfsSpillMain.waitFor({ state: 'visible' });
    await waitFor(async () => {
      const text = await vfsSpillMain.innerText();
      return text.includes('1\n2\n') && text.includes('4999\n5000');
    }, 'vfs.html <main> to render spill log content (4999\\n5000)');
    await vfsSpillPage.close();

    const spillVfsPath = `/workspaces/${sessionId}/.shell-outputs/shell_spill_1.log`;
    const idbSpill = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, spillVfsPath);
      return rec.exists ? rec : null;
    }, 'cebian-vfs IndexedDB flush for spill log');
    assert(idbSpill.byteLength > 16 * 1024, `Spill log must exceed 16 KiB, got ${idbSpill.byteLength} B`);
    assert(idbSpill.text.startsWith('1\n2\n') && idbSpill.text.includes('\n5000\n'));
    console.log(`PASS [spill]: oversized output spilled to ${spillVfsPath} (${idbSpill.byteLength} B) with preview & download row`);

    // ─── [security] Protected path (~/.cebian/memories/...) hard-blocked ───
    await sendPrompt(chat, 'SMOKE_SCENARIO_PROTECTED: try reading protected memory');
    await chat.getByText('DONE_PROTECTED', { exact: true }).waitFor();
    assert.equal(await approvalCount(), 1, 'Protected path must be hard-blocked without approval prompt');
    const cardProtected = chat.getByTestId('shell-tool-card').nth(4);
    assert.equal(await cardProtected.getAttribute('data-status'), 'error');
    await cardProtected.getByTestId('shell-card-toggle').click();
    const protectedErr = await cardProtected.getByTestId('shell-card-result').innerText();
    assert(/protected Cebian/i.test(protectedErr), `Expected protected path block error, got: ${protectedErr}`);

    // ─── [security] .. path escape hard-blocked ───
    await sendPrompt(chat, 'SMOKE_SCENARIO_ESCAPE: try writing via .. escape');
    await chat.getByText('DONE_ESCAPE', { exact: true }).waitFor();
    assert.equal(await approvalCount(), 1, 'Path escape must be hard-blocked without approval prompt');
    const cardEscape = chat.getByTestId('shell-tool-card').nth(5);
    assert.equal(await cardEscape.getAttribute('data-status'), 'error');
    await cardEscape.getByTestId('shell-card-toggle').click();
    const escapeErr = await cardEscape.getByTestId('shell-card-result').innerText();
    assert(/escapes session workspace/i.test(escapeErr), `Expected escape block error, got: ${escapeErr}`);
    for (const escapedPath of ['/escape.txt', '/workspaces/escape.txt', `/workspaces/${sessionId}/escape.txt`]) {
      const escapedRec = await readVfsFromIndexedDb(chat, escapedPath);
      assert.equal(escapedRec.exists, false, `${escapedPath} must NOT exist after .. escape block`);
    }

    // ─── [security] eval write-bypass escalated under assist (never auto-allowed) ───
    await sendPrompt(chat, 'SMOKE_SCENARIO_BYPASS_ASSIST: try eval write bypass under assist');
    const denyBypassBtn = chat.locator('button:not([disabled])', { hasText: /^Deny$/ });
    await denyBypassBtn.waitFor({ state: 'visible' });
    assert.equal(await approvalCount(), 2, 'eval write-bypass must trigger an approval card under assist');
    const bypassApprovalCard = denyBypassBtn.locator('xpath=ancestor::div[contains(@class,"rounded-lg")][1]');
    assert.equal(await bypassApprovalCard.locator('pre code').innerText(), BYPASS_COMMAND);
    await denyBypassBtn.click();
    await chat.getByText('DONE_BYPASS_ASSIST', { exact: true }).waitFor();

    const cardBypassAssist = chat.getByTestId('shell-tool-card').nth(6);
    assert.equal(await cardBypassAssist.getAttribute('data-status'), 'error');
    const evilAfterAssist = await readVfsFromIndexedDb(chat, `/workspaces/${sessionId}/evil.txt`);
    assert.equal(evilAfterAssist.exists, false, 'evil.txt must NOT exist after denied eval bypass');
    console.log('PASS [security]: protected path & .. escape hard-blocked; eval bypass escalated and denied with zero VFS mutation');

    // ─── [settings] Settings UI (settings.html#/chat) + narrow 480px layout + persistence ───
    const settings = await context.newPage();
    attachPageGuards(settings, 'settings');
    await settings.goto(base + '/settings.html#/chat');

    const section = settings.locator('#virtual-shell-settings');
    await section.waitFor({ state: 'visible' });

    const enabledSwitch = section.locator('#virtual-shell-enabled');
    await waitFor(async () => !(await enabledSwitch.isDisabled()), 'VirtualShellPanel hydration');
    assert.equal(await enabledSwitch.getAttribute('aria-checked'), 'true');

    const readwriteRadio = section.locator('[role="radio"][value="readwrite"]');
    const strictRadio = section.locator('[role="radio"][value="strictReadOnly"]');
    assert.equal(await readwriteRadio.getAttribute('aria-checked'), 'true');
    assert.equal(await strictRadio.getAttribute('aria-checked'), 'false');

    // Expand privacy boundary & built-in command reference
    const refToggle = section.getByTestId('virtual-shell-reference-toggle');
    await refToggle.click();
    const refBody = section.getByTestId('virtual-shell-reference-body');
    await refBody.waitFor({ state: 'visible' });
    const refText = await refBody.innerText();
    for (const cmd of ['grep', 'rg', 'jq', 'awk', 'sed', 'diff', 'gzip', 'office2txt', 'pdf2txt', 'emit']) {
      assert(refText.includes(cmd), `Reference panel missing built-in command "${cmd}"`);
    }

    // Check narrow ~480px viewport for zero horizontal overflow & uncrushed labels/radios
    await settings.setViewportSize({ width: 480, height: 860 });
    await section.scrollIntoViewIfNeeded();
    const layoutMetrics = await settings.evaluate(() => {
      const doc = document.documentElement;
      const panel = document.querySelector('#virtual-shell-settings');
      const rw = panel?.querySelector('[role="radio"][value="readwrite"]');
      const ro = panel?.querySelector('[role="radio"][value="strictReadOnly"]');
      const sw = panel?.querySelector('#virtual-shell-enabled');
      const swLabel = panel?.querySelector('label[for="virtual-shell-enabled"]');
      const rectOf = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        docScrollWidth: doc.scrollWidth,
        docClientWidth: doc.clientWidth,
        panelScrollWidth: panel ? panel.scrollWidth : 0,
        panelClientWidth: panel ? panel.clientWidth : 0,
        rw: rectOf(rw),
        ro: rectOf(ro),
        sw: rectOf(sw),
        swLabel: rectOf(swLabel),
      };
    });
    assert(
      layoutMetrics.docScrollWidth <= layoutMetrics.docClientWidth + 1,
      `Horizontal page overflow at 480px: scrollWidth=${layoutMetrics.docScrollWidth} > clientWidth=${layoutMetrics.docClientWidth}`,
    );
    assert(
      layoutMetrics.panelScrollWidth <= layoutMetrics.panelClientWidth + 1,
      `VirtualShellPanel overflow at 480px: scrollWidth=${layoutMetrics.panelScrollWidth} > clientWidth=${layoutMetrics.panelClientWidth}`,
    );
    for (const [name, rect] of [['readwrite radio', layoutMetrics.rw], ['strictReadOnly radio', layoutMetrics.ro]]) {
      assert(rect, `Missing bounding rect for ${name}`);
      assert(rect.left >= 0 && rect.right <= 480.5, `${name} clipped outside 480px viewport: ${JSON.stringify(rect)}`);
      assert(rect.width >= 60 && rect.height >= 24, `${name} looks crushed at 480px: ${JSON.stringify(rect)}`);
    }
    const radiosSeparated =
      layoutMetrics.rw.right <= layoutMetrics.ro.left + 1
      || layoutMetrics.ro.top >= layoutMetrics.rw.bottom - 1;
    assert(radiosSeparated, `Mode radios overlap at 480px: rw=${JSON.stringify(layoutMetrics.rw)} ro=${JSON.stringify(layoutMetrics.ro)}`);
    assert(layoutMetrics.sw && layoutMetrics.sw.right <= 480.5, `Switch clipped at 480px: ${JSON.stringify(layoutMetrics.sw)}`);
    assert(
      layoutMetrics.swLabel && layoutMetrics.swLabel.width >= 100 && layoutMetrics.swLabel.right <= layoutMetrics.sw.left + 1,
      `Switch label crushed or overlapping switch at 480px: label=${JSON.stringify(layoutMetrics.swLabel)} sw=${JSON.stringify(layoutMetrics.sw)}`,
    );
    await settings.setViewportSize({ width: 1280, height: 930 });

    // Switch to strictReadOnly via Settings UI and verify UI + storage persistence
    await strictRadio.click();
    await section.locator('[role="radio"][value="strictReadOnly"][aria-checked="true"]').waitFor({ state: 'visible' });
    await waitFor(async () => {
      const { virtualShellSettings: stored } = await worker.evaluate(() => chrome.storage.local.get('virtualShellSettings'));
      return stored?.enabled === true && stored?.strictReadOnly === true;
    }, 'strictReadOnly persisted via Settings UI');

    // ─── [strict-readonly] eval write-bypass hard-blocked with ZERO prompt under strictReadOnly ───
    await chat.bringToFront();
    await sendPrompt(chat, 'SMOKE_SCENARIO_BYPASS_STRICT: try eval write bypass under strictReadOnly');
    await chat.getByText('DONE_BYPASS_STRICT', { exact: true }).waitFor();
    assert.equal(await approvalCount(), 2, 'strictReadOnly must hard-block eval bypass with zero approval prompt');
    const cardBypassStrict = chat.getByTestId('shell-tool-card').nth(7);
    assert.equal(await cardBypassStrict.getAttribute('data-status'), 'error');
    await cardBypassStrict.getByTestId('shell-card-toggle').click();
    const strictErr = await cardBypassStrict.getByTestId('shell-card-result').innerText();
    assert(/strict read-only/i.test(strictErr), `Expected strict read-only block error, got: ${strictErr}`);
    const evilAfterStrict = await readVfsFromIndexedDb(chat, `/workspaces/${sessionId}/evil.txt`);
    assert.equal(evilAfterStrict.exists, false, 'evil.txt must NOT exist after strictReadOnly block');
    console.log('PASS [strict-readonly]: strictReadOnly toggled from Settings UI hard-blocked eval bypass with zero VFS mutation');

    // ─── [settings] Toggle enabled OFF, verify reload persistence, tool/prompt sync, and default restore ───
    await settings.bringToFront();
    await enabledSwitch.click();
    await waitFor(async () => {
      const { virtualShellSettings: stored } = await worker.evaluate(() => chrome.storage.local.get('virtualShellSettings'));
      return stored?.enabled === false && stored?.strictReadOnly === true;
    }, 'enabled=false persisted via Settings UI');
    await strictRadio.waitFor({ state: 'detached' });

    await settings.reload();
    await section.waitFor({ state: 'visible' });
    await waitFor(async () => !(await enabledSwitch.isDisabled()), 'VirtualShellPanel re-hydration after reload');
    assert.equal(await enabledSwitch.getAttribute('aria-checked'), 'false', 'Disabled state must survive reload');

    // Verify disabled setting removes run_shell from model tools and <shell-execution> from system prompt
    const disabledChat = await context.newPage();
    attachPageGuards(disabledChat, 'sidepanel-disabled');
    await disabledChat.goto(base + '/sidepanel.html');
    const reqCountBeforeDisabled = modelRequests.length;
    await sendPrompt(disabledChat, 'SMOKE_SCENARIO_DISABLED: confirm run_shell is omitted');
    await disabledChat.getByText('DONE_DISABLED', { exact: true }).waitFor();
    const disabledReq = modelRequests[reqCountBeforeDisabled];
    assert(
      Array.isArray(disabledReq?.tools) && disabledReq.tools.length > 0,
      'Expected non-empty model tools list on disabled-shell request',
    );
    const disabledSystemPrompt = getSystemPromptText(disabledReq);
    assert(
      disabledSystemPrompt.length > 0,
      'Expected non-empty system prompt on disabled-shell request',
    );
    assert(
      !disabledReq.tools.some((tool) => tool.function?.name === 'run_shell'),
      'run_shell must NOT be declared when disabled in Settings',
    );
    assert(
      !disabledSystemPrompt.includes('<shell-execution>'),
      '<shell-execution> must NOT be injected when disabled in Settings',
    );
    await disabledChat.close();

    // Re-enable virtual shell, verify strictReadOnly preserved, then restore defaults cleanly
    await settings.bringToFront();
    await enabledSwitch.click();
    await strictRadio.waitFor({ state: 'visible' });
    assert.equal(await strictRadio.getAttribute('aria-checked'), 'true', 'strictReadOnly must be preserved across disable/enable');
    await readwriteRadio.click();
    await waitFor(async () => {
      const { virtualShellSettings: stored } = await worker.evaluate(() => chrome.storage.local.get('virtualShellSettings'));
      return stored?.enabled === true && stored?.strictReadOnly === false;
    }, 'default virtualShellSettings restored via Settings UI');
    await section.locator('[role="radio"][value="readwrite"][aria-checked="true"]').waitFor({ state: 'visible' });
    console.log('PASS [settings]: Settings UI layout (incl. 480px), reference, persistence, disabled prompt/tool sync, and default restore verified');

    // ─── [phase2-cow-undo] CoW Changed-Files Badges (+ / ~ / -), One-Click Undo & Conflict Overwrite ───
    await chat.bringToFront();
    await sendPrompt(chat, 'SMOKE_SCENARIO_COW_SETUP: seed obsolete.txt for delete + undo coverage');
    await approveLatestOnce(chat, 3);
    await chat.getByText('DONE_COW_SETUP', { exact: true }).waitFor();
    await waitForTurnIdle(chat);

    const obsoletePath = `/workspaces/${sessionId}/obsolete.txt`;
    await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, obsoletePath);
      return rec.exists && rec.text === 'keep-me\n';
    }, 'cebian-vfs IndexedDB flush for obsolete.txt');

    await sendPrompt(chat, 'SMOKE_SCENARIO_COW_UNDO: modify report.md, create draft.txt, delete obsolete.txt then undo');
    await approveLatestOnce(chat, 4);
    await chat.getByText('DONE_COW_UNDO', { exact: true }).waitFor();
    await waitForTurnIdle(chat);

    const cardCowUndo = chat.getByTestId('shell-tool-card').nth(9);
    assert.equal(await cardCowUndo.getAttribute('data-status'), 'done');
    assert.equal(await cardCowUndo.getAttribute('data-exit-code'), '0');
    await cardCowUndo.getByTestId('shell-card-changes').waitFor({ state: 'visible' });
    assert.equal(await cardCowUndo.getByTestId('shell-card-changes-created').innerText(), '+1 created');
    assert.equal(await cardCowUndo.getByTestId('shell-card-changes-modified').innerText(), '~1 modified');
    assert.equal(await cardCowUndo.getByTestId('shell-card-changes-deleted').innerText(), '-1 deleted');
    const changedLinks = cardCowUndo.getByTestId('shell-card-changed-file-link');
    assert.equal(await changedLinks.count(), 2, 'Expected 2 clickable changed-file chips (draft.txt + report.md)');
    const createdChip = cardCowUndo.locator('[data-testid="shell-card-changed-file-link"][data-change-kind="created"]');
    const modifiedChip = cardCowUndo.locator('[data-testid="shell-card-changed-file-link"][data-change-kind="modified"]');
    const deletedLabel = cardCowUndo.locator('[data-testid="shell-card-changed-file-label"][data-change-kind="deleted"]');
    assert((await createdChip.innerText()).includes('draft.txt'), 'Created chip must reference draft.txt');
    assert((await modifiedChip.innerText()).includes('report.md'), 'Modified chip must reference report.md');
    assert((await deletedLabel.innerText()).includes('obsolete.txt'), 'Deleted label must reference obsolete.txt');

    const draftPath = `/workspaces/${sessionId}/draft.txt`;
    const idbReportBeforeUndo = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, reportPath);
      return rec.exists && rec.text.includes('- amended: yes') ? rec : null;
    }, 'cebian-vfs IndexedDB flush for amended report.md');
    assert(idbReportBeforeUndo.text.includes('- amended: yes'));
    const idbDraftBeforeUndo = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, draftPath);
      return rec.exists ? rec : null;
    }, 'cebian-vfs IndexedDB flush for draft.txt');
    assert.equal(idbDraftBeforeUndo.text, 'draft note\n');
    await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, obsoletePath);
      return rec.exists === false;
    }, 'cebian-vfs IndexedDB deletion for obsolete.txt');

    // Click one-click CoW Undo button and verify VFS restoration (modified + created + deleted) in real IndexedDB
    await cardCowUndo.getByTestId('shell-card-undo').click();
    await cardCowUndo.getByTestId('shell-card-undone').waitFor({ state: 'visible' });
    assert.equal(await cardCowUndo.getByTestId('shell-card-undone').innerText(), 'Undone');

    const idbReportAfterUndo = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, reportPath);
      return rec.exists && rec.text === EXPECTED_REPORT_CONTENT ? rec : null;
    }, 'cebian-vfs IndexedDB restoration for report.md after undo');
    assert.equal(idbReportAfterUndo.text, EXPECTED_REPORT_CONTENT, 'report.md must be restored to exact pre-command bytes');
    await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, draftPath);
      return rec.exists === false;
    }, 'cebian-vfs IndexedDB removal for draft.txt after undo');
    const idbObsoleteRestored = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, obsoletePath);
      return rec.exists && rec.text === 'keep-me\n' ? rec : null;
    }, 'cebian-vfs IndexedDB restoration for deleted obsolete.txt after undo');
    assert.equal(idbObsoleteRestored.text, 'keep-me\n');

    // CoW Undo conflict detection & "Overwrite anyway" confirmation flow
    await sendPrompt(chat, 'SMOKE_SCENARIO_COW_CONFLICT_1: overwrite obsolete.txt with v2');
    await approveLatestOnce(chat, 5);
    await chat.getByText('DONE_COW_CONFLICT_1', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    const cardConflict1 = chat.getByTestId('shell-tool-card').nth(10);

    await sendPrompt(chat, 'SMOKE_SCENARIO_COW_CONFLICT_2: overwrite obsolete.txt again with v3');
    await approveLatestOnce(chat, 6);
    await chat.getByText('DONE_COW_CONFLICT_2', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, obsoletePath);
      return rec.exists && rec.text === 'v3\n';
    }, 'cebian-vfs IndexedDB flush for v3 obsolete.txt');

    await cardConflict1.getByTestId('shell-card-undo').click();
    await cardConflict1.getByTestId('shell-card-undo-conflict').waitFor({ state: 'visible' });
    const conflictListText = await cardConflict1.getByTestId('shell-card-undo-conflict-files').innerText();
    assert(conflictListText.includes('obsolete.txt'), `Expected obsolete.txt in conflict list, got: ${conflictListText}`);
    const idbBeforeForce = await readVfsFromIndexedDb(chat, obsoletePath);
    assert.equal(idbBeforeForce.text, 'v3\n', 'Conflict warning must not overwrite file before confirmation');

    await cardConflict1.getByTestId('shell-card-undo-force').click();
    await cardConflict1.getByTestId('shell-card-undone').waitFor({ state: 'visible' });
    await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, obsoletePath);
      return rec.exists && rec.text === 'keep-me\n';
    }, 'cebian-vfs IndexedDB force-overwrite restoration for obsolete.txt');
    console.log('PASS [phase2-cow-undo]: CoW badges (+1/~1/-1), clean undo (+/~/- restored in IDB), and conflict detection + Overwrite anyway verified');

    // ─── [phase2-builtins] Real MV3 Offscreen office2txt + pdf2txt (-p) + emit Artifact Pinning ───
    await sendPrompt(chat, 'SMOKE_SCENARIO_SEED_DOCS: seed minimal demo.ipynb and 2-page demo.pdf into workspace');
    await approveLatestOnce(chat, 7);
    await chat.getByText('DONE_SEED_DOCS', { exact: true }).waitFor();
    await waitForTurnIdle(chat);

    const cardSeedDocs = chat.getByTestId('shell-tool-card').nth(12);
    assert.equal(await cardSeedDocs.getAttribute('data-status'), 'done');
    assert.equal(await cardSeedDocs.getAttribute('data-exit-code'), '0');
    await waitFor(async () => {
      const nb = await readVfsFromIndexedDb(chat, `/workspaces/${sessionId}/demo.ipynb`);
      const pdf = await readVfsFromIndexedDb(chat, `/workspaces/${sessionId}/demo.pdf`);
      return nb.exists && nb.text.includes('hello-office from mv3 offscreen') && pdf.exists && pdf.text.startsWith('%PDF-1.4');
    }, 'cebian-vfs IndexedDB flush for demo.ipynb and demo.pdf');

    await sendPrompt(chat, 'SMOKE_SCENARIO_OFFICE2TXT: extract demo.ipynb through real MV3 offscreen document');
    await chat.getByText('DONE_OFFICE2TXT', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    assert.equal(await approvalCount(), 7, 'Readonly office2txt | grep pipeline must NOT trigger approval under assist');

    const cardOffice2Txt = chat.getByTestId('shell-tool-card').nth(13);
    assert.equal(await cardOffice2Txt.getAttribute('data-status'), 'done');
    assert.equal(await cardOffice2Txt.getAttribute('data-exit-code'), '0');
    await cardOffice2Txt.getByTestId('shell-card-toggle').click();
    const officeStdout = await cardOffice2Txt.getByTestId('shell-card-stdout').innerText();
    assert(
      officeStdout.includes('hello-office from mv3 offscreen'),
      `Expected real MV3 offscreen office2txt stdout, got: ${officeStdout}`,
    );

    await sendPrompt(chat, 'SMOKE_SCENARIO_PDF2TXT: extract page 2 of demo.pdf through real MV3 offscreen pdf.js');
    await chat.getByText('DONE_PDF2TXT', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    assert.equal(await approvalCount(), 7, 'Readonly pdf2txt -p 2 must NOT trigger approval under assist');

    const cardPdf2Txt = chat.getByTestId('shell-tool-card').nth(14);
    assert.equal(await cardPdf2Txt.getAttribute('data-status'), 'done');
    assert.equal(await cardPdf2Txt.getAttribute('data-exit-code'), '0');
    await cardPdf2Txt.getByTestId('shell-card-toggle').click();
    const pdfStdout = await cardPdf2Txt.getByTestId('shell-card-stdout').innerText();
    assert(
      pdfStdout.includes('hello-pdf-page-two') && !pdfStdout.includes('hello-pdf-page-one'),
      `Expected page-2-only real MV3 offscreen pdf2txt stdout, got: ${pdfStdout}`,
    );

    await sendPrompt(chat, 'SMOKE_SCENARIO_EMIT: create summary.csv + aux.txt and emit summary.csv');
    await approveLatestOnce(chat, 8);
    await chat.getByText('DONE_EMIT', { exact: true }).waitFor();
    await waitForTurnIdle(chat);

    const cardEmit = chat.getByTestId('shell-tool-card').nth(15);
    assert.equal(await cardEmit.getAttribute('data-status'), 'done');
    assert.equal(await cardEmit.getAttribute('data-exit-code'), '0');
    const emitArtifactRow = cardEmit.getByTestId('shell-card-artifact');
    await emitArtifactRow.waitFor({ state: 'visible' });
    const emitArtifactLink = emitArtifactRow.locator('a');
    assert.equal(
      await emitArtifactLink.innerText(),
      'summary.csv',
      'emit summary.csv must pin summary.csv even when aux.txt was written afterward',
    );
    const emitArtifactHref = await emitArtifactLink.getAttribute('href');
    assert(
      emitArtifactHref?.endsWith(`/vfs.html#/workspaces/${sessionId}/summary.csv`),
      `Unexpected emit artifact href: ${emitArtifactHref}`,
    );
    const emitDownloadBtn = cardEmit.getByTestId('shell-card-artifact-download');
    assert(await emitDownloadBtn.isEnabled(), 'Emitted summary.csv Download button must be enabled');
    const idbSummaryCsv = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, `/workspaces/${sessionId}/summary.csv`);
      return rec.exists ? rec : null;
    }, 'cebian-vfs IndexedDB flush for summary.csv');
    assert.equal(idbSummaryCsv.text, 'k,v\na,1\n');

    // Seed real binary demo.docx (anydoc-wasm) and demo.xlsx (SheetJS) via shell-terminal IPC and verify real MV3 Offscreen extraction + abort recovery
    const seedDocxRes = await execTerminalIpc(chat, sessionId, `printf '%s' '${demoDocxBase64}' | base64 -d > demo.docx`);
    assert(seedDocxRes?.ok && seedDocxRes.result?.exitCode === 0, `Failed to seed demo.docx: ${JSON.stringify(seedDocxRes)}`);
    const seedXlsxRes = await execTerminalIpc(chat, sessionId, `printf '%s' '${demoXlsxBase64}' | base64 -d > demo.xlsx`);
    assert(seedXlsxRes?.ok && seedXlsxRes.result?.exitCode === 0, `Failed to seed demo.xlsx: ${JSON.stringify(seedXlsxRes)}`);

    await sendPrompt(chat, 'SMOKE_SCENARIO_DOCX_EXTRACT: extract real binary demo.docx via MV3 offscreen anydoc-wasm');
    await chat.getByText('DONE_DOCX_EXTRACT', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    assert.equal(await approvalCount(), 8, 'Readonly office2txt demo.docx must NOT trigger approval under assist');
    const cardDocx = chat.getByTestId('shell-tool-card').last();
    assert.equal(await cardDocx.getAttribute('data-status'), 'done');
    assert.equal(await cardDocx.getAttribute('data-exit-code'), '0');
    await cardDocx.getByTestId('shell-card-toggle').click();
    const docxStdout = await cardDocx.getByTestId('shell-card-stdout').innerText();
    assert(
      docxStdout.includes('hello-docx-wasm from mv3 offscreen'),
      `Expected real MV3 offscreen anydoc-wasm .docx stdout, got: ${docxStdout}`,
    );

    await sendPrompt(chat, 'SMOKE_SCENARIO_XLSX_EXTRACT: extract real binary demo.xlsx via MV3 offscreen SheetJS');
    await chat.getByText('DONE_XLSX_EXTRACT', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    assert.equal(await approvalCount(), 8, 'Readonly office2txt demo.xlsx must NOT trigger approval under assist');
    const cardXlsx = chat.getByTestId('shell-tool-card').last();
    assert.equal(await cardXlsx.getAttribute('data-status'), 'done');
    assert.equal(await cardXlsx.getAttribute('data-exit-code'), '0');
    await cardXlsx.getByTestId('shell-card-toggle').click();
    const xlsxStdout = await cardXlsx.getByTestId('shell-card-stdout').innerText();
    assert(
      xlsxStdout.includes('East') && xlsxStdout.includes('420'),
      `Expected real MV3 offscreen .xlsx stdout with East & 420, got: ${xlsxStdout}`,
    );

    // Mid-extraction Abort + clean Offscreen worker recovery check
    const abortProbe = await chat.evaluate(async (sid) => {
      const rid = `smoke-abort-extract-${Date.now()}`;
      const execPromise = chrome.runtime.sendMessage({
        kind: 'cebian:shell-terminal',
        action: 'exec',
        sessionId: sid,
        requestId: rid,
        command: 'office2txt demo.docx',
      });
      const cancelRes = await chrome.runtime.sendMessage({
        kind: 'cebian:shell-terminal',
        action: 'cancel',
        requestId: rid,
      });
      const execRes = await execPromise;
      const recoveryRes = await chrome.runtime.sendMessage({
        kind: 'cebian:shell-terminal',
        action: 'exec',
        sessionId: sid,
        requestId: `${rid}-recover`,
        command: 'office2txt demo.docx | grep "hello-docx-wasm"',
      });
      return { cancelRes, execRes, recoveryRes };
    }, sessionId);
    assert(abortProbe.cancelRes?.ok, `Expected cancel IPC ok: ${JSON.stringify(abortProbe.cancelRes)}`);
    assert(
      abortProbe.recoveryRes?.ok
        && abortProbe.recoveryRes.result?.exitCode === 0
        && abortProbe.recoveryRes.result?.stdout?.includes('hello-docx-wasm'),
      `Expected clean Offscreen recovery after abort, got: ${JSON.stringify(abortProbe.recoveryRes)}`,
    );
    console.log('PASS [phase2-builtins]: real Chrome MV3 Offscreen office2txt (.ipynb/.docx anydoc-wasm/.xlsx SheetJS), pdf2txt (-p 2), abort recovery, and emit summary.csv verified');

    // ─── [phase2-parallel-cow] Parallel readwrite run_shell calls in one turn (CoW FIFO isolation) ───
    await chat.locator('button[data-slot="popover-trigger"][aria-label="Approve for me"]').click();
    await chat.locator('button[data-composer-mode-option]', { hasText: 'Full access' }).click();
    await chat.locator('button[data-slot="popover-trigger"][aria-label="Full access"]').waitFor({ state: 'visible' });

    const cardsBeforeParallel = await chat.getByTestId('shell-tool-card').count();
    await sendPrompt(chat, 'SMOKE_SCENARIO_PARALLEL_COW: run two overlapping readwrite run_shell calls in one turn');
    await chat.getByText('DONE_PARALLEL_COW', { exact: true }).waitFor();
    await waitForTurnIdle(chat);

    const cardParallel1 = chat.getByTestId('shell-tool-card').nth(cardsBeforeParallel);
    const cardParallel2 = chat.getByTestId('shell-tool-card').nth(cardsBeforeParallel + 1);
    assert.equal(await cardParallel1.getAttribute('data-status'), 'done');
    assert.equal(await cardParallel2.getAttribute('data-status'), 'done');
    const idbParallel = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, `/workspaces/${sessionId}/parallel.txt`);
      return rec.exists && rec.text === 'v2\n' ? rec : null;
    }, 'cebian-vfs IndexedDB flush for parallel.txt=v2');
    assert.equal(idbParallel.text, 'v2\n');

    // Clicking Undo on Call 1 must detect conflict because Call 2 wrote v2 afterward
    await cardParallel1.getByTestId('shell-card-undo').click();
    await cardParallel1.getByTestId('shell-card-undo-conflict').waitFor({ state: 'visible' });
    const parallelConflictText = await cardParallel1.getByTestId('shell-card-undo-conflict-files').innerText();
    assert(parallelConflictText.includes('parallel.txt'), `Expected parallel.txt conflict, got: ${parallelConflictText}`);
    await cardParallel1.getByTestId('shell-card-undo-cancel').click();
    await cardParallel1.getByTestId('shell-card-undo-conflict').waitFor({ state: 'detached' });

    // Switch back to Approve for me (assist)
    await chat.locator('button[data-slot="popover-trigger"][aria-label="Full access"]').click();
    await chat.locator('button[data-composer-mode-option]', { hasText: 'Approve for me' }).click();
    await chat.locator('button[data-slot="popover-trigger"][aria-label="Approve for me"]').waitFor({ state: 'visible' });
    console.log('PASS [phase2-parallel-cow]: parallel readwrite run_shell calls serialized with intact CoW conflict detection');

    // ─── [phase2-auto-task] Real unattended automatic tasks across assist / ask / full policies ───
    async function saveAndRunTask(name, instruction, approvalPolicy) {
      const saveRes = await chat.evaluate(async (payload) => (
        chrome.runtime.sendMessage({ kind: 'cebian:task-action', action: 'save', input: payload })
      ), {
        name,
        instruction,
        model: { provider: 'custom:shell-fixture', modelId: 'shell-fixture' },
        schedule: { kind: 'interval', minutes: 60, anchor: Date.now() + 3_600_000, zone: 'UTC' },
        approvalPolicy,
      });
      assert(saveRes?.ok && typeof saveRes.id === 'string', `Failed to save task ${name}: ${JSON.stringify(saveRes)}`);
      const runRes = await chat.evaluate(async (id) => (
        chrome.runtime.sendMessage({ kind: 'cebian:task-action', action: 'run', id })
      ), saveRes.id);
      assert(runRes?.ok && typeof runRes.id === 'string', `Failed to run task ${name}: ${JSON.stringify(runRes)}`);
      return { taskId: saveRes.id, runId: runRes.id };
    }

    // 1. assist + readonly diff (exitCode 1) -> unattended success without waiting
    const taskAssistRo = await saveAndRunTask('Smoke Assist RO', 'SMOKE_TASK_ASSIST_READONLY: diff snapshots', 'assist');
    const runAssistRo = await waitFor(async () => {
      const rec = await readTaskRunFromIndexedDb(chat, taskAssistRo.runId);
      return rec && rec.status !== 'running' ? rec : null;
    }, 'assist readonly task completion');
    assert.equal(runAssistRo.status, 'success', `Expected assist readonly diff exitCode 1 task to succeed, got: ${JSON.stringify(runAssistRo)}`);
    assert.equal(runAssistRo.result, 'DONE_TASK_ASSIST_READONLY');

    // 2. assist + write -> enters waiting with permission -> approve -> success + VFS file written
    const taskAssistRw = await saveAndRunTask('Smoke Assist RW', 'SMOKE_TASK_ASSIST_WRITE: write task-out.txt', 'assist');
    const runAssistRwWaiting = await waitFor(async () => {
      const rec = await readTaskRunFromIndexedDb(chat, taskAssistRw.runId);
      return rec?.status === 'waiting' && rec.permission?.requestId ? rec : null;
    }, 'assist write task to enter waiting approval state');
    const approveAssistRw = await chat.evaluate(async ({ id, requestId }) => (
      chrome.runtime.sendMessage({ kind: 'cebian:task-action', action: 'approve', id, requestId })
    ), { id: taskAssistRw.runId, requestId: runAssistRwWaiting.permission.requestId });
    assert(approveAssistRw?.ok, `Failed to approve assist write task: ${JSON.stringify(approveAssistRw)}`);
    const runAssistRwDone = await waitFor(async () => {
      const rec = await readTaskRunFromIndexedDb(chat, taskAssistRw.runId);
      return rec && rec.status !== 'running' && rec.status !== 'waiting' ? rec : null;
    }, 'assist write task completion after approval');
    assert.equal(runAssistRwDone.status, 'success', `Expected assist write task success, got: ${JSON.stringify(runAssistRwDone)}`);
    const idbTaskOut = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, `/workspaces/${runAssistRwDone.sessionId}/task-out.txt`);
      return rec.exists ? rec : null;
    }, 'assist write task-out.txt in cebian-vfs IDB');
    assert.equal(idbTaskOut.text, 'task-approved-write\n');

    // 3. ask + readonly -> enters waiting -> approve -> success
    const taskAskRo = await saveAndRunTask('Smoke Ask RO', 'SMOKE_TASK_ASK_READONLY: jq readonly', 'ask');
    const runAskRoWaiting = await waitFor(async () => {
      const rec = await readTaskRunFromIndexedDb(chat, taskAskRo.runId);
      return rec?.status === 'waiting' && rec.permission?.requestId ? rec : null;
    }, 'ask readonly task to enter waiting approval state');
    await chat.evaluate(async ({ id, requestId }) => (
      chrome.runtime.sendMessage({ kind: 'cebian:task-action', action: 'approve', id, requestId })
    ), { id: taskAskRo.runId, requestId: runAskRoWaiting.permission.requestId });
    const runAskRoDone = await waitFor(async () => {
      const rec = await readTaskRunFromIndexedDb(chat, taskAskRo.runId);
      return rec && rec.status !== 'running' && rec.status !== 'waiting' ? rec : null;
    }, 'ask readonly task completion after approval');
    assert.equal(runAskRoDone.status, 'success', `Expected ask readonly task success, got: ${JSON.stringify(runAskRoDone)}`);

    // 4. full + write -> unattended success + VFS file written
    const taskFullRw = await saveAndRunTask('Smoke Full RW', 'SMOKE_TASK_FULL_WRITE: full auto write', 'full');
    const runFullRwDone = await waitFor(async () => {
      const rec = await readTaskRunFromIndexedDb(chat, taskFullRw.runId);
      return rec && rec.status !== 'running' ? rec : null;
    }, 'full write task unattended completion');
    assert.equal(runFullRwDone.status, 'success', `Expected full write task success, got: ${JSON.stringify(runFullRwDone)}`);
    const idbFullOut = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(chat, `/workspaces/${runFullRwDone.sessionId}/full-out.txt`);
      return rec.exists ? rec : null;
    }, 'full write full-out.txt in cebian-vfs IDB');
    assert.equal(idbFullOut.text, 'task-full-auto\n');
    console.log('PASS [phase2-auto-task]: real unattended automatic tasks verified across assist (readonly exit 1 + write approval), ask (readonly approval), and full (unattended write)');

    // ─── [phase2-context] Persistent Session Context (cwd + export across calls) ───
    await sendPrompt(chat, 'SMOKE_SCENARIO_CTX_SETUP: create sub dir, cd into it, and export E2E_TAG');
    await approveLatestOnce(chat, 9);
    await chat.getByText('DONE_CTX_SETUP', { exact: true }).waitFor();
    await waitForTurnIdle(chat);

    const cardCtxSetup = chat.getByTestId('shell-tool-card').last();
    assert.equal(await cardCtxSetup.getAttribute('data-status'), 'done');
    assert.equal(await cardCtxSetup.getAttribute('data-exit-code'), '0');

    await sendPrompt(chat, 'SMOKE_SCENARIO_CTX_VERIFY: verify persisted cwd and E2E_TAG');
    await chat.getByText('DONE_CTX_VERIFY', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    assert.equal(await approvalCount(), 9, 'Readonly pwd && echo "$E2E_TAG" must NOT trigger approval under assist');

    const cardCtxVerify = chat.getByTestId('shell-tool-card').last();
    assert.equal(await cardCtxVerify.getAttribute('data-status'), 'done');
    assert.equal(await cardCtxVerify.getAttribute('data-exit-code'), '0');
    await cardCtxVerify.getByTestId('shell-card-toggle').click();
    assert.equal((await cardCtxVerify.getByTestId('shell-card-cwd').innerText()).trim(), 'sub');
    const ctxStdout = await cardCtxVerify.getByTestId('shell-card-stdout').innerText();
    assert(
      ctxStdout.includes(`/workspaces/${sessionId}/sub`),
      `Expected persisted /sub in pwd output: ${ctxStdout}`,
    );
    assert(
      ctxStdout.includes('cebian-ok'),
      `Expected persisted export E2E_TAG=cebian-ok in stdout: ${ctxStdout}`,
    );
    console.log('PASS [phase2-context]: persistent session cwd (/sub) & export E2E_TAG=cebian-ok verified across consecutive run_shell calls');

    // Run a multi-line readonly command in sub so Phase 3 handoff proves newline preservation + sub cwd persistence
    await sendPrompt(chat, 'SMOKE_SCENARIO_MULTILINE_CTX: run multi-line readonly command in sub');
    await chat.getByText('DONE_MULTILINE_CTX', { exact: true }).waitFor();
    await waitForTurnIdle(chat);
    const cardMultiline = chat.getByTestId('shell-tool-card').last();
    assert.equal(await cardMultiline.getAttribute('data-status'), 'done');
    await cardMultiline.getByTestId('shell-card-toggle').click();

    // ─── [phase3-vfs-terminal] Chat Card Handoff + VFS TerminalDrawer Exec/Tab/History/Ctrl+C/Links/FileView/IframeResize/Toggle/Reset ───
    const openTerminalLink = cardMultiline.getByTestId('shell-card-open-terminal');
    await openTerminalLink.waitFor({ state: 'visible' });
    const openTerminalHref = await openTerminalLink.getAttribute('href');
    assert(
      openTerminalHref && openTerminalHref.includes('terminal=1') && openTerminalHref.includes('cwd=sub'),
      `Unexpected Open in workspace terminal href: ${openTerminalHref}`,
    );

    const [vfsTermPage] = await Promise.all([
      context.waitForEvent('page'),
      openTerminalLink.click(),
    ]);
    attachPageGuards(vfsTermPage, 'vfs-terminal');
    await vfsTermPage.waitForLoadState('domcontentloaded');

    const drawer = vfsTermPage.getByTestId('vfs-terminal-drawer');
    await drawer.waitFor({ state: 'visible' });
    const termInput = vfsTermPage.getByTestId('vfs-terminal-input');
    await waitFor(
      async () => (await termInput.inputValue()) === MULTILINE_CTX_COMMAND,
      'TerminalDrawer to pre-fill multi-line command with newlines intact from chat card handoff',
    );
    assert((await termInput.inputValue()).includes('\n'), 'Multi-line handoff command must preserve newline characters in textarea');
    assert.equal(
      await vfsTermPage.evaluate(() => window.location.search),
      '',
      'VFS page must strip terminal launch query params from location.search after consumption',
    );
    assert.equal(
      await vfsTermPage.getByTestId('vfs-terminal-entry').count(),
      0,
      'Pre-filled command from handoff must NOT auto-execute',
    );
    const termCwdBadge = vfsTermPage.getByTestId('vfs-terminal-cwd');
    await waitFor(
      async () => (await termCwdBadge.innerText()).trim() === 'sub',
      'TerminalDrawer cwd badge to show sub',
    );
    // 等待 DirView 渲染完成（展示当前 sub 目录的 `..` 返回行）
    await vfsTermPage.locator('main').getByText('..', { exact: true }).waitFor({ state: 'visible' });

    // Execute file-creating command inside TerminalDrawer and verify exit 0 + DirView auto-refresh + IDB
    await termInput.click();
    await termInput.fill(TERMINAL_CREATE_COMMAND);
    await termInput.press('Enter');

    const termEntry0 = vfsTermPage.getByTestId('vfs-terminal-entry').nth(0);
    await waitFor(
      async () => (await termEntry0.getAttribute('data-status')) === 'done',
      'TerminalDrawer create command completion',
    );
    assert.equal(await termEntry0.getByTestId('vfs-terminal-entry-exit').count(), 0, 'Expected exit 0 for terminal write command');
    assert.equal(await termEntry0.getByTestId('vfs-terminal-entry-error').count(), 0, 'Expected no error for terminal write command');
    await vfsTermPage.locator('main').getByText('terminal-created.txt', { exact: true }).waitFor({ state: 'visible' });

    const terminalCreatedPath = `/workspaces/${sessionId}/sub/terminal-created.txt`;
    const idbTerminalCreated = await waitFor(async () => {
      const rec = await readVfsFromIndexedDb(vfsTermPage, terminalCreatedPath);
      return rec.exists ? rec : null;
    }, 'cebian-vfs IndexedDB flush for terminal-created.txt');
    assert.equal(idbTerminalCreated.text, 'from-terminal\n');

    // Verify Tab path completion against real LightningFS IndexedDB + stdout rendering via cat
    await termInput.fill('cat term');
    await termInput.press('Tab');
    await waitFor(
      async () => (await termInput.inputValue()) === 'cat terminal-created.txt ',
      'TerminalDrawer Tab path completion to expand "cat term" to "cat terminal-created.txt "',
    );
    await termInput.press('Enter');
    const termEntry1 = vfsTermPage.getByTestId('vfs-terminal-entry').nth(1);
    await waitFor(
      async () => (await termEntry1.getAttribute('data-status')) === 'done',
      'TerminalDrawer Tab-completed cat command completion',
    );
    assert.equal(await termEntry1.getByTestId('vfs-terminal-entry-exit').count(), 0, 'Expected exit 0 for cat terminal-created.txt');
    assert.equal((await termEntry1.getByTestId('vfs-terminal-entry-stdout').innerText()).trim(), 'from-terminal');

    // Verify ArrowUp command history recalls the previous command
    await termInput.press('ArrowUp');
    assert.equal(await termInput.inputValue(), 'cat terminal-created.txt', 'ArrowUp must recall last command');
    await termInput.press('ArrowDown');
    assert.equal(await termInput.inputValue(), '', 'ArrowDown must return to empty draft');

    // Verify Ctrl+C cancels an in-flight sleep command cleanly
    await termInput.fill('sleep 10');
    await termInput.press('Enter');
    await vfsTermPage.getByTestId('vfs-terminal-stop').waitFor({ state: 'visible' });
    await termInput.press('Control+c');
    const termEntry2 = vfsTermPage.getByTestId('vfs-terminal-entry').nth(2);
    await waitFor(
      async () => (await termEntry2.getAttribute('data-status')) === 'cancelled',
      'TerminalDrawer Ctrl+C cancellation of sleep 10',
    );
    await termEntry2.getByTestId('vfs-terminal-entry-cancelled').waitFor({ state: 'visible' });

    // Verify clickable workspace link in terminal output navigates VFS preview to terminal-created.txt
    await termInput.fill('ls terminal-created.txt');
    await termInput.press('Enter');
    const termEntry3 = vfsTermPage.getByTestId('vfs-terminal-entry').nth(3);
    await waitFor(
      async () => (await termEntry3.getAttribute('data-status')) === 'done',
      'TerminalDrawer ls command completion',
    );
    const outputLink = termEntry3.getByTestId('terminal-output-link').first();
    await outputLink.waitFor({ state: 'visible' });
    await outputLink.click();
    await waitFor(
      async () => (await vfsTermPage.locator('main').innerText()).includes('from-terminal'),
      'Clicking terminal output workspace link to navigate VFS preview to terminal-created.txt',
    );

    // Verify FileView live silent refresh when overwriting currently viewed terminal-created.txt from TerminalDrawer
    await termInput.fill('printf "from-terminal-updated\\n" > terminal-created.txt');
    await termInput.press('Enter');
    await waitFor(
      async () => (await vfsTermPage.locator('main').innerText()).includes('from-terminal-updated'),
      'FileView to silently refresh when currently viewed file is overwritten from TerminalDrawer',
    );

    // Verify TerminalDrawer blocks escaping symlink creation (security boundary)
    await termInput.fill('ln -s /home/user/.cebian/memories leak-mem');
    await termInput.press('Enter');
    await waitFor(async () => {
      const last = vfsTermPage.getByTestId('vfs-terminal-entry').last();
      return (await last.getAttribute('data-status')) === 'error';
    }, 'TerminalDrawer to security-block escaping symlink creation');

    // Verify quoted/space Tab completion AND symlink traversal refusal on Tab completion
    await termInput.fill('printf "spaced ok\\n" > "my report.txt" && ln -s .. link-parent');
    await termInput.press('Enter');
    await waitFor(async () => {
      const last = vfsTermPage.getByTestId('vfs-terminal-entry').last();
      return (await last.getAttribute('data-status')) === 'done';
    }, 'TerminalDrawer space-filename & in-workspace symlink setup completion');

    await termInput.fill('cat "my r');
    await termInput.press('Tab');
    await waitFor(
      async () => (await termInput.inputValue()) === 'cat "my report.txt" ',
      'Tab completion inside quotes for filename containing spaces',
    );
    await termInput.fill('cat link-parent/');
    await termInput.press('Tab');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(
      await termInput.inputValue(),
      'cat link-parent/',
      'Tab completion must refuse symlink traversal',
    );
    assert.equal(
      await vfsTermPage.getByTestId('vfs-terminal-candidates').count(),
      0,
      'Tab completion over symlink must expose zero candidates',
    );

    // Verify HtmlPreview iframe drag resize & clean document.body.style.userSelect restoration
    await termInput.fill('printf "<!doctype html><html><body><h1>Iframe Resize Test</h1></body></html>\\n" > preview.html && ls preview.html');
    await termInput.press('Enter');
    await waitFor(async () => {
      const last = vfsTermPage.getByTestId('vfs-terminal-entry').last();
      return (await last.getAttribute('data-status')) === 'done';
    }, 'TerminalDrawer preview.html creation completion');
    const htmlLink = vfsTermPage.getByTestId('vfs-terminal-entry').last().getByTestId('terminal-output-link').first();
    await htmlLink.waitFor({ state: 'visible' });
    await htmlLink.click();
    await vfsTermPage.locator('main iframe').waitFor({ state: 'visible' });

    // Click "Reset sandbox" and verify cwd resets from sub -> / and E2E_TAG is cleared
    assert.equal((await termCwdBadge.innerText()).trim(), 'sub', 'cwd must still be sub before Reset sandbox');
    const resetBtn = vfsTermPage.getByTestId('vfs-terminal-reset');
    await resetBtn.click();
    await waitFor(
      async () => (await termCwdBadge.innerText()).trim() === '/',
      'TerminalDrawer cwd badge to reset to /',
    );
    await waitFor(
      async () => !(await resetBtn.isDisabled()),
      'TerminalDrawer reset button to re-enable after reset completes',
    );

    await termInput.fill('pwd && echo "TAG=${E2E_TAG:-unset}"');
    await termInput.press('Enter');
    const termEntryPostReset = vfsTermPage.getByTestId('vfs-terminal-entry').last();
    await waitFor(
      async () => (await termEntryPostReset.getAttribute('data-status')) === 'done',
      'TerminalDrawer post-reset verification command completion',
    );
    assert.equal(await termEntryPostReset.getByTestId('vfs-terminal-entry-exit').count(), 0, 'Expected exit 0 after reset');
    const postResetStdout = await termEntryPostReset.getByTestId('vfs-terminal-entry-stdout').innerText();
    assert(
      postResetStdout.includes(`/workspaces/${sessionId}\n`) && !postResetStdout.includes(`/workspaces/${sessionId}/sub`),
      `Expected cwd reset to workspace root in stdout, got: ${postResetStdout}`,
    );
    assert(postResetStdout.includes('TAG=unset'), `Expected E2E_TAG cleared after reset, got: ${postResetStdout}`);

    // Verify drag resize handle updates TerminalDrawer height cleanly over an open HtmlPreview iframe & restores userSelect
    const beforeResizeBox = await drawer.boundingBox();
    const resizeHandle = vfsTermPage.getByTestId('vfs-terminal-resize');
    const handleBox = await resizeHandle.boundingBox();
    assert(beforeResizeBox && handleBox, 'Expected bounding boxes for TerminalDrawer and resize handle');
    const dragStartX = handleBox.x + handleBox.width / 2;
    const dragStartY = handleBox.y + handleBox.height / 2;
    await vfsTermPage.mouse.move(dragStartX, dragStartY);
    await vfsTermPage.mouse.down();
    await vfsTermPage.mouse.move(dragStartX, dragStartY - 60, { steps: 6 });
    await vfsTermPage.mouse.up();
    await waitFor(async () => {
      const afterBox = await drawer.boundingBox();
      return Boolean(afterBox && afterBox.height >= beforeResizeBox.height + 40);
    }, 'TerminalDrawer height to increase after dragging resize handle upward over HtmlPreview iframe');
    assert.equal(
      await vfsTermPage.evaluate(() => document.body.style.userSelect),
      '',
      'document.body.style.userSelect must be restored after iframe drag resize',
    );

    // Move into a non-root directory before closing so toolbar reopen non-vacuously proves background cwd hydration
    await vfsTermPage.getByTestId('vfs-terminal-input').fill('cd sub');
    await vfsTermPage.getByTestId('vfs-terminal-input').press('Enter');
    await waitFor(
      async () => (await vfsTermPage.getByTestId('vfs-terminal-cwd').innerText()).trim() === 'sub',
      'TerminalDrawer cwd badge to update to sub before toolbar toggle test',
    );

    // Verify Toolbar toggle closes and reopens TerminalDrawer without re-injecting consumed handoff prefill
    const toolbarToggle = vfsTermPage.getByTestId('vfs-toolbar-terminal-toggle');
    await toolbarToggle.click();
    await drawer.waitFor({ state: 'detached' });
    await toolbarToggle.click();
    await drawer.waitFor({ state: 'visible' });
    assert.equal(
      await vfsTermPage.getByTestId('vfs-terminal-input').inputValue(),
      '',
      'Reopening TerminalDrawer via toolbar must NOT re-fill consumed handoff command',
    );
    await waitFor(
      async () => (await vfsTermPage.getByTestId('vfs-terminal-cwd').innerText()).trim() === 'sub',
      'Reopened TerminalDrawer cwd badge to hydrate as sub from background state',
    );

    if (!keepOpen) {
      await vfsTermPage.close();
    }
    console.log('PASS [phase3-vfs-terminal]: handoff prefill/query-strip, exec + DirView auto-refresh, Tab completion, history, Ctrl+C cancel, clickable link preview, Reset sandbox -> /, drag resize, and toolbar toggle verified');

    // ─── [health] Zero uncaught extension page errors or Service Worker crashes ───
    assert.deepEqual(pageErrors, [], `Uncaught extension page errors: ${JSON.stringify(pageErrors)}`);
    assert.equal(workerCrashed, false, 'Extension Service Worker must not crash during smoke run');
    console.log('PASS [health]: zero uncaught extension page errors and zero Service Worker crashes');

    if (keepOpen) {
      await chat.bringToFront();
      console.log(`DEMO OPEN ${chat.url()} | settings ${settings.url()} | profile ${profile}`);
      await new Promise((resolve) => context.once('close', resolve));
    }
  } catch (error) {
    if (closing) return;
    if (keepOpen && context) {
      const targetPage = context.pages().at(-1);
      if (targetPage) {
        const failurePath = path.join(profile, 'failure.png');
        try {
          await targetPage.screenshot({ path: failurePath });
          savedFailureScreenshot = true;
          console.error(`Saved failure screenshot: ${failurePath}`);
        } catch {
          // Best-effort failure screenshot; never mask the original error.
        }
      }
    }
    throw error;
  } finally {
    process.off('SIGINT', handleTerminationSignal);
    process.off('SIGTERM', handleTerminationSignal);
    await cleanup();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
