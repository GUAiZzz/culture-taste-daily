// One unattended Shanghai edition. No scheduler, model-generated shell or
// publication authority here: daily-run owns all edits, checks and releases.
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, readdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import { git, assertRepository } from './lib/github-scope.mjs';
import { readJson, sha256, exists } from './lib/files.mjs';
import { saveReleaseReceipt as persist } from './lib/preview-handoff.mjs';
import { shanghaiDate, PREVIEW_BASE } from './lib/preview-policy.mjs';
import { optional, running } from './lib/daily-session.mjs';
import { checkpoint } from './lib/daily-recovery.mjs';
import { allowNewWrite } from './lib/daily-control.mjs';
import { readEditorialWorkspace, editorialWorkspaceStatus, externalWorkspacePath, workspaceTimestamp } from './lib/editorial-workspace.mjs';
import { inspectFallback } from './lib/desk-fallback.mjs';
import { reviewPlan,repairRow } from './lib/desk-health.mjs';
import { loadFinish } from './lib/desk-finish.mjs';
import { createCheck, resumeDraft, enableDraftChecks } from './lib/desk-check.mjs';
import { editionDelivered } from './lib/daily-publish.mjs';
import { verifyTone, assign, useAssignments, prepareDetails, failedWork } from './lib/desk-prep.mjs';
import { nextScanBatch } from './lib/scan-decisions.mjs';
import { instructions, runWorker, renderSheet } from './lib/desk-worker.mjs';
import { skipPrevious, identityConflict } from './lib/desk-identity.mjs';
import { supervise, allowance, makeTask, lastPacket, shouldCollect, codeOf, alternateLane, reportingPlan, automaticRestarts } from './lib/desk-control.mjs';

process.umask(0o077);
const {values}=parseArgs({options:{'workspace-root':{type:'string'}}});
const repo=process.cwd(),date=shanghaiDate(),start=checkpoint(date,11,Date.now());
const identity=assertRepository();
if (identity.root!==repo || start.wait_ms>600000) throw new Error('CHECKOUT_OR_SCHEDULE');
const root=await externalWorkspacePath(repo,values['workspace-root']);
const dated=path.join(root,date), workspace=path.join(dated,'editorial');
const ops=path.join(dated,'operations');
const desk=await externalWorkspacePath(repo,path.join(dated,'desk'),{create:true});
if (desk!==path.join(dated,'desk')) throw new Error('DESK_WORKSPACE_SYMLINK');
const status=path.join(desk,'status.json'), session=path.join(desk,'session.json');
const policy=await readJson('automation/daily-policy.json');
const tone=path.join(root,'harrytone-verify','harry-tone');
const {commit}=await readJson('dependencies/harrytone.json');
const receipt='.stage4/operations/'+date+'.json';
const packaged=()=>exists('src/issues/'+date);
const now=()=>workspaceTimestamp();
const s=await optional(status)??{date,started_at:now(),turns:0,cached:0,fresh:0,output:0,idle:0,restarts:0,history:[]};
const open=()=>allowNewWrite(date);
const temp=async()=>realpath(await mkdtemp(path.join(tmpdir(),'ct-editor-')));
const ownerFile=path.join(workspace,'.daily-owner.json');
let owner,toneInfo;
async function report(phase,task) {
  s.allowance=allowance(s);s.phase=phase;s.task=task;s.updated_at=now();
  s.history.push({at:s.updated_at,phase,task,revision:s.revision,reason:s.reason});
  s.automatic_restarts=automaticRestarts(s.history);
  await persist(status,s);
  console.log(JSON.stringify({date,at:s.updated_at,phase,task,revision:s.revision,reason:s.reason}));
}

async function invoke({collect=false,packet,execute=true}={}) {
  if (packet && !open()) throw new Error('PUBLICATION_WINDOW_CLOSED');
  const args=['scripts/daily-run.mjs','--workspace-root',root,'--date',date,'--hour','11',
    ...(owner?['--owner',owner]:[]),...(collect?['--collect']:[]),...(packet?['--packet',packet]:[]),
    ...(execute && open()?['--execute']:[])];
  let stdout;
  try {stdout=execFileSync(process.execPath,args,{encoding:'utf8',stdio:['ignore','pipe','inherit'],maxBuffer:4000000});}
  catch (e) {if (e.status!==1 || !e.stdout) throw new Error('DAILY_RUN_INTERRUPTED');stdout=e.stdout;}
  const outcome=lastPacket(stdout);
  if (outcome.owner) {
    if (owner && owner!==outcome.owner) throw new Error('DAILY_OWNER_EXPIRED');
    owner=outcome.owner;
    await persist(session,{owner,date});
  }
  if (outcome.state==='EDITORIAL_WORK' && !owner) throw new Error('DAILY_OWNER_MISSING');
  if (outcome.revision!=null) s.revision=outcome.revision;
  delete outcome.owner;
  return outcome;
}

async function begin() {
  if (start.wait_ms) await pause(start.wait_ms);
  if (!open()) return invoke({execute:false});
  const active=await optional(ownerFile),stored=await optional(session);
  if (running(active?.pid) || running(s.worker_pid)) return {state:'BUSY'};
  if (active && !active.closed && active.owner===stored?.owner && stored.date===date) owner=stored.owner;
  if (!owner && !active?.closed && active?.expires>Date.now()) return {state:'BUSY'};
  const previous=(await readdir(ops).catch(e=>{if (e.code!=='ENOENT') throw e;return [];}))
    .filter(n=>/^[0-9a-f-]{36}\.json$/.test(n));
  const runs=await Promise.all(previous.map(n=>readJson(path.join(ops,n))));
  const collect=shouldCollect(runs,await exists(path.join(ops,'discovery.json')));
  s.collection=collect?'requested':'reused';
  await report('RECONCILING');
  return invoke({collect});
}
async function snapshot() {
  const current=await readEditorialWorkspace({repoRoot:repo,workspace});
  const {state}=current;
  const progress=editorialWorkspaceStatus({...current,policy});
  const articles=[],parts=[],bindings=new Map();
  for (const op of [...state.operations].reverse()) {
    const record=await optional(path.join(workspace,'packet-'+op.revision+'-'+sha256(op.operation_id)+'.json'));
    for (const part of record?.parts??[]) {
      const item=state.articles.find(a=>a.story_id===part.story.id);
      if (!item||articles.some(a=>a.id===part.story.id)) continue;
      parts.push(part);
      bindings.set(item.story_id,{record,op});
      articles.push({id:item.story_id,title:item.title,event:item.canonical_event_id,
        category:part.story.category,level:part.story.level,origin_url:part.media.origin_url,external_image_url:part.media.external_image_url});
    }
  }
  if (articles.length!==state.articles.length) throw new Error('MISSING_STORY_PACKET');
  return {state,articles,progress,parts,bindings};
}
async function next() {
  const {state,articles,progress,parts,bindings}=await snapshot();
  const inbox=await readJson(path.join(ops,'scan-inbox.json'));
  const rows=await readJson(path.join(ops,'discovery.json'));
  const batch=nextScanBatch(inbox,state,rows);
  Object.assign(s,{revision:state.revision,scanned:progress.checked_scan_records,ready:progress.source_ready_for_package,
    reads:progress.qualifying_read_sources,found:state.source_scan.filter(r=>r.result==='FOUND').length});
  let work=makeTask({batch,articles,progress,repair:s.repair,substitute:s.substitute});
  let retained,pages=[];
  if (work.task==='edition' || (work.repair && s.retry && s.replace?.length && progress.issue_source_ready_for_package)) {
    const plan=await reviewPlan(parts,date,s);
    if (plan.repair) {
      if (s.repair!==plan.repair || plan.substitute) s.retry=null;
      s.repair=plan.repair;s.replace=plan.replace;s.substitute=plan.substitute;
      work=makeTask({batch,articles,progress,repair:s.repair,substitute:s.substitute});
    } else {
      if (s.repair) s.retry=null;
      s.repair=null;s.replace=null;s.substitute=null;
      work=makeTask({batch,articles,progress});
      pages=plan.pages;
      work.browser_required=pages.map(p=>p.url);
      for (const article of articles) {
        const media=plan.media.find(m=>m.story_id===article.id);
        article.origin_url=media.origin_url;article.external_image_url=media.external_image_url;
      }
    }
  }
  if (work.repair) {
    const {record,op}=bindings.get(work.repair);
    retained=repairRow(record,op,work.repair,date);
    work.replace=s.replace??[];
  }
  if (work.task!=='scan') {
    const plan=await readJson(path.join(ops,'editorial-plan.json'));
    const recentlyPublished=[];
    for (const d of [...new Set(plan.history.filter(r=>r.window==='prior_two').map(r=>r.date))]) {
      if (!/^\d{4}-\d\d-\d\d$/.test(d)) throw new Error('INVALID_PRIOR_ISSUE_DATE');
      const past=await readJson('src/issues/'+d+'/issue-manifest.public.json');
      for (const row of past.stories) recentlyPublished.push({id:row.id,title:row.title,
        origin_url:row.media?.origin_url,external_image_url:row.media?.external_image_url});
    }
    Object.assign(work,{articles,recentlyPublished,pool:plan.pool,focus:plan.focus,beats:plan.beats,exploration:plan.exploration,
      found:state.source_scan.filter(r=>r.result==='FOUND'),previous:plan.history.map(({id,date,angle,category})=>({id,date,angle,category}))});
  }
  if (s.reason?.startsWith('DUPLICATE_')) s.retry=null;
  const assignment=assign(work,s);
  if (work.task==='story' && !work.repair) {
    assignment.plan=work.substitute?{remaining_stories:1,input_target:80000,output_target:14000}:reportingPlan(s);
    if (s.reason==='RESELECT_FOR_EVIDENCE') {
      assignment.excluded=s.failedUrls;
      assignment.expansion=assign({...work,pool:[],found:[]},s).expansion;
    }
  }
  if (work.task==='story' && alternateLane(s)) {
    assignment.alternate_lane=true;
  }
  return {work:work.task==='story'?skipPrevious(assignment):assignment,state,articles,task:work.task,retained,pages};
}
async function edit({work,state,articles,retained,pages}) {
  const {task}=work;
  const dir=await temp();
  const prior=!s.reason?.startsWith('DUPLICATE_')&&s.retry?.revision===state.revision?s.retry.dir:undefined;
  s.retry={revision:state.revision,dir,selected:work.selected};
  if (task==='story'&&!prior&&!work.repair) work.previews=await prepareDetails(work,state,dir);
  const context={date,task,repo,tone,commit,now:now(),reason:s.reason,previous_attempt_readonly:prior,
    ...(work.plan?{plan:work.plan}:{}),
    ...(task!=='scan'?{toneInfo}:{}),
    ...(task==='edition'||work.repair?{editorial_readonly:workspace}:{}),
    ...(task==='edition'?{plan_readonly:path.join(ops,'editorial-plan.json')}:{})};
  const images=[];
  if (task==='story') {
    const {image,...evidence}=await inspectFallback(date,work.repair?state.articles.findIndex(a=>a.story_id===work.repair):articles.length-Number(!!work.substitute));
    await writeFile(path.join(dir,'fallback.png'),image,{flag:'wx'});
    await writeFile(path.join(dir,'fallback.json'),JSON.stringify(evidence),{flag:'wx'});
    const saved=await resumeDraft(prior,dir,date);
    if (!saved && retained) {
      await writeFile(path.join(dir,'draft.json'),JSON.stringify({stories:[retained]}),{flag:'wx'});
    }
    if (saved) {
      if (identityConflict(saved.candidate,articles,work.repair)) {
        s.retry=null;
        return {reason:'DUPLICATE_EVENT'};
      }
      work.resume=saved;
    }
  }
  if (task==='edition') {
    if (pages.length) await writeFile(path.join(dir,'browser-required.json'),JSON.stringify(pages),{flag:'wx'});
    const image=path.join(dir,'final.jpg');
    await writeFile(image,await renderSheet(date,articles,await temp()),{flag:'wx'});
    images.push(image);
    context.visual_order=articles.map(a=>a.id);
  }
  await writeFile(path.join(dir,'input.json'),JSON.stringify(work),{flag:'wx'});
  const prompt=await instructions(task,context);
  const check=createCheck(work,{state,policy,commit,retained},dir);
  const result=await runWorker({task,dir,prompt,date,images,check,work,pages,minutes:task==='scan'?5:17,
    onStart:async pid=>{s.worker_pid=pid;await persist(status,s);}});
  delete s.worker_pid;
  if (!result.packet) return failedWork(work,dir,result,s);
  const checked=await check(result.packet,result.proof);
  return {packet:checked.packet,usage:result.usage,reason:checked.reason};
}

async function stage(packet) {
  const hash=sha256(JSON.stringify(packet));
  await persist(path.join(desk,hash+'.json'),packet);
  return {hash,revision:packet.expected_revision,edition:Boolean(packet.edition)};
}
async function submit(pending) {
  if (!/^[a-f0-9]{64}$/.test(pending.hash)) throw new Error('INVALID_PENDING');
  const file=path.join(desk,pending.hash+'.json');
  if (sha256(JSON.stringify(await readJson(file)))!==pending.hash) throw new Error('PACKET_CHANGED');
  if ((await optional(receipt))?.execution_authorized) return invoke();
  return invoke({packet:file,execute:pending.edition});
}
async function verify(outcome) {
  const live=await readJson('.stage4/operations/live.json');
  const record=await readJson(receipt);
  // GitHub creates the merge remotely. Read the local, authorized PR head
  // for the story list, while matching the live artifact to the merge.
  if (!/^[a-f0-9]{40}$/.test(record.source_commit) || record.date!==date || !record.execution_authorized) return false;
  const manifest=JSON.parse(git(['show',record.source_commit+':src/issues/'+date+'/issue-manifest.public.json']));
  return outcome.date===date && outcome.delivered===true && outcome.artifact===live.artifact_digest
    && outcome.sha===record.merge_commit && Date.parse(live.verified_at)>=Date.parse(s.started_at)
    && editionDelivered(live,date,outcome.sha,manifest.stories,record);
}
async function main() {
  toneInfo=await verifyTone(repo,tone);
  await useAssignments(s);
  await enableDraftChecks(s);
  if (await exists(path.join(workspace,'state.json'))) {
    const {progress}=await snapshot();
    s.ready=progress.source_ready_for_package;s.reads=progress.qualifying_read_sources;
  } else s.ready=0;
  if (identity.dirty && identity.branch!=='automation/culture-taste-'+date) throw new Error('PROTECT_DIRTY_WORKTREE');
  if (identity.branch!==PREVIEW_BASE && !/^automation\/culture-taste-\d{4}-\d\d-\d\d$/.test(identity.branch))
    throw new Error('UNEXPECTED_DESK_BRANCH');
  await loadFinish(desk,s,date);
  return supervise({start:begin,authorized:async()=>Boolean((await optional(receipt))?.execution_authorized),open,pause,continue:()=>invoke(),report,verify,packaged,stage,submit,edit,next},s);
}
// A kernel-held loopback lock expires even after SIGKILL. No request handler,
// data or remote access. The dated workspace lease fences the actual writer.
const lock=createServer(socket=>socket.destroy());
lock.once('error',()=>{console.error('DESK_BUSY');process.exitCode=1;});
lock.listen(49152+parseInt(sha256(root).slice(0,4),16)%16000,'127.0.0.1',async()=>{
  try { const phase=await main();if(phase!=='DELIVERED') process.exitCode=1; }
  catch (e) {await report(codeOf(e));process.exitCode=1;}
  finally {lock.close();}
});
