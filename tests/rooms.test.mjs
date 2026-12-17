import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildSite} from '../scripts/lib/build.mjs';
import {startStaticServer} from '../scripts/lib/server.mjs';
import {createOfflineQaContext} from '../scripts/lib/offline-qa.mjs';
import {chromium} from 'playwright';
// v2.1 migration: homepage artwork opens the full edition at a story anchor;
// standalone reading remains an explicit secondary action. Retired curtain
// selectors must not be used as a proxy for reading, touch or style coverage.
const repoRoot=path.resolve(import.meta.dirname,'..');let temp,report,server,browser,index;
const base=()=>server.origin+'/culture-taste-daily';
const context=options=>createOfflineQaContext(browser,{viewport:{width:390,height:844},reducedMotion:'reduce',...options},server.origin);
const ready=p=>p.waitForSelector('html.reading-ready');
before(async()=>{temp=await mkdtemp(path.join(os.tmpdir(),'ct-reading-system-test-'));report=await buildSite({repoRoot,outDir:path.join(temp,'culture-taste-daily'),baseUrl:'https://guaizzz.github.io/culture-taste-daily/'});index=JSON.parse(await readFile(path.join(temp,'culture-taste-daily/content-index.json')));server=await startStaticServer(temp);browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL??'chrome',headless:true});});
after(async()=>{await browser?.close();await server?.close();if(temp)await rm(temp,{recursive:true,force:true});});

test('growing inventory preserves latest issue, article order, locks and deterministic artifact bytes',async()=>{
 const formal=index.issues.filter(issue=>issue.status!=='preview');
 const sourceDates=(await readdir(path.join(repoRoot,'src/issues'))).sort();assert.equal(formal.at(-1).date,sourceDates.at(-1));
 assert.equal(formal.length,report.issues.filter(issue=>issue.issue_id>='2026-08-25').length);
 for(const issue of formal){const m=JSON.parse(await readFile(path.join(repoRoot,'src/issues',issue.date,'issue-manifest.public.json')));const html=await readFile(path.join(temp,'culture-taste-daily',issue.url,'index.html'),'utf8');assert.ok(html.includes(`data-content-sha256="${m.source_hashes.content_sha256}"`));assert.ok(html.includes('data-reading-system="soft-v1"'));assert.deepEqual(index.articles.filter(story=>story.date===issue.date).map(story=>story.id),m.stories.map(story=>story.id));for(const story of m.stories)assert.ok(html.includes(story.title.replaceAll('&','&amp;')));}
 for(const issue of index.issues.filter(issue=>issue.status==='preview')){const raw=await readFile(path.join(repoRoot,'src/preview-features',`${issue.date}.json`));const feature=JSON.parse(raw);const html=await readFile(path.join(temp,'culture-taste-daily',issue.url,'index.html'),'utf8');assert.ok(html.includes(`data-content-sha256="${createHash('sha256').update(raw).digest('hex')}"`));assert.deepEqual(index.articles.filter(story=>story.date===issue.date).map(story=>story.id),feature.stories.map(story=>story.id));assert.ok(index.articles.filter(story=>story.date===issue.date).every(story=>story.status==='preview'));}
 const again=await buildSite({repoRoot,outDir:path.join(temp,'second'),baseUrl:'https://guaizzz.github.io/culture-taste-daily/'});assert.equal(report.artifact_digest,again.artifact_digest);
 const inputs=JSON.parse(await readFile(path.join(temp,'culture-taste-daily/view-inputs.public.json')));assert.ok(inputs.reading_view_input_hashes[index.issues.at(-1).date]);assert.ok(inputs.shared_runtime_asset_sha256['rooms/reading-periphery.css']);
});
for(const [query,style,theme]of[['style=field&theme=light','field','light'],['style=coral&theme=warm','coral','warm'],['style=analog&theme=dark','analog','dark'],['theme=field','field',null],['theme=coral','coral',null],['theme=analog','analog',null]])test(`${query} preserves style through edition, explicit standalone and two-level return`,async()=>{
 const c=await context(),p=await c.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));await p.goto(base()+'/?'+query);await ready(p);
 assert.equal(await p.locator('html').getAttribute('data-style'),style);if(theme)assert.equal(await p.locator('html').getAttribute('data-theme'),theme);
 const entry=p.locator('.bookmark-item a.ct-story-entry').nth(1),id=await entry.getAttribute('data-story-id');await entry.click();await ready(p);
 assert.ok(new URL(p.url()).hash==='#story-'+id);assert.equal(await p.locator('.issue-story').count(),index.issues.at(-1).stories);assert.ok((await p.locator(`#issue-body-${id}`).innerText()).length>100);
 const anchor=await p.locator('#story-'+id).evaluate(el=>({top:el.getBoundingClientRect().top,offset:document.querySelector('.site-header').getBoundingClientRect().bottom+16}));assert.ok(Math.abs(anchor.top-anchor.offset)<=4,JSON.stringify(anchor));
 await p.locator(`#story-${id} .action-standalone`).click();await ready(p);assert.ok(new URL(p.url()).pathname.includes('/stories/'+id+'/'));assert.ok((await p.locator('#article-body').innerText()).length>100);const parent=await p.evaluate(()=>window.CTLivingNavigation.currentParent());assert.equal(parent.clickedStoryId,id);
 assert.equal(await p.locator('.reader-toolbar [data-language]').count(),0);assert.equal(await p.locator('.reader-toolbar a[href*="#sources"]').count(),0);
 await p.locator('[data-open-settings]').click();assert.ok(await p.locator('#reading-settings').isVisible());assert.equal(await p.locator('#reading-settings [data-language]').count(),2);assert.equal(await p.locator('#reading-settings fieldset,#reset-preferences').count(),0);await p.keyboard.press('Escape');
 await p.locator('.reader-back').click();await ready(p);const returned=new URL(p.url());assert.equal(returned.pathname,new URL(parent.url).pathname);assert.equal(returned.hash,'','resumed paragraph must not be overridden by the browser late fragment phase');const restored=await p.evaluate(snapshot=>{const body=[...document.querySelectorAll('[data-reading-body]')].find(el=>el.dataset.sourceBody===snapshot?.paragraph?.storyId),section=body&&[...body.querySelectorAll('[data-reading-language]')].find(el=>el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden'),paragraphs=[...(section?.querySelector('.english-content')||section)?.children||[]].filter(el=>el.tagName==='P'),paragraph=paragraphs[Math.min(snapshot?.paragraph?.index,paragraphs.length-1)],rect=paragraph?.getBoundingClientRect();return {scrollY,marker:document.querySelector('.site-header').getBoundingClientRect().bottom+16,paragraphPoint:rect?rect.top+rect.height*snapshot.paragraph.ratio:null};},parent);assert.ok(parent.paragraph?Number.isFinite(restored.paragraphPoint)&&Math.abs(restored.paragraphPoint-restored.marker)<=2:Math.abs(restored.scrollY-parent.scrollY)<=2,JSON.stringify({parent,restored}));assert.ok(await p.locator(`#story-${id} .action-standalone`).evaluate(el=>document.activeElement===el),'parent return restores focus to the originating standalone action');
 await p.locator('.masthead [data-site-home]').click();await ready(p);assert.equal(new URL(p.url()).pathname,'/culture-taste-daily/');assert.equal(await p.locator('html').getAttribute('data-style'),style);if(theme)assert.equal(await p.locator('html').getAttribute('data-theme'),theme);
 await p.locator('.site-footer a[href*="/archive/"]').click();await ready(p);assert.equal(await p.locator('html').getAttribute('data-style'),style);assert.deepEqual(errors,[]);await c.close();
});
test('six sizes and nine material combinations preserve headings, normal flow and 44px controls',async()=>{
 const routes = ['/', '/archive/', index.issues.at(-1).url, index.articles.find(s=>s.date===index.issues.at(-1).date).url];
 let checked = 0;
 for (const [width,height] of [[320,568],[390,844],[430,932],[768,1024],[844,390],[1440,900]]) {
   // Bound the lifetime of browser state and buffered responses as the archive grows.
   const c = await context({viewport:{width,height}});
   try {
     for (const style of ['field','coral','analog']) {
       const p = await c.newPage();
       try {
         for (const theme of ['light','dark','warm']) for (const route of routes) {
           const label = `${width}x${height} ${style}/${theme} ${route}`;
           try {
             const response = await p.goto(base()+route+'?style='+style+'&theme='+theme);
             assert.equal(response?.status(),200,label);
             await ready(p);
             const g = await p.evaluate(()=>({
               overflow:document.documentElement.scrollWidth-innerWidth,
               clipped:[...document.querySelectorAll('h1,h2,h3')].filter(e=>e.getClientRects().length&&e.scrollWidth>e.clientWidth+2).map(e=>e.innerText),
               small:[...document.querySelectorAll('[data-ct-control]')].filter(e=>e.getClientRects().length&&!e.closest('dialog')).filter(e=>{
                 const r=e.getBoundingClientRect();
                 return r.width<43.5||r.height<43.5;
               }).map(e=>e.innerText),
               categories:[...document.querySelectorAll('[data-home-category]')].map(e=>({
                 whiteSpace:getComputedStyle(e).whiteSpace, shrink:getComputedStyle(e).flexShrink
               })),
               style: document.documentElement.dataset.style, theme: document.documentElement.dataset.theme,
             }));
             assert.equal(g.style,style);
             assert.equal(g.theme,theme);
             assert.equal(g.overflow,0,label);
             assert.deepEqual(g.clipped,[],label+' headings');
             assert.deepEqual(g.small,[],label+' touch');
             assert.ok(g.categories.every(x=>x.whiteSpace==='nowrap'&&x.shrink==='0'));
             await p.locator('[data-open-settings]').click();
             const r=await p.locator('#reading-settings').boundingBox();
             assert.ok(r.x>=-1&&r.y>=-1&&r.x+r.width<=width+1&&r.y+r.height<=height+1);
             await p.keyboard.press('Escape');
             checked++;
           } catch (error) {
             throw new Error(label+' '+error.message,{cause:error});
           }
         }
       } finally { await p.close(); }
     }
   } finally { await c.close(); }
 }
 assert.equal(checked,216);
});
test('no JavaScript retains both language layers, complete source links and archive access',async()=>{
 const c=await context({javaScriptEnabled:false}),p=await c.newPage();await p.goto(base()+index.articles[0].url);assert.ok((await p.locator('#article-body').innerText()).length>100);assert.ok(await p.locator('#chinese-reading').isVisible());assert.ok(await p.locator('#english-reading').isVisible());assert.ok(await p.locator('.sources a').count());assert.equal(await p.locator('[data-open-settings]:visible').count(),0);await p.goto(base()+'/archive/');assert.equal(await p.locator('[data-catalog-item]:visible').count(),await p.locator('[data-catalog-item]').count());await c.close();
});
test('failed deferred enhancement preserves the head-selected English body and native sources',async()=>{
 const c=await context(),p=await c.newPage();await c.addInitScript(()=>localStorage.setItem('culture-taste-reading-preferences',JSON.stringify({language:'en'})));await c.route('**/rooms/reading-system.js*',r=>r.abort());await p.goto(base()+index.articles[0].url);assert.equal(await p.locator('html').getAttribute('data-locale'),'en');assert.ok(await p.locator('#english-reading').isVisible());assert.ok(await p.locator('#chinese-reading').isHidden());assert.ok((await p.locator('#article-body').innerText()).length>100);const sources=p.locator('.sources');await sources.locator(':scope > summary').click();assert.equal(await sources.evaluate(e=>e.open),true);assert.ok(await sources.locator('a:visible').count());assert.equal(await p.locator('[data-open-settings]:visible').count(),0);await c.close();
});
test('homepage index keeps source order and artwork has the same whole-edition destinations',async()=>{
 const c=await context(),p=await c.newPage();await p.goto(base()+'/');await ready(p);const latest=index.issues.at(-1),source=latest.status==='preview'?path.join(repoRoot,'src/preview-features',`${latest.date}.json`):path.join(repoRoot,'src/issues',latest.date,'issue-manifest.public.json'),m=JSON.parse(await readFile(source));
 assert.deepEqual(await p.locator('.bookmark-item').evaluateAll(items=>items.map(e=>e.id.replace(/^card-\d{4}-\d{2}-\d{2}-/,''))),m.stories.map(s=>s.id));assert.equal(await p.locator('.bookmark-item a.ct-story-entry').count(),m.stories.length);
 const targets=await p.locator('.living-art').evaluateAll(items=>items.map(e=>({id:e.dataset.storyId,path:new URL(e.href).pathname,hash:new URL(e.href).hash})));assert.equal(targets.length,m.stories.length);for(const target of targets){assert.ok(target.path.endsWith(`/issues/${latest.date}/`));assert.equal(target.hash,'#story-'+target.id);}
 await p.locator('.home-full-directory>summary').click();await p.locator('[data-home-category="city"]').click();const expected=index.articles.filter(s=>s.date===latest.date&&s.category==='city').length;assert.equal(await p.locator('.bookmark-item:visible').count(),expected);assert.equal(await p.locator('[data-home-directory-category]:visible').count(),expected);assert.ok(await p.locator('[data-home-directory-category]:visible').evaluateAll(items=>items.every(e=>e.dataset.homeDirectoryCategory==='city'&&new URL(e.href).searchParams.get('category')==='city')));await p.locator('[data-home-category="all"]').click();assert.equal(await p.locator('[data-home-directory-category]:visible').count(),m.stories.length);assert.ok(await p.locator('[data-home-directory-category]:visible').evaluateAll(items=>items.every(e=>!new URL(e.href).searchParams.has('category'))));await c.close();
});
test('archive search, month, category and reset preserve original categories',async()=>{
 const c=await context(),p=await c.newPage();await p.goto(base()+'/archive/');await ready(p);assert.deepEqual(await p.locator('[data-catalog="issues"] [data-catalog-item]').evaluateAll(items=>items.filter(e=>!e.dataset.categories?.trim()).map(e=>e.dataset.date)),[]);await p.locator('#catalog-search').fill('NO_SUCH_STORY_4729');assert.ok(await p.locator('.empty-state').isVisible());await p.locator('[data-clear-search]').click();assert.ok(await p.locator('.empty-state').isHidden());await p.locator('[data-view="articles"]').click();assert.ok(await p.locator('[data-catalog="articles"] .story-card:visible').count());await p.locator('[data-category-filter="music"]').click();assert.ok(await p.locator('[data-catalog="articles"] .story-card:visible').evaluateAll(items=>items.every(e=>e.dataset.category==='music')));await p.locator('#catalog-month').selectOption('2026-08');assert.ok(await p.locator('[data-catalog="articles"] .story-card:visible').evaluateAll(items=>items.every(e=>e.dataset.date.startsWith('2026-08'))));await p.locator('[data-clear-search]').click();assert.equal(await p.locator('#catalog-month').inputValue(),'all');assert.equal(await p.locator('[data-category-filter="all"]').getAttribute('aria-pressed'),'true');await c.close();
});
test('decoded portrait images use their natural ratio and retain exact official source links',async()=>{
 const c=await context(),p=await c.newPage();await c.route('https://www.nact.jp/**',r=>r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="200"><rect width="100" height="200" fill="#aaa"/></svg>'}));await p.goto(base()+index.articles.find(s=>s.id==='nact-shojo-manga-infinity-2026').url);await ready(p);const img=p.locator('.reader-hero img[data-external-preview]').first();await p.waitForFunction(()=>document.querySelector('.reader-hero img[data-external-preview]')?.naturalWidth>0);const ratio=await img.evaluate(e=>{const r=e.getBoundingClientRect();return {actual:r.width/r.height,natural:e.naturalWidth/e.naturalHeight};});assert.ok(Math.abs(ratio.actual-ratio.natural)<.01);assert.ok(await p.locator('[data-inline-visual]').count());assert.ok(await p.locator('.photo figcaption a[href^="https:"]').count());await c.close();
});
test('eleventh and twelfth synthetic index rows remain readable without page overflow',async()=>{
 const c=await context(),p=await c.newPage();for(const [width,height]of[[320,568],[390,844],[768,1024],[1440,900]]){await p.setViewportSize({width,height});await p.goto(base()+'/');await ready(p);await p.evaluate(()=>{const card=document.querySelector('.bookmark-item:last-child');for(const n of [11,12]){const copy=card.cloneNode(true);copy.id='synthetic-layout-'+n;copy.dataset.layoutFixture='true';card.parentElement.append(copy);}});const rows=await p.locator('[data-layout-fixture]').evaluateAll(cards=>cards.map(card=>{const r=card.getBoundingClientRect(),g=card.parentElement.getBoundingClientRect();const css=getComputedStyle(card.parentElement),columns=css.gridTemplateColumns.split(' ').filter(Boolean).length||1,gap=parseFloat(css.columnGap)||0;return {width:r.width,expected:(g.width-gap*(columns-1))/columns,inside:r.left>=g.left-1&&r.right<=g.right+1};}));assert.ok(rows.every(r=>r.inside&&r.width>=r.expected-2),JSON.stringify(rows));assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);}await c.close();
});
test('failed reader images keep readable captions and a 44px retry target',async()=>{
 const c=await context(),p=await c.newPage();for(const [width,height]of[[320,568],[390,844]]){await p.setViewportSize({width,height});await p.goto(base()+index.articles.find(s=>s.id==='nike-outkast-georgia-2026').url);await ready(p);await p.locator('.reader-hero [data-retry-photo]').waitFor({state:'visible'});const g=await p.locator('.reader-hero .photo-note').evaluate(note=>{const retry=note.querySelector('[data-retry-photo]');return {sourceWidth:note.querySelector('.source-state').getBoundingClientRect().width,retryHeight:retry.getBoundingClientRect().height,nowrap:getComputedStyle(retry).whiteSpace};});assert.ok(g.sourceWidth>=100);assert.equal(g.nowrap,'nowrap');assert.equal(g.retryHeight,44);assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);}await c.close();
});
test('saved style and locale are applied before the parser reaches body content',async()=>{
 for(const [query,style,theme]of[['style=analog&theme=dark','analog','dark'],['style=coral&theme=warm','coral','warm'],['theme=analog','analog','light']]){const c=await context(),p=await c.newPage();try{await c.addInitScript(()=>localStorage.setItem('culture-taste-reading-preferences',JSON.stringify({language:'en'})));await p.route(base()+'/?*',async route=>{const response=await route.fetch({maxRedirects:0});const html=await response.text();await route.fulfill({response,body:html.replace(/(<body[^>]*>)/,'$1<script>for(const key of ["style","theme","locale"])document.documentElement.dataset[key+"AtBody"]=document.documentElement.dataset[key];</script>')});});await p.goto(base()+'/?'+query);await ready(p);assert.equal(await p.locator('html').getAttribute('data-style-at-body'),style);assert.equal(await p.locator('html').getAttribute('data-theme-at-body'),theme);assert.equal(await p.locator('html').getAttribute('data-locale-at-body'),'en');}finally{await c.close();}}
});

// Hold a real module response across the UI completion marker. The 350ms timer
// models resource transport only; paragraph/focus assertions have no time grace.
test('delayed navigation module cannot announce reading readiness before edition and parent restoration',async()=>{
 const c=await context(),p=await c.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
 let pending=null;
 const arm=()=>{let release,reached;const gate={released:new Promise(r=>release=r),reached:new Promise(r=>reached=r),release:()=>release()};gate.markReached=reached;pending=gate;return gate;};
 await c.route('**/rooms/living-navigation.js*',async route=>{
  const gate=pending;if(!gate){await route.continue();return;}pending=null;gate.markReached();
  await Promise.all([gate.released,new Promise(resolve=>setTimeout(resolve,350))]);
  await route.continue().catch(()=>{});
 });
 const atUi=async gate=>{await gate.reached;await p.waitForSelector('html.reading-ui-ready');const state=await p.evaluate(()=>({ui:document.documentElement.classList.contains('reading-ui-ready'),ready:document.documentElement.classList.contains('reading-ready'),navigation:!!window.CTLivingNavigation,body:[...document.querySelectorAll('[data-reading-body]')].some(el=>el.innerText.length>100)}));assert.equal(state.ui,true);assert.equal(state.ready,false,'UI layout alone must not advertise navigation completion');assert.equal(state.navigation,false);assert.equal(state.body,true,'the served reader remains available while the module is delayed');};
 let gate;
 try{
  await p.goto(base()+'/');await ready(p);
  const entry=p.locator('.bookmark-item a.ct-story-entry').first(),id=await entry.getAttribute('data-story-id');
  gate=arm();await entry.click({noWaitAfter:true});await p.waitForURL(u=>u.pathname.endsWith(`/issues/${index.issues.at(-1).date}/`),{waitUntil:'commit'});await atUi(gate);gate.release();await ready(p);
  const anchor=await p.locator('#story-'+id).evaluate(el=>({top:el.getBoundingClientRect().top,marker:document.querySelector('.site-header').getBoundingClientRect().bottom+16}));assert.ok(Math.abs(anchor.top-anchor.marker)<=4,JSON.stringify(anchor));
  await p.locator(`#story-${id} .action-standalone`).click();await ready(p);
  const parent=await p.evaluate(()=>window.CTLivingNavigation.currentParent());assert.equal(parent.clickedStoryId,id);assert.ok(parent.paragraph);
  await p.evaluate(()=>window.CTUI.setPreferences({language:'en',fontSize:25,style:'analog',theme:'warm'}));
  assert.equal(await p.evaluate(()=>window.CTUI.getPreferences().fontSize),23,'legacy 25px preference clamps to the new maximum');
  const back=await p.locator('.reader-back').getAttribute('href');gate=arm();await p.goto(new URL(back,p.url()).href,{waitUntil:'commit'});await atUi(gate);gate.release();await ready(p);
  const restored=await p.evaluate(snapshot=>{const body=[...document.querySelectorAll('[data-reading-body]')].find(el=>el.dataset.sourceBody===snapshot.paragraph.storyId),section=[...body.querySelectorAll('[data-reading-language]')].find(el=>el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden'),paragraphs=[...(section.querySelector('.english-content')||section).children].filter(el=>el.tagName==='P'),paragraph=paragraphs[Math.min(snapshot.paragraph.index,paragraphs.length-1)],r=paragraph.getBoundingClientRect();return {pathname:location.pathname,hash:location.hash,marker:document.querySelector('.site-header').getBoundingClientRect().bottom+16,point:r.top+r.height*snapshot.paragraph.ratio,focusId:document.activeElement.closest('.issue-story')?.id,focusStandalone:document.activeElement.matches('.action-standalone'),navigation:!!window.CTLivingNavigation};},parent);
  assert.equal(restored.navigation,true);assert.equal(restored.pathname,new URL(parent.url).pathname);assert.equal(restored.hash,'');assert.ok(Math.abs(restored.point-restored.marker)<=2,JSON.stringify({parent,restored}));assert.equal(restored.focusId,'story-'+id);assert.equal(restored.focusStandalone,true);
  // A reader who starts scrolling during that same delayed-module interval
  // takes precedence over saved automatic paragraph and focus restoration.
  await p.locator(`#story-${id} .action-standalone`).click();await ready(p);
  const manualBack=await p.locator('.reader-back').getAttribute('href');gate=arm();await p.goto(new URL(manualBack,p.url()).href,{waitUntil:'commit'});await atUi(gate);
  await p.mouse.move(220,400);await p.mouse.wheel(0,480);await p.waitForFunction(()=>scrollY>=479);
  const userY=await p.evaluate(()=>scrollY);gate.release();await ready(p);
  const afterInput=await p.evaluate(()=>({y:scrollY,focusedStandalone:document.activeElement.matches('.action-standalone')}));
  assert.ok(Math.abs(afterInput.y-userY)<=1,JSON.stringify({userY,afterInput}));assert.equal(afterInput.focusedStandalone,false);assert.deepEqual(errors,[]);
 }finally{gate?.release();pending?.release();await c.close();}
});

test('home bookmarks avoid duplicated story images while preserving responsive navigation and no-JS links',async()=>{
 const c=await context(),p=await c.newPage();
 for(const [width,height] of [[320,568],[390,844],[1440,900]]){
  await p.setViewportSize({width,height});
  for(const style of ['field','coral','analog']){
   await p.goto(base()+'/?style='+style+'&theme=light');await ready(p);
   const bookmarks=p.locator('.bookmark-item');assert.equal(await bookmarks.count(),index.issues.at(-1).stories);
   assert.equal(await bookmarks.locator('img').count(),0);assert.equal(await bookmarks.locator('.bookmark-number[aria-hidden="true"]').count(),await bookmarks.count());
   assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);
   const first=await p.locator('[data-living-number]').innerText();await p.locator('[data-living-next]').click();assert.notEqual(await p.locator('[data-living-number]').innerText(),first);
  }
 }
 const link=p.locator('.bookmark-item a.ct-story-entry').first(),id=await link.getAttribute('data-story-id');await link.click();await ready(p);assert.equal(new URL(p.url()).hash,'#story-'+id);await c.close();
 const n=await context({javaScriptEnabled:false}),q=await n.newPage();await q.goto(base()+'/');assert.equal(await q.locator('.bookmark-item img').count(),0);assert.ok(await q.locator('.bookmark-item a.ct-story-entry:visible').count());assert.ok(await q.locator('.bookmark-number[aria-hidden="true"]').count());await n.close();
});

test('preview carousel updates visible image rights without misleading the public-domain entry',async()=>{
 const latest=index.issues.at(-1);if(latest.status!=='preview'||latest.date!=='2026-11-11')return;
 const c=await context(),p=await c.newPage();
 try{
  await p.goto(base()+'/');await ready(p);
  const rights=p.locator('[data-living-rights]');assert.equal(await rights.innerText(),'非纪实编辑配图');
  for(let i=1;i<=12;i++){
   await p.locator('[data-living-next]').click();
   await p.waitForFunction(expected=>document.querySelector('[data-living-number]')?.textContent.trim().startsWith(expected),String(i+1).padStart(2,'0'));
   if(i===2)assert.equal(await rights.innerText(),'图片使用依据待核验');
  }
  assert.equal(await rights.innerText(),'公有领域图像');
  await p.locator('[data-open-settings]').click();await p.locator('#reading-settings [data-language="en"]').click();
  assert.equal(await rights.innerText(),'Public-domain image');
 }finally{await c.close();}
 const nojs=await context({javaScriptEnabled:false}),q=await nojs.newPage();
 try{await q.goto(base()+'/');assert.ok(await q.locator('[data-living-rights]').isVisible());assert.match(await q.locator('[data-living-rights]').innerText(),/非纪实编辑配图/);}finally{await nojs.close();}
});
