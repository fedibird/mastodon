// Isolated Vite/Playwright smoke test. Run yarn build:vite first, then
// CHROMIUM_EXECUTABLE=/path/to/chromium node script/check_fullscreen_adaptive.cjs
const {chromium}=require('playwright-core');
const fs=require('node:fs'); const http=require('node:http'); const assert=require('node:assert/strict');
const path=require('node:path'); const root=path.resolve(__dirname,'../tmp/vite-build');
const m=JSON.parse(fs.readFileSync(root+'/.vite/manifest.json'));
const entry=k=>'/vite/'+m[k].file;
const account=(id,acct)=>({id,username:acct.split('@')[0],acct,display_name:acct,locked:false,bot:false,group:false,discoverable:true,created_at:'2020-01-01T00:00:00Z',note:'',url:'https://example.test/@'+acct,avatar:'/fake.svg',avatar_static:'/fake.svg',header:'/fake.svg',header_static:'/fake.svg',followers_count:1,following_count:1,statuses_count:4,emojis:[],fields:[]});
const a=account('1','me'), b=account('2','reader@example.test');
const card=(id)=>({type:'video',url:id===99?'https://youtu.be/abcdefghijk':'https://video.example.test/w/demo',html:id===99?'<iframe src="https://www.youtube.com/embed/abcdefghijk?autoplay=1"></iframe>':'<iframe src="https://video.example.test/videos/embed/demo?autoplay=1"></iframe>',title:id===99?'YouTube fixture':'PeerTube fixture',description:'',provider_name:id===99?'YouTube':'PeerTube',provider_url:'',width:640,height:360,image:'/fake.svg',embed_url:'',author_name:'',author_url:'',blurhash:null,thumbhash:null});
const status=(id,acct)=>({id:String(id),created_at:'2026-12-31T23:20:00.000Z',in_reply_to_id:null,in_reply_to_account_id:null,sensitive:false,spoiler_text:'',visibility:'public',language:'en',uri:'https://example.test/statuses/'+id,url:'https://example.test/statuses/'+id,replies_count:0,reblogs_count:0,favourites_count:0,reblogged:false,favourited:false,bookmarked:false,muted:false,pinned:false,content:'<p>Sample status '+id+'</p>',reblog:null,account:acct,media_attachments:(id===100 || (id>=80 && id<=97))?[{id:id===100?'900':String(900+id),type:'image',url:'/fake.svg',preview_url:'/fake.svg',remote_url:null,description:'Fixture ALT '.repeat(70),meta:{original:{width:600,height:900,aspect:0.6667},small:{width:320,height:480,aspect:0.6667}}}]:[],mentions:[],tags:[],emojis:[],card:[98,99].includes(id)?card(id):null,poll:null});
const warningFilter={id:'700',title:'Long filter warning '.repeat(10),context:['home'],filter_action:'warn',expires_at:null,keywords:[],statuses:[]};
const filteredStatus=()=>({...status(96,b),filtered:[{filter:warningFilter,keyword_matches:['sample'],status_matches:[]}]});
const list=[{id:'23',title:'Friends'}], apiLog=[];
const initial=(url)=>({meta:{me:'1',access_token:'fixture',locale:'en',domain:'example.test',title:'Fixture',streaming_api_base_url:'ws://127.0.0.1:'+server.address().port,advanced_layout:url.searchParams.get('advanced')==='1',fullscreen_on_start:url.searchParams.get('auto')==='1',fullscreen_default_mode:url.searchParams.get('mode')||undefined,enable_reaction:true,emoji_picker_prefer_personal:true,enable_federated_timeline:true,enable_limited_timeline:true,enable_personal_timeline:true,emoji_mute_enabled:false,emoji_mute_enabled_known:true,emoji_mute_enabled_explicit:true,display_media:'default',new_features_policy:'conservative',default_column_width:'x100',search_enabled:true},accounts:{1:a,2:b},lists:{23:list[0]},settings:{introductionVersion:20181216044202,columns:[{id:'HOME',uuid:'home',params:{}},{id:'NOTIFICATIONS',uuid:'notes',params:{}}]},compose:{me:'1',default_privacy:'public',default_language:'en',default_sensitive:false,prohibited_words:[],prohibited_visibilities:[]},media_attachments:{accept_content_types:['image/png','image/jpeg'],max_attachments:4},languages:[['en','English','English']],custom_emojis:[]});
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
  else if(p.includes('/timelines/home'))data=url.searchParams.has('max_id')?[]:[status(100,b),status(99,b),status(98,a),...Array.from({length:12},(_,i)=>i===1?filteredStatus():status(97-i,b))];
  else if(p==='/api/v2/filters')data=[warningFilter];
  else if(p.includes('/timelines/public'))data=[status(200,b)];
  else if(p.includes('/timelines/list/23'))data=[status(300,b)];
  else if(p.includes('/accounts/2/statuses'))data=[status(400,b)];
  else if(p==='/api/v1/fedibird/emoji_mutes')data={revision:'0',enabled:false,emoji_mutes:[]};
  else if(p==='/api/v1/fedibird/emoji_mute_preference')data={enabled:false,explicit:true};
  else if(p==='/api/v1/emoji_sets/personal/stock')data={revision:1,picker_emoji_size:22,stock:{categories:[{id:'fixture',name:'Fixture',heading:{text:'F'},items:Array.from({length:128},(_,i)=>({key:'fixture-'+i,label:'Fixture emoji '+i,image:{src:'/fake.svg',alt:'😀'},search:['fixture',String(i)],selection:{id:'fixture-'+i,custom:false,native:'😀'}}))}]}};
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
  const playerRequests=[];
  await page.route('https://**/*',route=>{
    const url=route.request().url();
    if(url.startsWith('https://www.youtube-nocookie.com/embed/')||url.startsWith('https://video.example.test/videos/embed/')){
      playerRequests.push(url);
      return route.fulfill({contentType:'text/html',body:'<!doctype html><p>Isolated mock player</p>'});
    }
    return route.abort();
  });
  page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',msg=>{if(msg.type()==='error')console.log('console',msg.text().slice(0,400))});
  await page.goto('http://127.0.0.1:'+port+'/web/timelines/home?auto=1&mode=normal');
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
  // Standard and cards use a temporary media history layer; zoom-out never
  // changes the fixed toolbar's physical height.
  if (!(await page.locator('#fullscreen-display-options').isVisible())) await page.getByRole('button',{name:'Display options'}).click();
  await page.getByRole('button',{name:'Standard',exact:true}).click();
  await page.getByRole('button',{name:'Smaller'}).click();
  assert(await page.getByText('85%',{exact:true}).isVisible());
  await page.getByRole('button',{name:'Smaller'}).click();
  assert(await page.getByText('75%',{exact:true}).isVisible());
  assert.equal(await page.locator('.fullscreen-column__scale').evaluate(n=>Number(getComputedStyle(n).zoom)),0.75);
  await page.keyboard.press('Escape');
  const thumbnail=page.locator('.fullscreen-column article[data-id="100"] .media-gallery__item-thumbnail').first();
  await thumbnail.click();
  await page.locator('.fullscreen-gallery--preview').waitFor();
  assert.equal(await page.locator('.fullscreen-gallery__image img').getAttribute('src'),'/fake.svg');
  await page.goBack();
  await page.locator('.fullscreen-column__stream[data-appearance=normal]').waitFor();
  assert.equal(await page.locator('.fullscreen-column__scale').evaluate(n=>Number(getComputedStyle(n).zoom)),0.75);
  await page.getByRole('button',{name:'Display options'}).click();
  await page.getByRole('button',{name:'Cards',exact:true}).click();
  await page.keyboard.press('Escape');
  await page.locator('.fullscreen-column article[data-id="100"] .media-gallery__item-thumbnail').first().click();
  await page.locator('.fullscreen-gallery--preview').waitFor();
  await page.goBack();
  await page.locator('.fullscreen-column__stream[data-appearance=card]').waitFor();
  assert.equal(playerRequests.length,0);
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
  await page.locator('[data-media-row="external:99"] .timeline-media-tile__open').click();
  await page.locator('.fullscreen-gallery__external').waitFor();
  assert.equal(await page.locator('.fullscreen-gallery__external iframe').count(),0);
  assert.equal(playerRequests.length,0);
  await page.setViewportSize({width:844,height:390});
  await page.getByRole('button',{name:'Load external player'}).click();
  await page.waitForFunction(()=>!!document.querySelector('.fullscreen-gallery__external iframe'));
  await page.waitForTimeout(200);
  assert.equal(playerRequests.length,1);
  assert(playerRequests[0].startsWith('https://www.youtube-nocookie.com/embed/'));
  const stop=page.getByRole('button',{name:'Unload player'}), stopBox=await stop.boundingBox();
  const stageBox=await page.locator('.fullscreen-gallery__preview').boundingBox();
  assert(stopBox.y>=stageBox.y && stopBox.y+stopBox.height<=Math.min(390,stageBox.y+stageBox.height));
  const frameBox=await page.locator('.fullscreen-gallery__external iframe').boundingBox();
  assert(frameBox.height>=stageBox.height-2);
  console.log('landscape player',frameBox.height,'stop',stopBox.y+stopBox.height);
  await page.getByRole('button',{name:'Next image'}).click();
  assert.equal(await page.locator('.fullscreen-gallery__external iframe').count(),0);
  await page.getByRole('button',{name:'Load external player'}).click();
  await page.waitForTimeout(200);
  assert.equal(playerRequests.length,2);
  assert(playerRequests[1].startsWith('https://video.example.test/videos/embed/'));
  await page.getByRole('button',{name:'Unload player'}).click();
  assert.equal(await page.locator('.fullscreen-gallery__external iframe').count(),0);
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'Display options'}).click();
  await page.getByRole('button',{name:'Grid',exact:true}).click();
  await page.keyboard.press('Escape');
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
  // Both explicit media and retired source preferences start in vertical reading.
  for (const mode of ['media','source']) {
    await page.goto('http://127.0.0.1:'+port+'/web/timelines/home?auto=1&mode='+mode);
    await page.locator('.fullscreen-gallery--read').waitFor({timeout:15000});
  }
  // Missing preference also defaults to vertical reading. Preview keeps full
  // portrait width, horizontally scrolls thumbnails, and overlays ALT.
  await page.goto('http://127.0.0.1:'+port+'/web/timelines/home?auto=1');
  await page.locator('.fullscreen-gallery--read').waitFor({timeout:15000});
  await page.locator('[data-attachment="900"]').waitFor();
  await page.getByRole('button',{name:'Display options'}).click();
  await page.getByRole('button',{name:'Preview',exact:true}).click();
  await page.keyboard.press('Escape');
  const preview=page.locator('.fullscreen-gallery__preview');
  const image=page.locator('.fullscreen-gallery__image');
  const strip=page.locator('.fullscreen-gallery__groups');
  await image.waitFor();
  for(const [width,height] of [[320,568],[390,844],[430,932]]){
    await page.setViewportSize({width,height});
    await page.waitForTimeout(150);
    const p=await preview.boundingBox(), i=await image.boundingBox(), t=await strip.boundingBox();
    assert(i.width>=width-16, JSON.stringify({width,height,i}));
    assert(t.y>=p.y+p.height-1 && t.y+t.height<=height+1, JSON.stringify({p,t,height}));
    assert(await strip.evaluate(n=>n.scrollWidth>n.clientWidth));
    const alt=preview.getByRole('button',{name:'Image descriptions for this post'});
    await alt.click();
    const expanded=await image.boundingBox();
    assert(Math.abs(expanded.height-i.height)<1 && Math.abs(expanded.width-i.width)<1);
    await alt.click();
    console.log('portrait preview',width,height,'main',i.width,i.height,'strip',t.width,t.height);
  }
  // Long filter warnings remain masked until the visible action is clicked.
  await page.setViewportSize({width:320,height:568});
  const warning=strip.locator('.status__wrapper--filtered').first();
  const reveal=warning.getByRole('button',{name:'Show anyway'});
  await strip.evaluate(n=>n.scrollLeft=350);
  await reveal.waitFor();
  assert.equal(await strip.locator('[data-attachment="996"]').count(),0);
  await warning.scrollIntoViewIfNeeded();
  const wb=await warning.boundingBox(), rb=await reveal.boundingBox(), sb=await strip.boundingBox();
  assert(rb.height>=32 && rb.y>=sb.y && rb.y+rb.height<=sb.y+sb.height,JSON.stringify({wb,rb,sb}));
  assert(await warning.evaluate(n=>n.scrollHeight>n.clientHeight));
  await reveal.click();
  await strip.locator('[data-attachment="996"]').waitFor();
  console.log('portrait long warning',rb.height, 'strip',sb.height);
  await page.setViewportSize({width:430,height:932});
  await strip.evaluate(n=>n.scrollLeft=n.scrollWidth);
  const last=strip.locator('[data-attachment]').last();
  const lastKey=await last.getAttribute('data-media-row');
  await last.locator('.timeline-media-tile__open').click();
  await page.waitForFunction(key=>document.querySelector('.fullscreen-gallery__cell[aria-current=true]')?.dataset.mediaRow===key,lastKey);
  await page.setViewportSize({width:844,height:390});
  await page.waitForTimeout(150);
  let p=await preview.boundingBox(), t=await strip.boundingBox();
  assert(t.x>=p.x+p.width-1);
  await page.setViewportSize({width:390,height:844});
  await page.waitForTimeout(150);
  assert(await last.evaluate(n=>{
    const b=n.getBoundingClientRect(), s=n.closest('.fullscreen-gallery__groups').getBoundingClientRect();
    return b.left>=s.left-2 && b.right<=s.right+2;
  }));
  await page.getByRole('button',{name:'Display options'}).click();
  const visibility=page.getByRole('group',{name:'Sensitive media'});
  assert.equal(await visibility.getByRole('button').count(),3);
  await visibility.getByRole('button',{name:'Hide all media'}).click();
  await page.keyboard.press('Escape');
  assert.equal(await preview.count(),0);
  await page.getByRole('button',{name:'Display options'}).click();
  await visibility.getByRole('button',{name:'Show all'}).click();
  await page.keyboard.press('Escape');
  await preview.waitFor();
  await page.getByRole('button',{name:'Close fullscreen'}).click();
  await page.locator('.fullscreen-column').waitFor({state:'detached'});
  const touch=await browser.newPage({viewport:{width:320,height:568},hasTouch:true,serviceWorkers:'block'});
  await touch.route('https://**/*',route=>route.abort());
  await touch.goto('http://127.0.0.1:'+port+'/web/timelines/home?auto=1&mode=normal');
  const reaction=touch.locator('.fullscreen-column').getByRole('button',{name:'Emoji reaction',exact:true}).first();
  await reaction.scrollIntoViewIfNeeded();
  await reaction.tap({timeout:15000});
  const modal=touch.locator('.reaction-modal');
  await modal.waitFor();
  assert.equal(await modal.locator('.status').count(),0);
  for(const [width,height] of [[320,568],[844,390],[390,844]]){
    await touch.setViewportSize({width,height});
    for(const name of ['Personal set','Standard']){
      await modal.getByRole('button',{name,exact:true}).click();
      const grid=modal.locator('.emoji-mart-scroll');
      try { await grid.waitFor({timeout:15000}); } catch(e) { console.log('emoji fixture failure',name,await modal.innerText(),apiLog.slice(-15)); throw e; }
      const g=await grid.boundingBox(), b=await modal.boundingBox();
      assert(g.height>=Math.min(120,height-200),JSON.stringify({width,height,name,g,b}));
      assert(g.y+g.height<=b.y+b.height+1 && b.y>=0 && b.y+b.height<=height+1,JSON.stringify({width,height,name,g,b}));
      console.log('touch emoji',width,height,name,'grid',g.height,'modal',b.height);
    }
  }
  await touch.close();
  console.log('PASS',apiLog.filter(p=>/timelines\/list|accounts\/2\/statuses/.test(p)));
 } finally {await browser.close();wss.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1;});
