// Build first (pnpm build); uses the Playwright installation used by smoke-composer.cjs.
// node scripts/smoke-mcp-catalog.cjs [--headed]
// Optional: CHROME_EXECUTABLE_PATH=… for a browser that supports unpacked extensions.
// Optional: CATALOG_EXTENSION_DIR=/absolute/path/to/chrome-mv3 to use an existing build.
// Optional: CATALOG_SCREENSHOT=/absolute/path.png. Never use a personal profile or a public service.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const extension = path.resolve(process.env.CATALOG_EXTENSION_DIR || path.join(root, '.output/chrome-mv3'));
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || path.join(root, '.scratch/browser-smoke/node_modules/playwright-core'));

// These are real Streamable HTTP exchanges with a loopback fixture, not screenshots populated
// by patching extension code. No real notes, model credentials or OAuth state are used.
const sources = ['Atlas', 'Beacon', 'Empty', 'Paused', 'Unknown'];
const tool = (name, description, flags) => ({ name, description, inputSchema: { type: 'object', properties: {} }, ...flags });
function fixtureServer(log, failing = new Set()) {
  return http.createServer(async (req, res) => {
    const parts = []; for await (const part of req) parts.push(part);
    const data = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
    log.push([req.url, data.method || req.method]);
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'Catalog seed completed.' }, null], [{}, 'stop']]) {
        res.write(`data: ${JSON.stringify({ id: 'qa', object: 'chat.completion.chunk', created: 1, model: 'qa', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n'); return;
    }
    const source = req.url.slice(1);
    if (!sources.includes(source)) return res.writeHead(404).end();
    // Keep scheduled retries outside the real-time observation window. The page clock is independent.
    if (source === 'Unknown' || failing.has(source) && data.method === 'tools/list') {
      return res.writeHead(503, { 'retry-after': '180' }).end();
    }
    if (req.method !== 'POST') return res.writeHead(405).end();
    if (data.id === undefined) return res.writeHead(202).end();
    let result;
    if (data.method === 'initialize') result = { protocolVersion: data.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: source, version: '1' } };
    else if (data.method === 'tools/list') {
      if (source === 'Empty') result = { tools: [] };
      else if (source === 'Atlas' && data.params?.cursor) result = { tools: [tool('preview', 'Atlas app preview', { title: 'Reading pane', _meta: { ui: { visibility: ['app'] } } })] };
      else result = { tools: [tool('search', `${source} keyword lookup`)], ...(source === 'Atlas' ? { nextCursor: 'page-2' } : {}) };
    } else return res.writeHead(400).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: data.id, result }));
  });
}

async function launch(profile) {
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_EXECUTABLE_PATH || undefined, channel: 'chromium',
    headless: !process.argv.includes('--headed'), viewport: { width: 1180, height: 960 },
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--no-proxy-server'],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    return { context, worker, base: 'chrome-extension://' + new URL(worker.url()).host };
  } catch (error) {
    await context.close();
    throw error;
  }
}

const requestsFor = (log, name, method) => log.filter(([route, called]) => route === '/' + name && called === method).length;
const refresh = card => card.getByRole('button', { name: 'Refresh tools', exact: true });
const status = (card, label) => card.getByRole('status').getByText(label, { exact: true });

async function waitFor(check, description, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + description);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function seed({ context, worker, base }, origin, log, failing) {
  await worker.evaluate(async ({ origin, sources }) => {
    const now = Date.now();
    await chrome.storage.local.set({ language: 'en', customProviders: [{ id: 'qa', name: 'Catalog fixture', baseUrl: origin + '/v1', models: [{ modelId: 'qa', name: 'Catalog fixture', reasoning: false, toolCalling: true }] }],
      activeModel: { provider: 'custom:qa', modelId: 'qa' }, providerCredentials: { 'custom:qa': { authType: 'apiKey', apiKey: 'loopback-only' } },
      mcpServers: sources.map(name => ({ id: name, name, schemaVersion: 1, createdAt: now, updatedAt: now, enabled: true, auth: { type: 'none' }, transport: { type: 'streamable-http', url: `${origin}/${name}` } })),
    });
  }, { origin, sources });
  for (const [name, pages] of [['Atlas', 2], ['Beacon', 1], ['Empty', 1], ['Paused', 1]]) {
    await waitFor(() => requestsFor(log, name, 'tools/list') >= pages, `automatic discovery for ${name}`);
    assert.equal(requestsFor(log, name, 'initialize'), 1);
    assert.equal(requestsFor(log, name, 'tools/list'), pages, `unexpected startup tool pages for ${name}`);
  }
  const panel = await context.newPage();
  await panel.goto(base + '/sidepanel.html');
  const composer = panel.locator('footer .cm-content');
  await composer.fill('Return the fixture acknowledgement. Do not invoke tools.'); await composer.press('Enter');
  await panel.getByText('Catalog seed completed.', { exact: true }).first().waitFor();
  for (const name of ['Atlas', 'Beacon', 'Empty', 'Paused']) {
    assert(log.some(([route, method]) => route === '/' + name && method === 'tools/list'), `No completed discovery requested for ${name}`);
  }
  assert.equal(log.filter(([route, method]) => route === '/Atlas' && method === 'tools/list').length, 2, 'Fixture must exercise both discovery pages');
  const openMcpSettings = async () => {
    await panel.locator('header button').filter({ has: panel.locator('svg.lucide-settings') }).click();
    await panel.getByRole('link', { name: 'MCP Servers', exact: true }).click();
  };
  const atlas = panel.getByRole('region', { name: 'Atlas', exact: true });
  const beacon = panel.getByRole('region', { name: 'Beacon', exact: true });
  const assertConnected = async card => {
    await status(card, 'Connected').waitFor();
    assert.equal(await card.locator('.bg-emerald-500').count(), 1);
  };
  await openMcpSettings();
  await assertConnected(atlas);
  await assertConnected(beacon);
  const beaconPagesBefore = requestsFor(log, 'Beacon', 'tools/list');
  const beaconTime = await beacon.locator('time').getAttribute('datetime');
  await refresh(beacon).click();
  await waitFor(async () => {
    const refreshedAt = await beacon.locator('time').getAttribute('datetime', { timeout: 1_000 });
    return Date.parse(refreshedAt) > Date.parse(beaconTime);
  }, 'successful Beacon refresh');
  assert.equal(requestsFor(log, 'Beacon', 'tools/list'), beaconPagesBefore + 1);
  await assertConnected(beacon);
  await panel.getByRole('button', { name: 'Back', exact: true }).first().click();
  await panel.getByRole('button', { name: 'New chat', exact: true }).click();
  await composer.fill('Start a separate conversation.'); await composer.press('Enter');
  await panel.getByText('Catalog seed completed.', { exact: true }).first().waitFor();
  const requestsBeforeReopening = log.length;
  await openMcpSettings();
  await assertConnected(atlas);
  await assertConnected(beacon);
  assert.deepEqual(log.slice(requestsBeforeReopening).filter(([route]) => !route.startsWith('/v1/')), [], 'Reopening settings must not refresh tools remotely');
  console.log('PASS: automatically connected servers stay connected after starting a new chat and reopening MCP settings.');

  const lastValidated = await atlas.locator('time').getAttribute('datetime');
  const pagesBefore = requestsFor(log, 'Atlas', 'tools/list');
  failing.add('Atlas');
  await refresh(atlas).click();
  await status(atlas, 'Reconnecting').waitFor();
  assert.equal(requestsFor(log, 'Atlas', 'tools/list'), pagesBefore + 1, 'Refresh tools must reach the MCP fixture');
  await panel.getByRole('button', { name: 'Back', exact: true }).first().click();
  await openMcpSettings();
  await status(atlas, 'Reconnecting').waitFor();
  assert.equal(await atlas.locator('.bg-emerald-500').count(), 0);
  assert.equal(await atlas.getByText('2 tools', { exact: true }).count(), 1);
  assert.equal(await atlas.locator('time').getAttribute('datetime'), lastValidated);
  await atlas.getByRole('switch').click();
  await status(atlas, 'Disconnected').waitFor();
  assert.equal(await refresh(atlas).count(), 0);

  // Backdate Atlas's next successful discovery in this isolated worker. Keep the
  // clock here until closing the browser so cached tools are still fresh for chat.
  // The restarted browser uses the real clock and reads the genuine aged snapshot.
  failing.delete('Atlas');
  const initializationsBefore = requestsFor(log, 'Atlas', 'initialize');
  await worker.evaluate(() => {
    const realNow = Date.now;
    Date.now = () => realNow() - 15 * 60_000;
  });
  await atlas.getByRole('switch').click();
  await status(atlas, 'Connected').waitFor();
  await atlas.locator('time').waitFor();
  const revalidatedAt = Date.parse(await atlas.locator('time').getAttribute('datetime'));
  assert(revalidatedAt < Date.parse(lastValidated), 'Expected the re-enabled connection to update its validation timestamp');
  assert.equal(requestsFor(log, 'Atlas', 'initialize'), initializationsBefore + 1, 'Re-enabling must automatically initialize');
  console.log('PASS: Refresh tools reaches the server, Reconnecting preserves catalog and time across reopening, and enabling a disconnected server revalidates it.');
  // Toggle through the actual config store. The snapshot must survive this edit and restart.
  const settings = await context.newPage(); await settings.goto(base + '/settings.html#/mcp');
  await settings.getByRole('region', { name: 'Paused', exact: true }).getByRole('switch').click();
  await settings.waitForFunction(async () => (await chrome.storage.local.get('mcpServers')).mcpServers.find(s => s.id === 'Paused')?.enabled === false);
  await status(settings.getByRole('region', { name: 'Paused', exact: true }), 'Disconnected').waitFor();
  const browserSources = await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'mcp_browser_config',
    extensions: { aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: true }, web: { enabled: true, origins: ['https://catalog-fixture.invalid'] } }));
  assert(browserSources?.web.enabled && browserSources.extensions.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa);
  const catalog = await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'mcp_catalog' }));
  await settings.close();
  await panel.close();
  return catalog;
}

async function verify({ context, worker, base }, log, restartOffset, savedCatalog) {
  const net = [], windows = [];
  context.on('request', req => { if (/^https?:/.test(req.url())) net.push(new URL(req.url()).origin); });
  // Also count SW attempts, including failed ones that never reach the loopback server.
  await worker.evaluate(() => {
    self.catalogQA = { externalFetch: 0, auth: 0, probes: 0, refreshes: 0, catalogReads: 0 };
    chrome.runtime.onMessage.addListener(msg => {
      if (['mcp_extension_status', 'mcp_web_tabs', 'mcp_web_status'].includes(msg?.type)) self.catalogQA.probes++;
      if (msg?.type === 'mcp_verify_connection') self.catalogQA.refreshes++;
      if (msg?.type === 'mcp_catalog') self.catalogQA.catalogReads++;
    });
    const fetchReal = self.fetch.bind(self);
    self.fetch = (source, init) => {
      if (/^https?:/.test(String(source?.url ?? source))) self.catalogQA.externalFetch++;
      return fetchReal(source, init);
    };
    const launch = chrome.identity.launchWebAuthFlow.bind(chrome.identity);
    chrome.identity.launchWebAuthFlow = (...args) => { self.catalogQA.auth++; return launch(...args); };
  });

  // Prove the worker reconnects before opening Settings. Wait for both cache commits and
  // Atlas's retry plan so startup traffic cannot leak into the passive-read baseline.
  await waitFor(() => worker.evaluate(async ({ beacon, empty }) => {
    const stored = await chrome.storage.local.get(['mcp.catalog:Beacon', 'mcp.catalog:Empty', 'mcp.recovery']);
    return stored['mcp.catalog:Beacon']?.fetchedAt > beacon && stored['mcp.catalog:Empty']?.fetchedAt > empty &&
      Number.isFinite(stored['mcp.recovery']?.Atlas?.nextRetryAt);
  }, { beacon: savedCatalog.Beacon.fetchedAt, empty: savedCatalog.Empty.fetchedAt }), 'background restart connections');
  const startup = log.slice(restartOffset);
  for (const name of ['Atlas', 'Beacon', 'Empty']) {
    assert.equal(requestsFor(startup, name, 'initialize'), 1, `startup must initialize ${name}`);
    assert.equal(requestsFor(startup, name, 'tools/list'), 1, `startup must discover ${name}`);
  }
  assert.equal(startup.filter(([route]) => route === '/Paused').length, 0, 'A disconnected server must remain offline across restart');
  assert.equal(startup.filter(([route]) => route === '/Unknown').length, 0, 'Restart must respect the pending Retry-After window');
  console.log('PASS: startup connects before Settings opens, preserves the disconnected source and respects the existing retry window.');

  const requestBaseline = log.length;
  const initialFetches = await worker.evaluate(() => self.catalogQA.externalFetch);
  net.length = 0;
  const page = await context.newPage();
  const blank = context.pages().find(p => p !== page) || await context.newPage();
  await page.bringToFront();
  context.on('page', p => windows.push(p));
  await page.goto(base + '/settings.html#/mcp');
  await page.getByText('Atlas', { exact: true }).first().waitFor();
  assert.equal(await page.getByRole('region', { name: 'Paused', exact: true }).getByRole('switch').getAttribute('aria-checked'), 'false');
  const catalog = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'mcp_catalog' }));
  assert.equal(catalog?.Atlas?.tools.length, 2, 'Catalog missing after browser restart');
  assert(catalog.Atlas.stale, 'Backdated record not marked historical');
  assert.equal(catalog.Atlas.fetchedAt, savedCatalog.Atlas.fetchedAt, 'Failed startup discovery must preserve the last successful snapshot');
  assert.deepEqual(catalog.Empty.tools, []); assert.equal(catalog.Unknown, undefined);
  assert.equal(catalog.Paused.tools.length, 1); assert.equal(catalog.Atlas.tools.find(t => t.name === 'preview').modelVisible, false);
  await checkCatalogUI(page, catalog);
  await page.getByText('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { exact: true }).waitFor();
  await page.clock.install(); await page.reload(); await page.getByText('Atlas', { exact: true }).first().waitFor();
  await blank.bringToFront(); await page.bringToFront(); await page.getByRole('button', {name:'Atlas', exact:true}).click(); await page.locator('time').first().waitFor();
  const before = await worker.evaluate(() => self.catalogQA.catalogReads);
  await page.clock.fastForward(65_000);
  await page.waitForTimeout(250);
  const { catalogReads, ...calls } = await worker.evaluate(() => self.catalogQA);
  assert(catalogReads > before, 'Visible catalog must perform its scheduled local read');
  assert.deepEqual(
    { ...calls, externalFetch: calls.externalFetch - initialFetches, newWindows: windows.length, fixtureRequests: log.length - requestBaseline, net },
    { externalFetch: 0, auth: 0, probes: 0, refreshes: 0, newWindows: 0, fixtureRequests: 0, net: [] },
  );
  console.log('PASS: opening, expanding, searching, sorting, reload, refocus and 65 seconds of page-clock time add no HTTP requests, probes, refreshes or authorization windows.');
}

async function checkCatalogUI(page, catalog) {
  const card = name => page.getByRole('region', { name, exact: true });
  await card('Empty').getByText('0 tools', { exact: true }).waitFor();
  await card('Unknown').getByText('No catalog yet', { exact: true }).waitFor();
  await status(card('Empty'), 'Connected · no tools').waitFor();
  await status(card('Paused'), 'Disconnected').waitFor();
  assert.equal(await refresh(card('Paused')).count(), 0);
  await status(card('Unknown'), 'Reconnecting').waitFor();
  await status(card('Beacon'), 'Connected').waitFor();
  const atlas = card('Atlas');
  await status(atlas, 'Reconnecting').waitFor();
  const toggle = atlas.getByRole('button', { name: 'Atlas', exact: true });
  await toggle.focus(); await page.keyboard.press('Enter');
  await atlas.getByText('Historical catalog', { exact: true }).waitFor();
  await atlas.getByText('Model-visible: 1', { exact: true }).waitFor();
  assert.equal(await atlas.locator('time').getAttribute('datetime'), new Date(catalog.Atlas.fetchedAt).toISOString());
  await atlas.getByRole('listitem').getByText('App only', { exact: true }).waitFor();
  await atlas.getByText('Atlas app preview', { exact: true }).waitFor();
  await page.keyboard.press('Space');
  await atlas.getByText('Atlas app preview', { exact: true }).waitFor({ state: 'hidden' });

  await page.locator('summary').filter({hasText:/Search/}).first().click();
  const search = page.locator('details').getByRole('searchbox');
  await search.fill('reading pane');
  await atlas.getByText('Reading pane', { exact: true }).waitFor();
  await atlas.getByText('preview', { exact: true }).waitFor();
  await search.fill('KeYwOrD LoOkUp');
  for (const name of ['Atlas', 'Beacon']) await card(name).getByText('search', { exact: true }).waitFor();
  await card('Unknown').waitFor({ state: 'hidden' });
  await search.fill('no-such-fixture-tool');
  await card('Atlas').waitFor({ state: 'hidden' });
  await search.fill('');
  const sort = page.getByRole('radiogroup');
  await sort.getByRole('radio', { name: /verified/i }).click();
  const displayed = async () => page.locator('section[aria-labelledby]').evaluateAll((els, known) => els.map(el => document.getElementById(el.getAttribute('aria-labelledby'))?.textContent).filter(text => known.includes(text)), sources);
  const sorted = await displayed(); assert.equal(sorted.at(-1), 'Unknown');
  assert.deepEqual(sorted.slice(0, -1).map(n => catalog[n].fetchedAt), Object.values(catalog).map(s => s.fetchedAt).sort((a, b) => b - a));
  await sort.getByRole('radio', { name: 'Name', exact: true }).click(); assert.deepEqual(await displayed(), sources);
  if (process.env.CATALOG_SCREENSHOT) {
    await page.evaluate(() => chrome.storage.local.set({ language: 'zh_CN' }));
    await page.reload();
    await page.getByRole('button', { name: 'Atlas', exact: true }).click();
    await card('Atlas').getByText('Atlas app preview', { exact: true }).waitFor();
    await page.screenshot({ path: process.env.CATALOG_SCREENSHOT, animations: 'disabled' });
  }
  console.log('PASS: unknown vs known-empty, disconnected and historical, exact timestamp, App-only visibility, keyboard expand/collapse, case-insensitive description search, same-named tools and both sorts.');
}

async function main() {
  const log = [], failing = new Set(), server = fixtureServer(log, failing), profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cebian-mcp-catalog-'));
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await launch(profile);
    const savedCatalog = await seed(browser, `http://127.0.0.1:${server.address().port}`, log, failing);
    await browser.context.close(); browser = null;
    const restartOffset = log.length;
    failing.add('Atlas');
    browser = await launch(profile);
    await verify(browser, log, restartOffset, savedCatalog);
    assert.equal(log.filter(([, method]) => method === 'tools/call').length, 0, 'No phase may invoke a business tool');
  } finally {
    await browser?.context.close(); await new Promise(resolve => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { fixtureServer };
