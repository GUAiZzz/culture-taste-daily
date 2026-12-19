import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRoute, discover, currentScans, resumable, recoveryPlan } from '../scripts/lib/daily-discovery.mjs';
import { articleHint, overlap, makeDesk, backlog } from '../scripts/lib/editorial-desk.mjs';
import { readJson } from '../scripts/lib/files.mjs';

const route = {url:'https://example.org/news'}, stamp='2026-12-19T11:01:00+08:00';
const subjects=Array.from({length:4},(_,i)=>({id:'a'+i,routes:[route],scan_status:'ACCESS_LIMITED'}));
const error={...route,checked_at:stamp,discovery_only:true,status:'UNKNOWN',code:'ONLINE_FAILURE_UNCLASSIFIED',attempts:1};
const old=subjects.map(s=>({id:s.id,attempts:[error]}));
const job={started_at:'2026-12-19T11:00:00+08:00',finished_at:'2026-12-19T11:02:00+08:00',
  discovery:{records:4,readable:0},observed:{github:error,pages:error},probes:{pin:error,origin:error}};
test('only a proved failed batch reopens masked transport errors',()=>{
  assert.equal(recoveryPlan(subjects,resumable(old,[])).length,0);
  assert.equal(recoveryPlan(subjects,resumable(old,[{...job,probes:{}}])).length,0);
  assert.equal(recoveryPlan(subjects,resumable(old,[{...job,finished_at:job.started_at}])).length,0);
  assert.equal(recoveryPlan(subjects,resumable(old,[job]),Date.parse(stamp)+2000).length,4);
});
test('resume only the interrupted route and retain denials and verified observations',async()=>{
  const denied={url:'https://example.org/limited',status:'UNKNOWN',code:'HTTP_403'};
  const failure={...error,checked_at:'2000-01-01T00:00:00Z',code:'SOURCE_TRANSPORT'};
  const queue=[{...subjects[0],routes:[denied,route]}];
  const rows=[{id:'a0',attempts:[denied,failure]}];
  const ok={...error,code:undefined,status:'OK',value:{links:[]}};
  const result=await discover(queue,rows,()=>{},async url=>{assert.equal(url,route.url);return ok;});
  assert.equal(result[0].attempts.length,2);
  assert.equal(result[0].attempts[1].attempts,2);
  await discover(queue,result,assert.fail,assert.fail);
  const limited={subject_id:'a0',checked_at:job.started_at,result:'ACCESS_LIMITED'};
  const fresh={...limited,checked_at:job.finished_at};
  assert.deepEqual(currentScans([limited,fresh],result),[fresh]);
  assert.equal(recoveryPlan(queue,[{id:'a0',attempts:[{...failure,attempts:3}]}]).length,0);
  assert.equal(recoveryPlan(queue,[{id:'a0',attempts:[{...failure,attempts:2,checked_at:stamp}]}],Date.parse(stamp)+7999).length,0);
});
test('ordinary denials, authentication and private hosts never receive transport retries',async()=>{
  for (const [code,expected] of [['EAI_AGAIN','SOURCE_TRANSPORT'],['HEALTH_DNS_UNAVAILABLE_OR_NONPUBLIC','SOURCE_UNAVAILABLE']]) {
    const hit=await collectRoute(route.url,async()=>{throw Object.assign(new Error(),{code});});
    assert.equal(hit.code,expected);
  }
  const hit=await collectRoute(route.url,async()=>({status:429,headers:{get:()=>''},body:{cancel:async()=>{}}}));
  assert.equal(hit.code,'HTTP_429');
});
test('an editorial permalink beats a navigation label and a stale explicit date',async()=>{
  const date='2026-12-19';
  for (const label of ['Skip to content','Newsletter','Generative AI Use Policy','Careers','2026.08.10 / NEWS','Extra 25% Off Select Styles']) {
    assert.equal(articleHint('https://example.org/news/our-new-season-at-the-museum',label,date),null);
  }
  assert.equal(articleHint('https://example.org/news/a-new-song-by-the-band','read more',date).label,'a new song by the band');
  const html='<title>Records</title>'+Array.from({length:130},(_,i)=>'<a href="/shop/'+i+'">menu</a>').join('')
    +'<a href="/news/new-exhibition">An unusual release</a>';
  const hit=await collectRoute(route.url,async()=>({status:200,headers:{get:()=> 'text/html'},body:{sample:async()=>html}}));
  assert.equal(hit.value.links[0][1],'An unusual release');
  assert.equal(hit.value.links.length,100);
});
const history=[{date:'2026-12-17',id:'blue-station-opens-20261217',window:'prior_two',tokens:['blue','station','open'],urls:[route.url]}];
test('flag renamed events and known official URLs before drafting without adjudicating',()=>{
  assert.equal(overlap({id:'blue-station-opening-2026'},history).reason,'similar');
  assert.equal(overlap({url:route.url+'?utm_source=a'},history).reason,'url');
  assert.equal(overlap({id:'blue-record-store'},history),null);
});
test('diverse local pool has bounded output and cannot supply access or publication credits',()=>{
  const leads=Array.from({length:90},(_,i)=>({url:'https://host'+(i%20)+'.example.org/story/'+i,label:'Record shop concert '+i}));
  leads.push({url:route.url,label:'Already seen'}, {url:'http://localhost',label:'invalid'});
  const desk=makeDesk({date:'2026-12-19', rows:[], library:{subjects:[]},archive:{history,counts:{music:19},publishers:[]},
    lanes:['asia','global'], leads});
  assert.equal(desk.reviews.length,1);
  assert.equal(desk.pool.length,50);
  assert.equal(desk.publication_authority,false);
  assert.equal(desk.exploration.length,2);
  assert.ok(desk.need_more.includes('objects'));
});
test('supplement planning skips existing dates and cannot expand its own authority',async()=>{
  const auth=await readJson('automation/historical-supplements.json');
  const gaps=backlog(['2026-09-12'],'2026-12-19',auth);
  assert.equal(gaps.pending_authorized.length,25);
  assert.ok(gaps.unlisted_or_unverified.includes('2026-12-18'));
  assert.ok(!gaps.pending_authorized.includes('2026-12-18'));
  assert.equal(backlog([],'2026-12-19',{...auth,preview_only:false}).after_verified_daily,null);
});
