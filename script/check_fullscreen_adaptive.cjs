// Isolated Vite/Playwright smoke test. Run yarn build:vite first, then
// CHROMIUM_EXECUTABLE=/path/to/chromium node script/check_fullscreen_adaptive.cjs
const {chromium}=require('playwright-core');
const fs=require('node:fs'); const http=require('node:http'); const assert=require('node:assert/strict');
const path=require('node:path'); const root=path.resolve(__dirname,'../tmp/vite-build');
const m=JSON.parse(fs.readFileSync(root+'/.vite/manifest.json'));
const entry=k=>'/vite/'+m[k].file;
const account=(id,acct)=>({id,username:acct.split('@')[0],acct,display_name:acct,locked:false,bot:false,group:false,discoverable:true,created_at:'2020-01-01T00:00:00Z',note:'',url:'https://example.test/@'+acct,avatar:'/fake.svg',avatar_static:'/fake.svg',header:'/fake.svg',header_static:'/fake.svg',followers_count:1,following_count:1,statuses_count:4,emojis:[],fields:[]});
const a=account('1','me'), b=account('2','reader@example.test');
const status=(id,acct)=>({id:String(id),created_at:'2026-12-31T23:20:00.000Z',in_reply_to_id:null,in_reply_to_account_id:null,sensitive:false,spoiler_text:'',visibility:'public',language:'en',uri:'https://example.test/statuses/'+id,url:'https://example.test/statuses/'+id,replies_count:0,reblogs_count:0,favourites_count:0,reblogged:false,favourited:false,bookmarked:false,muted:false,pinned:false,content:'<p>Sample status '+id+'</p>',reblog:null,account:acct,media_attachments:id===100?[{id:'900',type:'image',url:'/fake.svg',preview_url:'/fake.svg',remote_url:null,description:'Fixture ALT',meta:{original:{width:600,height:900,aspect:0.6667},small:{width:320,height:480,aspect:0.6667}}}]:[],mentions:[],tags:[],emojis:[],card:null,poll:null});
const list=[{id:'23',title:'Friends'}], apiLog=[];
const initial=(url)=>({meta:{me:'1',access_token:'fixture',locale:'en',domain:'example.test',title:'Fixture',streaming_api_base_url:'ws://127.0.0.1:'+server.address().port,advanced_layout:url.searchParams.get('advanced')==='1',fullscreen_on_start:url.searchParams.get('auto')==='1',fullscreen_default_mode:url.searchParams.get('mode')||'normal',enable_federated_timeline:true,enable_limited_timeline:true,enable_personal_timeline:true,emoji_mute_enabled:false,display_media:'default',new_features_policy:'conservative',default_column_width:'x100',search_enabled:true},accounts:{1:a,2:b},lists:{23:list[0]},settings:{introductionVersion:20181216044202,columns:[{id:'HOME',uuid:'home',params:{}},{id:'NOTIFICATIONS',uuid:'notes',params:{}}]},compose:{me:'1',default_privacy:'public',default_language:'en',default_sensitive:false,prohibited_words:[],prohibited_visibilities:[]},media_attachments:{accept_content_types:['image/png','image/jpeg'],max_attachments:4},languages:[['en','English','English']],custom_emojis:[]});
const svg='<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><rect width="30" height="30" fill="#779"/></svg>';
const server=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://127.0.0.1');
 const p=url.pathname;
 if(p.startsWith('/vite/')) {let f=path.join(root,p.slice(6)); if(!fs.existsSync(f)){res.writeHead(404);return res.end();} const ext=path.extname(f);res.setHeader('Content-Type',ext==='.js'?'text/javascript':ext==='.css'?'text/css':ext==='.svg'?'image/svg+xml':'application/octet-stream'); return res.end(fs.readFileSync(f));}
 if(p==='/fake.svg'){res.setHeader('Content-Type','image/svg+xml');return res.end(svg);}
 if(p==='/sw.js'){res.setHeader('Content-Type','text/javascript');return res.end('');}
 if(p.startsWith('/api/')) {
  apiLog.push(p+url.search);
  res.setHeader('Content-Type','application/json');
  let data=[];
  if(p==='/api/v1/lists')data=list;
  else if(p==='/api/v1/accounts/1')data=a;
  else if(p==='/api/v1/accounts/2')data=b;
  else if(p.includes('/relationships'))data=[{id:'2',following:false,blocked_by:false}];
  else if(p.includes('/timelines/home'))data=[status(100,b),status(99,b),status(98,a)];
  else if(p.includes('/timelines/public'))data=[status(200,b)];
  else if(p.includes('/timelines/list/23'))data=[status(300,b)];
  else if(p.includes('/accounts/2/statuses'))data=[status(400,b)];
  else if(p==='/api/v1/instance')data={title:'Fixture',configuration:{statuses:{max_characters:500}},urls:{}};
  else if(/markers|preferences|translation_languages|settings/.test(p))data={};
  return res.end(JSON.stringify(data));
 }
 if(p.startsWith('/web')||p==='/'){
  res.setHeader('Content-Type','text/html');
  return res.end(`<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><link rel=icon href=data:,><meta name=web-ui-asset-origins content='[]'><meta name=applicationServerKey content='BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'><link rel=stylesheet href="${entry('app/javascript/styles/application.scss')}"><script id=initial-state type=application/json>${JSON.stringify(initial(url))}</script><div id=mastodon class=app-holder data-props='{"locale":"en"}'></div><script type=module>await import("${entry('tmp/vite-packs/locale_en.js')}"); await import("${entry('app/javascript/packs/application.js')}");</script></html>`);
 }
 res.writeHead(404);res.end();
});
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port; const wss=new (require('ws').WebSocketServer)({server}); wss.on('connection',socket=>socket.on('message',()=>{}));
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE || chromium.executablePath(),headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
 try {
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',msg=>{if(msg.type()==='error')console.log('console',msg.text().slice(0,400))});
  await page.goto('http://127.0.0.1:'+port+'/web/timelines/home?auto=1');
  await page.locator('.fullscreen-column').waitFor({timeout:20000});
  await page.locator('.fullscreen-column').getByText('Sample status 100').waitFor({timeout:15000});
  console.log('initial',await page.locator('.fullscreen-column__bar').innerText(),await page.locator('.fullscreen-column__stream[data-appearance]').innerText(),errors);
  const selector=page.getByRole('combobox',{name:'Timeline source'});
  console.log('choices',await selector.locator('option').allTextContents());
  for(const [width,height] of [[390,844],[844,390],[320,568],[1440,900],[1280,400]]){
    await page.setViewportSize({width,height});
    await page.waitForTimeout(160);
    const bounds=await page.locator('.fullscreen-column__bar').boundingBox();const body=await page.locator('.fullscreen-column__body').boundingBox();
    console.log(width,height,'bar',bounds.height,'body',body.height);
    assert(bounds.height<=(width<=900||height<=540?44:58)+1);
    assert(body.height>height-65);
    if(width<=900||height<=540){
      const options=page.getByRole('button',{name:'Display options'});
      await options.click();await page.getByRole('button',{name:'Cards',exact:true}).click();
      assert(await page.locator('.fullscreen-column__stream[data-appearance=card]').count());
      await page.keyboard.press('Escape');
      assert(await page.locator('.fullscreen-column').count());
      assert(!(await page.locator('#fullscreen-display-options').isVisible()));
    }
  }
  await page.setViewportSize({width:390,height:844});
  await selector.selectOption({label:'Lists: Friends'});
  await page.getByText('Sample status 300').last().waitFor({timeout:15000});
  console.log('list selected',await selector.inputValue(),page.url());
  await page.goBack();
  await page.getByText('Sample status 100').last().waitFor({timeout:15000});
  console.log('back',await selector.inputValue(),page.url());
  await page.getByRole('button',{name:'Display options'}).click();
  await page.getByRole('button',{name:'Media',exact:true}).click();
  await page.locator('.fullscreen-column__stream[data-appearance=media]').waitFor();
  await page.locator('#fullscreen-display-options').getByRole('button',{name:'Read vertically',exact:true}).click();
  await page.locator('.fullscreen-gallery--read').waitFor({timeout:10000});
  await page.keyboard.press('Escape');
  if (!(await page.locator('#fullscreen-display-options').isVisible())) await page.getByRole('button',{name:'Display options'}).click();
  await page.getByRole('button',{name:'Grid',exact:true}).click();
  await page.locator('.fullscreen-gallery--grid').waitFor();
  await page.locator('.fullscreen-gallery .timeline-media-tile__source[data-id="2"]').first().click();
  await page.waitForFunction(() => document.querySelector('.fullscreen-column__title')?.value === 'account:2:route');
  await page.goBack();
  await page.locator('.fullscreen-gallery--grid').waitFor();
  if (!(await page.locator('#fullscreen-display-options').isVisible())) await page.getByRole('button',{name:'Display options'}).click();
  await page.getByRole('button',{name:'Cards',exact:true}).click();
  await page.keyboard.press('Escape');
  const author=page.locator('.fullscreen-column .status__display-name[data-id="2"]').first();
  await author.click();
  await page.getByText('Sample status 400').last().waitFor({timeout:15000});
  console.log('account selected',await selector.inputValue(),page.url());
  await page.goBack();
  await page.locator('.fullscreen-column').waitFor();
  await page.getByRole('button',{name:'Close fullscreen'}).click();
  await page.locator('.fullscreen-column').waitFor({state:'detached'});
  console.log('closed',page.url(), 'errors',errors);
  assert(!errors.length,errors.join('\n'));
  // No automatic overlay on notification deep link, even with startup preference.
  await page.goto('http://127.0.0.1:'+port+'/web/notifications?auto=1');
  await page.waitForTimeout(1000);
  assert.equal(await page.locator('.fullscreen-column').count(),0);
  assert.equal(await page.getByRole('button',{name:'Open fullscreen'}).count(),0);
  await page.goto('http://127.0.0.1:'+port+'/web/timelines/home?auto=1&mode=media');
  await page.locator('.fullscreen-gallery--grid').waitFor({timeout:15000});
  await page.getByRole('button',{name:'Close fullscreen'}).click();
  await page.locator('.fullscreen-column').waitFor({state:'detached'});
  console.log('PASS',apiLog.filter(p=>/timelines\/list|accounts\/2\/statuses/.test(p)));
 } finally {await browser.close();wss.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1;});
