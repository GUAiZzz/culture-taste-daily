import test from 'node:test';
import assert from 'node:assert/strict';
import {readJson} from '../scripts/lib/files.mjs';
import {supplementWindow,nextGap,branchDecision,adjacentEvents} from '../scripts/lib/supplement-plan.mjs';
import {HISTORICAL_DATES} from '../scripts/lib/historical-supplements.mjs';

const date='2026-12-19',sha='a'.repeat(40),digest='b'.repeat(64);
const receipt={date,execution_authorized:true,production_eligible:false,state:'PREVIEW_DEPLOYED',merge_commit:sha,live_artifact_digest:digest};
const live={production_eligible:false,source_commit:sha,artifact_digest:digest,verified_at:date+'T13:00:00+08:00'};
test('only a verified same-day receipt before cutoff can start historical preparation',()=>{
  const now=Date.parse(date+'T14:00:00+08:00');
  assert.ok(supplementWindow(date,receipt,live,now));
  for (const r of [null,{...receipt,state:'WAITING'},{...receipt,execution_authorized:false},{...receipt,date:'2026-12-18'}])
    assert.equal(supplementWindow(date,r,live,now),false);
  for (const s of [null,{...live,artifact_digest:sha},{...live,source_commit:digest},{...live,verified_at:date+'T16:00:00+08:00'}])
    assert.equal(supplementWindow(date,receipt,s,now),false);
  assert.equal(supplementWindow(date,receipt,live,now+4*3600000),false);
});
test('queue advances once, never expands the frozen list',async()=>{
  const auth=await readJson('automation/historical-supplements.json');
  assert.equal(nextGap([],date,auth),'2026-09-12');
  assert.equal(nextGap(['2026-09-12'],date,auth),'2026-09-13');
  assert.equal(nextGap(HISTORICAL_DATES,date,auth),undefined);
  assert.throws(()=>nextGap([],date,{...auth,authorized_dates:[...auth.authorized_dates,'2026-12-18']}),/AUTHORITY/);
});
test('preserve existing work and accept only an exact unique open PR',()=>{
  const branch='automation/culture-taste-2026-10-12';
  const pr={number:53,state:'OPEN',headRefName:branch,headRefOid:sha,baseRefName:'preview-build-v1',isCrossRepository:false};
  assert.equal(branchDecision(branch,[],null,null).action,'PREPARE_PRIVATE_DRAFT');
  assert.equal(branchDecision(branch,[pr],sha,sha).action,'CONTINUE_EXISTING_PR');
  for(const args of [[[],sha],[[],null,sha],[[pr,pr],sha],[[pr],null],[[pr],sha,'c'.repeat(40)],
      [[{...pr,baseRefName:'main'}],sha],[[{...pr,state:'CLOSED'}],sha],[[{...pr,isCrossRepository:true}],sha]])
    assert.equal(branchDecision(branch,...args).ready,false);
});
test('neighbor exclusions bind actual dated radar events to the correct official source',()=>{
  const issue={issue_id:date,stories:[{id:'x',title:'Work',media:{origin_url:'https://example.org/show'}}]};
  const radar={date,items:[{id:'event',included_story_id:'x'},{id:'extra',official_url:'https://example.org/music'}]};
  assert.deepEqual(adjacentEvents(date,radar,issue).map(x=>x.official_url),['https://example.org/show','https://example.org/music']);
  assert.throws(()=>adjacentEvents(date,radar,{...issue,stories:[]}),/REFERENCE/);
  assert.throws(()=>adjacentEvents(date,{...radar,date:'2026-12-18'},issue),/IDENTITY/);
});
