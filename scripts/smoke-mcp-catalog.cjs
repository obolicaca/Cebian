// Build first (pnpm build); uses the Playwright installation used by smoke-composer.cjs.
// CHROME_EXECUTABLE_PATH=… node scripts/smoke-mcp-catalog.cjs [--headed]
// Optional: CATALOG_SCREENSHOT=/absolute/path.png. Never use a personal profile or a public service.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const extension = path.join(root, '.output/chrome-mv3');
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
    if (!sources.includes(source) || source === 'Unknown') return res.writeHead(503).end();
    if (failing.has(source) && data.method === 'tools/list') return res.writeHead(503).end();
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
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return { context, worker, base: 'chrome-extension://' + new URL(worker.url()).host };
}

async function seed({ context, worker, base }, origin, log, failing) {
  await worker.evaluate(async ({ origin, sources }) => {
    const now = Date.now();
    await chrome.storage.local.set({ language: 'en', customProviders: [{ id: 'qa', name: 'Catalog fixture', baseUrl: origin + '/v1', models: [{ modelId: 'qa', name: 'Catalog fixture', reasoning: false, toolCalling: true }] }],
      activeModel: { provider: 'custom:qa', modelId: 'qa' }, providerCredentials: { 'custom:qa': { authType: 'apiKey', apiKey: 'loopback-only' } },
      mcpServers: sources.map(name => ({ id: name, name, schemaVersion: 1, createdAt: now, updatedAt: now, enabled: true, auth: { type: 'none' }, transport: { type: 'streamable-http', url: `${origin}/${name}` } })),
    });
    // Backdate fixture discovery, not the durable catalog format. Reopening the browser resets
    // this clock and makes the genuine successful snapshots historical without a 10-minute wait.
    const realNow = Date.now;
    Date.now = () => realNow() - 15 * 60_000;
  }, { origin, sources });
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
  const assertVerified = async card => {
    await card.getByRole('status').getByText('Verified', { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await card.locator('.bg-emerald-500').count(), 1);
  };
  await openMcpSettings();
  for (const card of [atlas, beacon]) {
    await card.getByRole('button', { name: 'Verify connection', exact: true }).click();
    await assertVerified(card);
  }
  await panel.getByRole('button', { name: 'Back', exact: true }).first().click();
  await panel.getByRole('button', { name: 'New chat', exact: true }).click();
  await composer.fill('Start a separate conversation.'); await composer.press('Enter');
  await panel.getByText('Catalog seed completed.', { exact: true }).first().waitFor();
  const requestsBeforeReopening = log.length;
  await openMcpSettings();
  await assertVerified(atlas);
  await assertVerified(beacon);
  assert.deepEqual(log.slice(requestsBeforeReopening).filter(([route]) => !route.startsWith('/v1/')), [], 'Reopening settings must not verify remotely');
  console.log('PASS: both verified servers stay green after starting a new chat and reopening MCP settings.');
  failing.add('Atlas');
  await atlas.getByRole('button', { name: 'Verify connection', exact: true }).click();
  await atlas.getByRole('status').getByText('Verification failed', { exact: true }).waitFor();
  await panel.getByRole('button', { name: 'Back', exact: true }).first().click();
  await openMcpSettings();
  await atlas.getByRole('status').getByText('Verification failed', { exact: true }).waitFor();
  assert.equal(await atlas.locator('.bg-emerald-500').count(), 0);
  assert.equal(await atlas.getByText('2 tools', { exact: true }).count(), 1);
  await atlas.getByRole('switch').click();
  await atlas.getByRole('status').getByText('Disabled', { exact: true }).waitFor();
  await atlas.getByRole('switch').click();
  await atlas.getByRole('status').getByText('Not verified', { exact: true }).waitFor();
  failing.delete('Atlas');
  console.log('PASS: the latest failure survives reopening, preserves catalog history, and clears after a configuration change.');
  // Toggle through the actual config store. The snapshot must survive this edit and restart.
  const settings = await context.newPage(); await settings.goto(base + '/settings.html#/mcp');
  await settings.getByRole('region', { name: 'Paused', exact: true }).getByRole('switch').click();
  await settings.waitForFunction(async () => (await chrome.storage.local.get('mcpServers')).mcpServers.find(s => s.id === 'Paused')?.enabled === false);
  await settings.getByRole('region', { name: 'Paused', exact: true }).getByText('Disabled', { exact: true }).waitFor();
  const browserSources = await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'mcp_browser_config',
    extensions: { aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: true }, web: { enabled: true, origins: ['https://catalog-fixture.invalid'] } }));
  assert(browserSources?.web.enabled && browserSources.extensions.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa);
  await settings.close();
  await panel.close();
}

async function verify({ context, worker, base }, log) {
  const net = [], windows = [];
  context.on('request', req => { if (/^https?:/.test(req.url())) net.push(new URL(req.url()).origin); });
  // Also count SW attempts, including failed ones that never reach the loopback server.
  await worker.evaluate(() => {
    self.catalogQA = { externalFetch: 0, auth: 0, probes: 0, catalogReads: 0 };
    chrome.runtime.onMessage.addListener(msg => {
      if (['mcp_extension_status', 'mcp_web_tabs', 'mcp_web_status'].includes(msg?.type)) self.catalogQA.probes++;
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
  const page = await context.newPage();
  const blank = context.pages().find(p => p !== page) || await context.newPage();
  await page.bringToFront();
  context.on('page', p => windows.push(p));
  await page.goto(base + '/settings.html#/mcp');
  await page.getByText('Atlas', { exact: true }).first().waitFor();
  console.log('Fixture after restart:', await worker.evaluate(async () => (await chrome.storage.local.get('mcpServers')).mcpServers.map(s => [s.name, s.enabled])));
  assert.equal(await page.getByRole('region', { name: 'Paused', exact: true }).getByRole('switch').getAttribute('aria-checked'), 'false');
  const catalog = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'mcp_catalog' }));
  assert.equal(catalog?.Atlas?.tools.length, 2, 'Catalog missing after browser restart');
  assert(catalog.Atlas.stale, 'Backdated record not marked historical');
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
  assert.deepEqual({ ...calls, newWindows: windows.length, fixtureRequests: log.length, net }, { externalFetch: 0, auth: 0, probes: 0, newWindows: 0, fixtureRequests: 0, net: [] });
  console.log('PASS: browsing after restart, refocus, browser-source expansion, reload and 65 seconds of UI time; zero external requests, probes, business calls or authorization windows.');
}

async function checkCatalogUI(page, catalog) {
  const card = name => page.getByRole('region', { name, exact: true });
  await card('Empty').getByText('0 tools', { exact: true }).waitFor();
  await card('Unknown').getByText('No catalog yet', { exact: true }).waitFor();
  await card('Paused').getByText('Disabled', { exact: true }).waitFor();
  await card('Beacon').getByRole('status').getByText('Not verified', { exact: true }).waitFor();
  const atlas = card('Atlas');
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
  console.log('PASS: unknown vs known-empty, disabled and historical, exact timestamp, App-only visibility, keyboard expand/collapse, case-insensitive description search, same-named tools and both sorts.');
}

async function main() {
  const log = [], failing = new Set(), server = fixtureServer(log, failing), profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cebian-mcp-catalog-'));
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await launch(profile);
    await seed(browser, `http://127.0.0.1:${server.address().port}`, log, failing);
    await browser.context.close(); browser = null;
    console.log(`Setup: ${log.length} loopback fixture requests before catalog inspection.`);
    // Isolate restart effects from the measured settings page interactions.
    browser = await launch(profile); log.length = 0;
    await verify(browser, log);
  } finally {
    await browser?.context.close(); await new Promise(resolve => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { fixtureServer };
