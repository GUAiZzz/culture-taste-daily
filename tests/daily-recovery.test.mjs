import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { initEditorialWorkspace, mutateEditorialWorkspace, workspaceDate, editorialWorkspaceStatus } from '../scripts/lib/editorial-workspace.mjs';
import { claim, renew, deliveryRoute } from '../scripts/lib/daily-session.mjs';
import { observe, mediaProgress, nextEditorialAction, eligibleDelivery, checkpoint } from '../scripts/lib/daily-recovery.mjs';
import { discover, collectRoute } from '../scripts/lib/daily-discovery.mjs';
import { saveReleaseReceipt, releaseDestination, recordVerifiedRelease } from '../scripts/lib/preview-handoff.mjs';
import { readJson } from '../scripts/lib/files.mjs';
import { attestHealth, editionDelivered, verifiedReadOnly, failureSummary } from '../scripts/lib/daily-publish.mjs';
import { policyDigest } from '../scripts/lib/preview-policy.mjs';

const date = '2026-12-17', sha = 'a'.repeat(40);
const time = value => Date.parse(date + 'T' + value + ':00+08:00');
const fixture = async action => {
  const root = await mkdtemp(path.join(tmpdir(),'daily-run-'));
  try { await action(root); } finally { await rm(root,{recursive:true,force:true}); }
};
test('routine output is bounded while a failed check remains identifiable', () => {
  const output=failureSummary('not ok 268 - browser coverage\n'+('ok healthy test\n'.repeat(300)),'Error: load timeout\n'+'x'.repeat(20000));
  assert.ok(output.length<=2400);
  assert.match(output,/not ok 268/);
  assert.match(output,/load timeout/);
});

test('a stale count clears independently of human and unresolved media holds', () => fixture(async workspace => {
  const context = {workspace,repoRoot:process.cwd()};
  const current = await initEditorialWorkspace(context);
  current.state.blockers = ['FORMAL_STORY_COUNT_MISMATCH','CANDIDATE_NOT_LOCKED','RIGHTS_HOLD'].map(code=>({code,detail:'hold'}));
  for (let n=0;n<10;n++) {
    const story_id = 'case-' + n;
    current.state.articles.push({story_id,title:story_id,canonical_event_id:story_id});
    current.state.article_sources.push({story_id,canonical_event_id:story_id,sources:[]});
  }
  const status = editorialWorkspaceStatus({...current,policy:await readJson('automation/daily-policy.json')});
  assert.ok(status.blockers.includes('RIGHTS_HOLD'));
  assert.ok(status.blockers.includes('ARTICLE_WORK_INCOMPLETE'));
  assert.ok(!status.blockers.includes('FORMAL_STORY_COUNT_MISMATCH'));
  assert.equal(current.state.blockers.length,3);
}));
test('98 scans missing take precedence over absent lock and candidates never count as verified media', () => {
  const progress = {stories:Array.from({length:10},(_,n)=>({story_id:String(n)})), workspace_digest:'v1',issue_source_ready_for_package:true};
  const media = mediaProgress({target_date:date,workspace_digest:'v1',candidates:progress.stories.slice(0,9)},progress,date);
  assert.equal(media.verified,0);
  const queue = {total_subjects:99,checked_subjects:1,next_subject:'pending'};
  assert.equal(nextEditorialAction(progress,queue,media).remaining,98);
  queue.checked_subjects=99;
  assert.equal(nextEditorialAction(progress,queue,media).stories.length,10);
  assert.equal(mediaProgress({target_date:date,workspace_digest:'v0',media:[]},progress,date).verified,0);
});
test('expired agents cannot write or release after a new owner takes over', () => fixture(async workspace => {
  const context = {workspace,repoRoot:process.cwd()};
  await initEditorialWorkspace(context);
  const one = await claim(context);
  assert.equal(await claim(context),null);
  await renew(context,one,{idle:true});
  assert.equal(await claim(context),null);
  const two = await claim(context,undefined,Date.now()+1900000);
  await assert.rejects(renew(context,one),/OWNER_EXPIRED/);
  await assert.rejects(mutateEditorialWorkspace({...context,owner:one.owner,input:{operation_id:'old',expected_revision:0}}),/OWNER_EXPIRED/);
  await renew(context,two,{idle:true,closed:true});
  await assert.rejects(claim(context,two.owner),/OWNER_EXPIRED/);
}));
test('single daily start waits for 11 and keeps the 18:00 cutoff without afternoon tasks', () => {
  assert.equal(checkpoint(date,11,time('10:56')).wait_ms,240000);
  assert.equal(checkpoint(date,11,time('18:00')).reconcile_only,true);
  assert.equal(checkpoint(date,11,time('15:05')).reconcile_only,false);
  assert.equal(checkpoint('2026-12-16',11,time('15:05')).reconcile_only,true);
  for (const hour of [13,14,15,17,18]) assert.throws(()=>checkpoint(workspaceDate(),hour,Date.now()));
});
test('retry only transient reads, never authorize publication from a partial snapshot',async () => {
  const delays = [];
  const api = await observe(()=>{throw new Error('ENOTFOUND');},ms=>delays.push(ms));
  assert.deepEqual(delays,[2000,8000]);
  assert.equal((await observe(()=>{throw new Error('HTTP 403');})).attempts,1);
  const online = {github:api,pages:{status:'OK'},live:{today_disposition:'formal'}};
  assert.equal(deliveryRoute(online,false),'OFFLINE_EDIT');
  assert.equal(deliveryRoute(online,true),'UNKNOWN');
});
test('discovery checkpoints survive restarts and cannot attest reading',async () => {
  const url = 'https://example.org/news';
  const hit = await collectRoute(url,async()=>({status:200,headers:{get:()=> 'text/html'},
    body:{sample:async()=>'<title>Press</title><a href="/story">Story</a><a href="https://other.org/">Offsite</a>'}}));
  assert.deepEqual(hit.value.links,[['https://example.org/story','Story']]);
  let saved;
  await discover([{id:'brand',routes:[{url}]}],[],rows=>{saved=rows;},()=>hit);
  assert.equal(saved[0].attempts[0].discovery_only,true);
  const prior = [{id:'denied',attempts:[{status:'UNKNOWN'}]}];
  const next = await discover([{id:'denied',routes:[{url}]},{id:'scanned',scan_status:'NO_NEW_SIGNAL',routes:[{url}]},
    {id:'new',scan_status:'PENDING',routes:[{url}]}],prior,()=>{},()=>hit);
  assert.deepEqual(next.map(r=>r.id),['denied','new']);
  assert.equal(next[0].attempts[0].status,'UNKNOWN');
  await discover([{id:'brand',routes:[{url}]}],saved,assert.fail,assert.fail);
});
test('an existing PR, merge and deployed formal issue are different resume stages', () => {
  const online = {github:{status:'OK'},pages:{status:'OK'},live:{today_disposition:'other'},prs:[]};
  assert.equal(deliveryRoute(online,true),'MISSING');
  online.prs.push({state:'OPEN'});
  assert.equal(deliveryRoute(online,false),'CONTINUE_PR');
  online.prs=[{state:'MERGED',mergeCommit:{oid:sha}}];
  assert.equal(deliveryRoute(online,true),'RESUME');
  online.live={today_disposition:'formal',source_commit:sha};
  assert.equal(deliveryRoute(online,false),'VERIFY');
  assert.equal(deliveryRoute({...online,state:'DUPLICATE_PR'},false),'REVIEW_DUPLICATE');
});
test('dry runs and failed rechecks cannot destroy an executed, subsequently verified release', () => fixture(async root => {
  const file=path.join(root,date+'.json');
  const receipt={kind:'preview_release_receipt',execution_authorized:true,merge_requested_at:'first',merge_commit:sha,
    source_commit:'b'.repeat(40),date,state:'PREVIEW_DISPATCHED',validated_runtime:{formal_story_count:10}};
  await saveReleaseReceipt(file,receipt);
  const dry={kind:receipt.kind,state:'STOPPED'};
  await saveReleaseReceipt(releaseDestination(file,dry),dry);
  assert.deepEqual(await readJson(file),receipt);
  await assert.rejects(saveReleaseReceipt(file,dry),/EXECUTION_RECEIPT_EXISTS/);
  const live={date,state:'PREVIEW_DEPLOYED',source_commit:sha,artifact_digest:'f'.repeat(64),latest_issue:date,
    latest_formal_issue:date,latest_issue_status:'formal',routes:Array.from({length:13},(_,i)=>String(i))};
  assert.equal(eligibleDelivery(live,date,sha,10),true);
  for (const change of [{latest_issue_status:'preview'},{latest_issue:'2026-12-11'},{source_commit:'other'},{routes:['index.html']}]) {
    assert.equal(eligibleDelivery({...live,...change},date,sha,10),false);
    await assert.rejects(recordVerifiedRelease(file,receipt,{...live,...change},1));
  }
  await recordVerifiedRelease(file,receipt,live,35);
  await saveReleaseReceipt(file,{...receipt,state:'PREVIEW_RELEASE_INTERRUPTED'});
  const result=JSON.parse(await readFile(file));
  assert.equal(result.state,'PREVIEW_DEPLOYED');
  assert.equal(result.live_source_commit,sha);
  assert.equal(result.source_commit,'b'.repeat(40));
  assert.equal(result.deploy_run,35);
}));
test('rechecking a completed issue binds its exact story paths and original deployed artifact', () => {
  const stories=Array.from({length:10},(_,i)=>({id:'s-'+i}));
  const live={date,state:'PREVIEW_DEPLOYED',source_commit:sha,artifact_digest:'c'.repeat(64),latest_issue:date,
    latest_formal_issue:date,latest_issue_status:'formal',routes:['index.html','archive/index.html','issues/'+date+'/index.html',
      ...stories.map(s=>'issues/'+date+'/stories/'+s.id+'/index.html')]};
  const receipt={state:live.state,live_source_commit:sha,live_artifact_digest:live.artifact_digest};
  assert.ok(editionDelivered(live,date,sha,stories,receipt));
  assert.equal(editionDelivered({...live,routes:[...live.routes.slice(0,-1),'unexpected']},date,sha,stories,receipt),false);
  assert.equal(editionDelivered({...live,artifact_digest:'d'.repeat(64)},date,sha,stories,receipt),false);
  assert.equal(editionDelivered(live,date,sha,stories,{...receipt,state:'PREVIEW_MERGED'}),false);
});

test('a maintenance change to the base permits re-reading only an already deployed, matching edition', () => {
  const policy={output:{deploy_preview:true}};
  const pr={state:'MERGED',mergeCommit:{oid:sha},headRefOid:'c'.repeat(40)};
  const receipt={date,schema_version:2,kind:'preview_release_receipt',preview_eligible:true,execution_authorized:true,
    merge_attempted:true,state:'PREVIEW_DEPLOYED',source_commit:pr.headRefOid,merge_commit:sha,live_source_commit:sha,
    base_commit:'b'.repeat(40),candidate_digest:'d'.repeat(64),artifact_digest:'e'.repeat(64),live_artifact_digest:'f'.repeat(64),
    policy_digest:policyDigest(policy),validated_runtime:{source_commit:pr.headRefOid},
    private_inputs:{attestation_path:'/private/test-a',research_path:'/private/test-r',
      attestation_sha256:'a'.repeat(64),research_sha256:'b'.repeat(64)}};
  assert.equal(verifiedReadOnly(receipt,pr,date,sha,policy),true);
  assert.equal(verifiedReadOnly({...receipt,execution_authorized:false},pr,date,sha,policy),false);
  assert.equal(verifiedReadOnly({...receipt,state:'PREVIEW_DISPATCHED'},pr,date,sha,policy),false);
  assert.equal(verifiedReadOnly(receipt,pr,date,'a'.repeat(39)+'b',policy),false);
  assert.equal(verifiedReadOnly(receipt,pr,date,sha,{}),false);
});

test('unavailable pages and nonverified images stay blocked', () => {
  const report={scope:'daily',issue_dates:[date],failures:[],checks:[{expect:'page',url:'https://example.org/a',status:'REVIEW_REQUIRED'}]};
  assert.throws(()=>attestHealth(report,{target_date:date}),/SOURCE_REVIEW_REQUIRED/);
  report.checks[0]={expect:'image',status:'PASS'};
  assert.throws(()=>attestHealth(report,{target_date:date,media:[]}),/MEDIA_REVIEW_REQUIRED/);
});
