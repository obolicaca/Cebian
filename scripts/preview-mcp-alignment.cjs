// Exercise the built extension with synthetic local data, only in a fresh preview profile.
const assert = require('node:assert/strict');
async function previewAlignment(page, screenshot) {
  async function seed() {
    await page.evaluate(async () => {
      const now = Date.now(), id = 'preview-only', grant = 'oauth:' + crypto.randomUUID();
      const tools = [
        {name:'search_notes', displayName:'搜索笔记', description:'按关键词搜索笔记。', modelVisible:true},
        {name:'get_summary', displayName:'查看摘要', description:'读取笔记的摘要。', modelVisible:true},
        {name:'preview_note', displayName:'预览笔记', description:'在应用视图中展示笔记。', modelVisible:false},
      ];
      await chrome.storage.session.set({'cebian.qwennote.oauth.read.v1':{serverId:id,access:'synthetic-preview-only',expires:now+3600000,catalogGrant:grant}});
      await chrome.storage.local.set({language:'zh_CN',mcpServers:[{id,name:'千问听记 · 本地演示',schemaVersion:1,createdAt:now,updatedAt:now,catalogVersion:grant,enabled:false,transport:{type:'streamable-http',url:'https://minutes.qwennote.cn/mcp'},auth:{type:'none'}}],['mcp.catalog:'+id]:{schemaVersion:1,configVersion:grant,serverId:id,grant,fetchedAt:now,tools}});
    });
    await page.reload();await page.getByRole('button',{name:'千问听记 · 本地演示',exact:true}).click();await page.getByText('预览笔记',{exact:true}).waitFor();
  }
  await seed();
  for(const width of [390,768]){
    await page.setViewportSize({width,height:850});
    const centers=await page.locator('li span.text-center').evaluateAll(es=>es.map(e=>{const r=document.createRange();r.selectNodeContents(e);const b=r.getBoundingClientRect();return b.x+b.width/2}));
    assert.equal(centers.length,3);assert(Math.max(...centers)-Math.min(...centers)<1);
    const a=await page.getByText('https://minutes.qwennote.cn/mcp',{exact:true}).boundingBox(),b=await page.getByRole('button',{name:'登出',exact:true}).boundingBox();
    assert(a.x+a.width<=b.x && Math.abs(a.y+a.height/2-b.y-b.height/2)<1);
  }
  const logout=page.getByRole('button',{name:'登出',exact:true});await logout.click();await page.getByRole('button',{name:'取消',exact:true}).click();await logout.click();await page.getByRole('alertdialog').getByRole('button',{name:'登出',exact:true}).click();
  await page.waitForFunction(async()=>!(await chrome.storage.session.get('cebian.qwennote.oauth.read.v1'))['cebian.qwennote.oauth.read.v1'] && (await chrome.storage.local.get('mcpServers')).mcpServers?.[0]?.id==='preview-only' && !(await chrome.storage.local.get('mcp.catalog:preview-only'))['mcp.catalog:preview-only']);
  await seed();await page.bringToFront();await page.screenshot({path:screenshot,animations:'disabled'}); console.log('PASS: centered text at 390/768px, endpoint/action on one row, cancel/confirm, retained config, removed fixture credential and catalog; demo restored.');
}
module.exports={previewAlignment};
