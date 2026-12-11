// Run after pnpm build. Pass --keep-open to leave a headed, isolated demo running.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, X509Certificate } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const extension = path.join(root, '.output/chrome-mv3');
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || path.join(root, '.scratch/browser-smoke/node_modules/playwright-core'));
const keepOpen = process.argv.includes('--keep-open');
const attempts = [];
const modelMessages = [];
const unavailable = new Set();
const fixtureToken = 'fixture-only-mcp-bearer';
const fixtures = {
  'mcp-chat': ['search_notes', 'list_notes', 'open_note'],
  'mcp-manual': ['lookup_fixture'],
  'mcp-import': ['list_examples', 'read_example'],
};

function modelReply(res, request) {
  const lastUserIndex = request.messages.findLastIndex(message => message.role === 'user');
  const callId = `setup-call-${lastUserIndex}`;
  const called = request.messages.slice(lastUserIndex + 1).some(message => message.role === 'tool' && message.tool_call_id === callId);
  const enabled = request.tools?.some(tool => tool.function?.name === 'prepare_mcp_setup');
  const latest = request.messages.findLast(message => message.role === 'user');
  const previewRequested = /Preview the MCP configuration I supplied|预览我提供的 MCP 配置|預覽我提供的 MCP 設定/u.test(JSON.stringify(latest));
  const setup = !called && enabled && previewRequested;
  const chunks = setup ? [
    [{ role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'prepare_mcp_setup', arguments: '{}' } }] }, null],
    [{}, 'tool_calls'],
  ] : [[{ role: 'assistant', content: 'See the MCP setup card for the connection result.' }, null], [{}, 'stop']];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of chunks) {
    res.write(`data: ${JSON.stringify({ id: 'setup-fixture', object: 'chat.completion.chunk', created: 1, model: 'setup-fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

async function fixture(req, res) {
  try {
    const route = req.url.slice(1);
    if (route === 'configuration') {
      const configuration = JSON.stringify({ mcpServers: { 'Chat Notes Fixture': {
        type: 'streamable-http', url: `https://${req.headers.host}/mcp-chat`, headers: { Authorization: `Bearer ${fixtureToken}` },
      } } }, null, 2);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="en"><head><title>MCP configuration fixture</title></head><body><main><h1>MCP configuration fixture</h1><pre>${configuration}</pre></main></body></html>`);
      return;
    }
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
    if (route === 'v1/chat/completions') {
      modelMessages.push(body);
      return modelReply(res, body);
    }
    if (!(route in fixtures)) return res.writeHead(404).end();
    attempts.push({ route, method: body.method ?? req.method, at: Date.now() });
    if (route === 'mcp-chat' && req.headers.authorization !== `Bearer ${fixtureToken}`) return res.writeHead(401).end();
    if (unavailable.has(route)) return res.writeHead(503).end();
    if (req.method !== 'POST') return res.writeHead(405).end();
    if (body.id === undefined) return res.writeHead(202).end();
    const result = body.method === 'initialize'
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: route, version: '1' } }
      : body.method === 'tools/list' ? { tools: fixtures[route].map(name => ({ name, description: `Fixture ${name}`, inputSchema: { type: 'object', properties: {} } })) }
      : undefined;
    if (!result) return res.writeHead(400).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
}

async function launch(profile, origin, certificatePin) {
  const context = await chromium.launchPersistentContext(profile, {
    ...(process.env.CHROME_EXECUTABLE_PATH ? { executablePath: process.env.CHROME_EXECUTABLE_PATH } : { channel: 'chromium' }),
    headless: !keepOpen,
    timeout: 15_000,
    viewport: { width: 1280, height: 930 },
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--no-proxy-server',
      '--ignore-certificate-errors-spki-list=' + certificatePin],
  });
  context.setDefaultTimeout(15_000);
  let worker;
  try {
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 12_000 });
  } catch (error) {
    await context.close();
    throw error;
  }
  assert(worker);
  await worker.evaluate(async origin => {
    await chrome.storage.local.set({ language: 'en', customProviders: [{ id: 'setup-fixture', name: 'Setup fixture', baseUrl: origin + '/v1', models: [{ modelId: 'setup-fixture', name: 'Setup fixture', reasoning: false, toolCalling: true }] }],
      activeModel: { provider: 'custom:setup-fixture', modelId: 'setup-fixture' }, providerCredentials: { 'custom:setup-fixture': { authType: 'apiKey', apiKey: 'fixture-only' } } });
  }, origin);
  return { context, base: 'chrome-extension://' + new URL(worker.url()).host };
}

function requestCount(route, method) {
  return attempts.filter(attempt => attempt.route === route && attempt.method === method).length;
}

async function waitFor(check, description, timeout = 15_000) {
  const until = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= until) throw new Error(`Timed out: ${description}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function run() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cebian-mcp-setup-'));
  const keyPath = path.join(profile, 'mcp-test-key.pem');
  const certPath = path.join(profile, 'mcp-test-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const [key, cert] = await Promise.all([fs.readFile(keyPath), fs.readFile(certPath)]);
  const certificatePin = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const server = http.createServer(fixture);
  const tlsServer = https.createServer({ key, cert }, fixture);
  const listen = server => new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  await Promise.all([listen(server), listen(tlsServer)]);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sourceUrl = `https://127.0.0.1:${tlsServer.address().port}/configuration`;
  let context;
  let leaveOpen = false;
  try {
    ({ context } = await launch(profile, origin, certificatePin));
    const [worker] = context.serviceWorkers();
    const base = 'chrome-extension://' + new URL(worker.url()).host;
    const source = await context.newPage();
    await source.goto(sourceUrl);
    const chat = await context.newPage();
    await chat.goto(base + '/sidepanel.html');
    await chat.locator('footer .cm-content').fill('Configure this MCP from the configuration page ' + sourceUrl);
    await chat.locator('footer .cm-content').press('Enter');
    const preview = chat.getByRole('region', { name: 'MCP setup' });
    await preview.getByText('Chat Notes Fixture', { exact: true }).waitFor();
    assert(!(await preview.innerText()).includes(fixtureToken), 'Preview must mask the token');
    assert.equal(requestCount('mcp-chat', 'initialize'), 0, 'Preview cannot contact the MCP server');
    await preview.getByRole('button', { name: 'Save', exact: true }).click();
    await chat.getByText(/Connected.*3 tools found/i).waitFor();
    assert.equal(requestCount('mcp-chat', 'initialize'), 1, 'Always reuse the in-flight connection after save');
    assert.equal(requestCount('mcp-chat', 'tools/list'), 1);
    assert(modelMessages.some(request => request.tools?.some(tool => tool.function?.name === 'prepare_mcp_setup')));
    assert(!JSON.stringify(modelMessages).includes(fixtureToken), 'The token must stay outside model context');
    console.log('PASS chat: webpage → preview → one save → three discovered tools');
    if (process.argv.includes('--chat-only')) return;

    const settings = await context.newPage();
    await settings.goto(base + '/settings.html#/mcp');
    const chatRow = settings.getByRole('region', { name: 'Chat Notes Fixture', exact: true });
    await chatRow.getByText('3 tools', { exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    await settings.getByPlaceholder('e.g. weather, github, my-tools').fill('Manual Fixture');
    await settings.getByPlaceholder('https://example.com/mcp').fill(origin + '/mcp-manual');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    const manual = settings.getByRole('region', { name: 'Manual Fixture', exact: true });
    await waitFor(() => requestCount('mcp-manual', 'tools/list') > 0, 'manual save verification');
    await manual.getByText('1 tool', { exact: true }).waitFor();
    console.log('PASS settings: manual save starts verification without clicking refresh');

    await settings.getByRole('button', { name: /paste or import|paste.*json|import.*json/i }).first().click();
    await settings.locator('textarea').fill(JSON.stringify({ mcpServers: { 'Imported Fixture': { url: origin + '/mcp-import', type: 'streamable-http' } } }));
    await settings.getByRole('button', { name: /^Preview/i }).click();
    unavailable.add('mcp-import');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    const imported = settings.getByRole('region', { name: 'Imported Fixture', exact: true });
    await waitFor(() => requestCount('mcp-import', 'initialize') > 0, 'the initial import connection');
    unavailable.delete('mcp-import');
    await waitFor(() => requestCount('mcp-import', 'tools/list') > 0, 'automatic recovery of imported server', 55_000);
    await imported.getByText('2 tools', { exact: true }).waitFor();
    assert.equal(requestCount('mcp-import', 'initialize'), 2, 'The failed attempt is followed by one automatic retry');
    console.log('PASS settings: JSON import starts automatically and recovers after 503');

    await manual.getByRole('switch').click();
    await manual.getByRole('switch', { checked: false }).waitFor();
    const manualBefore = requestCount('mcp-manual', 'initialize');
    const chatBefore = requestCount('mcp-chat', 'initialize');
    const savedChatUrl = chat.url();
    await context.close();

    const relaunched = await launch(profile, origin, certificatePin);
    context = relaunched.context;
    await waitFor(() => requestCount('mcp-chat', 'initialize') > chatBefore, 'automatic recovery after restart');
    assert.equal(requestCount('mcp-manual', 'initialize'), manualBefore);
    const overview = await context.newPage();
    await overview.goto(relaunched.base + '/settings.html#/mcp');
    const paused = overview.getByRole('region', { name: 'Manual Fixture', exact: true });
    await paused.getByRole('switch', { checked: false }).waitFor();
    await paused.getByRole('switch').click();
    await waitFor(() => requestCount('mcp-manual', 'initialize') > manualBefore, 're-enabling must reconnect');
    assert.equal(attempts.filter(attempt => attempt.method === 'tools/call').length, 0);
    console.log('PASS restart: enabled services recover, manual disconnect persists, re-enable reconnects');

    if (keepOpen) {
      const demoWorker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
      await demoWorker.evaluate(() => chrome.storage.local.set({ language: 'zh_CN' }));
      const instructions = await context.newPage();
      await instructions.goto(sourceUrl);
      if (savedChatUrl.startsWith(relaunched.base)) {
        const originalChat = await context.newPage();
        await originalChat.goto(savedChatUrl);
      }
      await overview.bringToFront();
      if (process.env.MCP_SETUP_SCREENSHOT) {
        await overview.screenshot({ path: process.env.MCP_SETUP_SCREENSHOT, animations: 'disabled' });
      }
      leaveOpen = true;
      console.log(`DEMO OPEN ${overview.url()} | configuration ${sourceUrl} | profile ${profile}`);
      await new Promise(resolve => context.once('close', resolve));
    }
  } catch (error) {
    if (keepOpen && context) await context.pages().at(-1)?.screenshot({ path: path.join(profile, 'failure.png') }).catch(() => undefined);
    throw error;
  } finally {
    if (!leaveOpen) await context?.close();
    if (!keepOpen) await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    server.close();
    tlsServer.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
