// Run with CHROME_EXECUTABLE_PATH pointing to Chrome for Testing or Vivaldi.
// Leaves a real, isolated browser window and its loopback test server available until the user closes it.
const { fixtureServer } = require('./smoke-mcp-catalog.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '..');
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || path.join(root, '.scratch/browser-smoke/node_modules/playwright-core'));

async function launch() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cebian-row-preview-'));
  const ext = path.join(root, '.output/chrome-mv3');
  const context = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROME_EXECUTABLE_PATH,
    headless: false, viewport: null, ignoreDefaultArgs: ['--disable-extensions'], args: ['--window-size=800,960', '--no-first-run',
      `--load-extension=${ext}`, `--disable-extensions-except=${ext}`, '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
  const worker = context.serviceWorkers().find(w => w.url().endsWith('/background.js')) || await context.waitForEvent('serviceworker', {predicate:w=>w.url().endsWith('/background.js')});
  const base = new URL(worker.url()).host;
  const page=await context.newPage(); await page.goto(`chrome-extension://${base}/settings.html#/mcp`);
  return page;
}

async function testRow(page) {
  const log = [], service = fixtureServer(log);
  await new Promise(r => service.listen(0, '127.0.0.1', r));
  page.context().on('close', () => service.close());
  const origin = `http://127.0.0.1:${service.address().port}`;
  await page.evaluate(async origin => {
    const now = Date.now();
    await chrome.storage.local.set({ language:'zh_CN', mcpServers:['Atlas','Unknown','Paused'].map((id,i)=>({id,name:['本地工具示例','离线示例','已停用示例'][i],enabled:i!==2,schemaVersion:1,updatedAt:now,createdAt:now,auth:{type:'none'},transport:{type:'streamable-http',url:origin+'/'+id}})) });
  }, origin);
  await page.reload(); await page.bringToFront();
  const row = n=>page.getByRole('region',{name:n,exact:true});
  const good=row('本地工具示例'),bad=row('离线示例');
  const expand=good.getByRole('button',{name:'本地工具示例',exact:true}), verify=r=>r.getByRole('button',{name:'验证连接',exact:true});
  await expand.click(); await expand.click(); await page.waitForTimeout(700);
  assert.equal(log.length,0,'browsing contacted fixture');
  await verify(good).click(); await good.getByText('验证通过',{exact:true}).waitFor(); assert.equal(await expand.getAttribute('aria-expanded'),'false');
  await expand.click(); await good.getByText('Reading pane',{exact:true}).waitFor();
  const first=log.length; await verify(good).click(); await good.getByText('验证通过',{exact:true}).waitFor();
  assert(log.slice(first).some(([,m])=>m==='tools/list'),'manual verification returned cached tools');assert.equal(await expand.getAttribute('aria-expanded'),'true');
  await good.getByRole('combobox').selectOption('app'); await good.getByText('preview',{exact:true}).waitFor();assert.equal(await good.getByText('search',{exact:true}).count(),0);
  await good.getByRole('combobox').selectOption('all');await good.getByRole('searchbox').fill('missing-tool');await good.getByText('没有匹配的工具').waitFor();await good.getByRole('searchbox').fill('');
  await verify(bad).click();await bad.getByText('验证失败',{exact:true}).waitFor();assert(await verify(row('已停用示例')).isDisabled());
  await bad.getByRole('alert').getByText('服务器暂时无法处理验证请求，请稍后再试。').waitFor();
  assert.equal(await bad.getByRole('button',{name:'查看连接状态'}).count(),0);
  assert(!log.some(([,m])=>m==='tools/call'));await page.bringToFront();
  if(process.env.CATALOG_SCREENSHOT) await page.screenshot({path:process.env.CATALOG_SCREENSHOT,animations:'disabled'});
  console.log('PASS. Browser remains open:', page.url(), 'requests:',JSON.stringify(log));
}
if(require.main===module) launch().then(testRow).catch(e=>{console.error(e);process.exitCode=1});
module.exports={testRow};
