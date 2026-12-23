import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,readFile,readdir,writeFile} from 'node:fs/promises';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {initEditorialWorkspace,readEditorialWorkspace} from '../scripts/lib/editorial-workspace.mjs';
import {claim,renew} from '../scripts/lib/daily-session.mjs';
import {applyPacket,compileReview} from '../scripts/lib/daily-packets.mjs';
import {projectStories} from '../scripts/lib/daily-package.mjs';
import {handoff,followDeployment,checkWriteWindow} from '../scripts/lib/daily-control.mjs';
import {RESEARCH_CHECKS} from '../scripts/lib/preview-policy.mjs';
import {readJson} from '../scripts/lib/files.mjs';
import {evaluateDailyPreflight} from '../scripts/lib/daily.mjs';
import {sourcePlan} from '../scripts/lib/source-library.mjs';
import {checkpoint} from '../scripts/lib/daily-recovery.mjs';

const date='2026-12-20', at=date+'T11:05:00+08:00', now=new Date(at);
const policy=await readJson('automation/daily-policy.json');
const setup=async fn=>{
  const workspace=await mkdtemp(path.join(os.tmpdir(),'editor-replay-'));
  try {
    const c={workspace,repoRoot:process.cwd(),date};
    await initEditorialWorkspace({...c,now});
    c.owner=(await claim(c,null,now.getTime())).owner;
    await fn(c);
  } finally { await rm(workspace,{recursive:true,force:true}); }
};
const article = n=>{
  const id='story-'+n;
  const sources=Array.from({length:10},(_,i)=>({title:'Example '+i,publisher:'Fixture',url:'https://example.org/'+n+'/'+i,
    accessed_at:at,actually_read:true,substantive:true,kind:'information',underlying_source_id:id+'-source-'+i,
    supports:['test'],reading_notes:'Private observation '+i,...(i===0 && {browser_verified_at:at})}));
  return {article:{story_id:id,title:'测试 '+n,canonical_event_id:id,draft_markdown:'### 中文\n\n正文\n\n### English\n\nCopy'},
    sources,story:{titleEn:'Test '+n,deckEn:'Deck',level:'P1',category:'fashion',alt:'图',caption:'说明',altEn:'Image',captionEn:'Image caption'},
    media:{origin_url:sources[0].url,external_image_url:'https://example.org/'+n+'/photo.jpg',credit:'Fixture',origin_authority:'first_party_official'}};
};
const packet={target_date:date,expected_revision:0,operation_id:'p1',stories:Array.from({length:10},(_,n)=>article(n))};
const final={target_date:date,expected_revision:1,order:packet.stories.map(s=>s.article.story_id),checks:Object.fromEntries(RESEARCH_CHECKS.map(c=>[c,'test'])),
  edition:{title:'刊',titleEn:'Title',intro:'导读',introEn:'Intro',position:'说明',positionEn:'Position',closingEn:'Closing',variation:'New',cover:'<svg />',art_direction:{}}};

test('early scheduler waits for the local window and only the given daily window permits a write',async()=>{
  assert.equal(checkpoint(date,11,Date.parse(date+'T10:55:19+08:00')).wait_ms,281000);
  assert.throws(()=>checkWriteWindow(date,Date.parse(date+'T10:59:59+08:00')),/CLOSED/);
  checkWriteWindow(date,Date.parse(date+'T11:00:00+08:00'));
  assert.throws(()=>checkWriteWindow(date,Date.parse(date+'T18:00:00+08:00')),/CLOSED/);
  assert.throws(()=>checkWriteWindow('2026-12-19',now.getTime()),/CLOSED/);
  const pre=await evaluateDailyPreflight({repoRoot:process.cwd(),now,issueDate:date});
  assert.deepEqual(pre.blockers,[]);
  const queue=sourcePlan({library:await readJson('automation/source-library.json'),radar:await readJson('automation/brand-radar.json'),date,now});
  assert.equal(queue.checked_subjects,0);
  assert.equal(queue.total_subjects,pre.brand_radar.full_registry_subjects.length);
});

test('packet replay is idempotent, binds editorial evidence and keeps private notes out of publication',()=>setup(async c=>{
  const report=await applyPacket(c,packet,policy,now);
  assert.equal(report.ready,10);
  assert.equal(report.reads,100);
  assert.equal(report.next.action,'COMPLETE_REQUIRED_SOURCE_SCAN');
  assert.ok((await applyPacket(c,packet,policy,now)).replayed);
  const changed=structuredClone(packet);
  changed.stories[0].story.alt='另一个描述';
  await assert.rejects(applyPacket(c,changed,policy,now),/OPERATION_ID_REUSED/);
  await assert.rejects(compileReview(c,{...final,expected_revision:0},policy,now),/STALE_REVIEW/);
  const review=await compileReview(c,final,policy,now);
  assert.equal(review.browser_checks.length,10);
  const stories=projectStories((await readEditorialWorkspace(c)).state,review);
  assert.equal(stories.length,10);
  assert.doesNotMatch(JSON.stringify(stories),/Private observation|actually_read|browser_verified_at/);
  const filename=path.join(c.workspace,(await readdir(c.workspace)).find(f=>f.startsWith('packet-')));
  const data=JSON.parse(await readFile(filename,'utf8'));
  data.parts[0].media.credit='substitution';
  await writeFile(filename,JSON.stringify(data));
  await assert.rejects(compileReview(c,final,policy,now),/PACKET_BINDING_FAILED/);
}));

test('one incomplete source cannot obtain read credit or a complete review',()=>setup(async c=>{
  const partial=structuredClone(packet);
  partial.stories[2].sources[0].actually_read=false;
  await assert.rejects(applyPacket(c,partial,policy,now),/READ_SOURCE_EVIDENCE_INCOMPLETE/);
  partial.stories[2].sources.splice(1,1);
  partial.stories[2].sources[0].actually_read=true;
  const p=await applyPacket(c,partial,policy,now);
  assert.equal(p.ready,9);
  assert.equal(p.scan,0);
  assert.equal(handoff(p,{},false).step,'CONTINUE_EDITING');
  await assert.rejects(compileReview(c,final,policy,now),/ARTICLE_WORK_INCOMPLETE/);
  assert.equal(handoff({state:'ACCESS_UNCONFIRMED'},{},false).step,'RESTORE_NETWORK');
  assert.equal(handoff({state:'DELIVERED'},{},true),undefined);
}));

test('pending deployment only checks the dispatched SHA and never repeats a write',async()=>{
  const initial={state:'AWAITING_DEPLOYMENT',sha:'a'.repeat(40)};
  let calls=0,verified=0;
  const opts={initial,pause:async()=>{},readRun:async sha=>({head_sha:sha,event:'workflow_dispatch',
    status:++calls===3?'completed':'in_progress',conclusion:'success'}),verify:async()=>{verified++;return {state:'DELIVERED'};}};
  assert.equal((await followDeployment(opts)).state,'DELIVERED');
  assert.equal(calls,3);
  assert.equal(await followDeployment({...opts,readRun:async()=>({head_sha:'other'})}),initial);
  assert.equal(await followDeployment({...opts,limit:1}),initial);
  assert.equal(verified,1);
});
test('real daily CLI forwards date and lease to offline edit and final packet handlers',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'ct-editor-cli-'));
  try {
    const day='2099-12-20',clock=new Date(day+'T11:09:00+08:00');
    const c={workspace:path.join(root,day,'editorial'),repoRoot:process.cwd(),date:day};
    await initEditorialWorkspace({...c,now:clock});
    const lease=await claim(c,null,clock.getTime());
    await renew(c,lease,{idle:true});
    const input=path.join(root,'edit.json');
    // Run only the packet save. Throw on any network or Git write.
    const harness=`
      import {mock} from 'node:test';
      import cp from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      mock.timers.enable({apis:['Date'],now:${clock.getTime()}});
      cp.execFileSync=(file,args)=>{
        if (file!=='git') throw Error('EXTERNAL_CALL');
        if (args[0]==='remote' && args[1]==='get-url') return 'https://github.com/GUAiZzz/culture-taste-daily.git';
        if (args[0]==='rev-parse') return process.cwd();
        if (['status','branch','worktree'].includes(args[0])) return '';
        throw Error('UNEXPECTED_GIT');
      };
      syncBuiltinESMExports();
      await import(${JSON.stringify(new URL('../scripts/daily-run.mjs',import.meta.url).href)});
    `;
    const script=path.join(root,'offline-editor.mjs');
    await writeFile(script,harness);
    const invoke=()=>{
      const out=execFileSync(process.execPath,[script,'--workspace-root',root,
        '--date',day,'--hour','11','--owner',lease.owner,'--packet',input],{encoding:'utf8',stdio:'pipe'});
      return JSON.parse(out);
    };
    await writeFile(input,JSON.stringify(packet).replaceAll(date,day));
    const saved=invoke();
    assert.equal(saved.ready,10);
    assert.equal(saved.revision,1);
    assert.equal(invoke().replayed,true);
    await writeFile(input,JSON.stringify(final).replaceAll(date,day));
    // An incomplete scan must still be caught by the normal cycle. Stop the
    // child at that first external step and verify the private binding.
    assert.throws(()=>invoke(),e=>JSON.parse(e.stdout).code==='RECONCILIATION_PROCESS_FAILED');
    const result=await readJson(path.join(c.workspace,'daily-review.json'));
    assert.equal(result.target_date,day);
    assert.equal(result.workspace_digest,(await readEditorialWorkspace(c)).digest);
  } finally { await rm(root,{recursive:true,force:true}); }
});

import { makePacket } from '../scripts/lib/desk-control.mjs';
test('a complete different event replaces a failed story atomically and retains the full original in the archive',t=>setup(async c=>{
  t.mock.timers.enable({apis:['Date'],now:now.getTime()});
  const start=structuredClone(packet);
  start.stories[0].story.level='major';
  await applyPacket(c,start,policy,now);
  const {state}=await readEditorialWorkspace(c);
  const articles=[{id:'story-0',category:'fashion',level:'major',event:'story-0'}];
  const job={task:'story',substitute:'story-0',categories:['fashion'],level:'major',articles};
  const row=article(11);
  row.story.level='major';
  row.sources[6].url='https://other.example.org/work/11';
  Object.assign(row.media,{external_image_url:'https://example.org/new/11.jpg',visual_description:'A new work',
    provenance_verified_at:at,health_verified:true,fallback_verified:true,production_rights:'unknown'});
  const edit=()=>makePacket(job,{stories:[row]},{state,policy});
  row.sources[2].actually_read=false;
  assert.throws(edit,/READ_SOURCE/);
  assert.equal((await readEditorialWorkspace(c)).state.archived_articles.length,0);
  row.sources[2].actually_read=true;
  const replacement=edit();
  assert.deepEqual(replacement.retire_articles.map(a=>a.story_id),['story-0']);
  const result=await applyPacket(c,replacement,policy,now);
  assert.equal(result.ready,10);
  const saved=(await readEditorialWorkspace(c)).state;
  assert.equal(saved.articles.length,10);
  assert.equal(saved.archived_articles[0].article.story_id,'story-0');
  assert.equal(saved.archived_articles[0].article_sources.sources.length,10);
  assert.ok(saved.articles.some(a=>a.story_id==='story-11'));
  assert.ok((await applyPacket(c,replacement,policy,now)).replayed);
}));
