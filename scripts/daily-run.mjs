import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { readJson } from './lib/files.mjs';
import { git, assertRepository } from './lib/github-scope.mjs';
import { PREVIEW_BASE, shanghaiDate, RESEARCH_CHECKS } from './lib/preview-policy.mjs';
import { externalWorkspacePath, initEditorialWorkspace, readEditorialWorkspace, workspaceTimestamp } from './lib/editorial-workspace.mjs';
import { saveReleaseReceipt as persist } from './lib/preview-handoff.mjs';
import { sourcePlan } from './lib/source-library.mjs';
import { discoverWithRecovery, discoveryHealth, resumable, currentScans } from './lib/daily-discovery.mjs';
import { inventory, makeDesk } from './lib/editorial-desk.mjs';
import { claim, renew, optional, deliveryRoute } from './lib/daily-session.mjs';
import { observe, checkpoint } from './lib/daily-recovery.mjs';
import { prepareBranch, publish, verifyDelivery } from './lib/daily-publish.mjs';
import { handoff, allowNewWrite } from './lib/daily-control.mjs';
import { preflightImages } from './lib/edition-images.mjs';
import { applyPacket, compileReview } from './lib/daily-packets.mjs';
import { assemble } from './lib/daily-package.mjs';

const str = {type:'string'}, flag = {type:'boolean'};
const {values: args} = parseArgs({options:{'workspace-root':str, date:str, hour:str, owner:str, review:str, packet:str,
  collect:flag, execute:flag, finish:flag, 'created-at':str, 'ack-event':str}});
const repoRoot = process.cwd(), date = args.date, hour = Number(args.hour);
if (assertRepository().root !== repoRoot) throw new Error('CHECKOUT_ROOT_REQUIRED');
const schedule = checkpoint(date,hour,Date.now());
if (schedule.wait_ms > 600000) throw new Error('CHECKPOINT_TOO_EARLY');
if (schedule.wait_ms) await wait(schedule.wait_ms);
const root = await externalWorkspacePath(repoRoot,args['workspace-root']);
const folder = await externalWorkspacePath(repoRoot,path.join(root,date,'operations'),{create:true});
const file = name => path.join(folder,name + '.json');
const job = { date, hour, ...schedule, task_created_at: args['created-at'] ?? null,
  started_at:workspaceTimestamp(), id:randomUUID(), collection_requested:Boolean(args.collect), production_eligible:false };
const print = value => console.log(JSON.stringify(value,null,2));
const save = async () => persist(file(job.id),job);
const mark = async phase => {
  job.phase = phase;
  job.last_progress_at = workspaceTimestamp();
  if (phase !== 'STARTED') job.first_progress_at ??= job.last_progress_at;
  await save();
  console.error(job.last_progress_at,phase);
};
const commandJson = (script,params) => {
  try { return JSON.parse(execFileSync(process.execPath,['scripts/' + script + '.mjs',...params],
    {encoding:'utf8',timeout:480000,stdio:['ignore','pipe','pipe']})); }
  catch (error) {
    if (error.status === 1 && error.stdout) return JSON.parse(error.stdout);
    throw new Error('RECONCILIATION_PROCESS_FAILED');
  }
};
const finalOnly = () => checkpoint(date,hour,Date.now()).reconcile_only;
const runCycle = () => commandJson('daily-cycle',['--workspace-root',root,'--date',date,'--online']);

const events = await optional(file('events')) ?? {};
const priorRuns = await Promise.all((await readdir(folder)).filter(name=>/^[0-9a-f-]{36}\.json$/.test(name))
  .map(name=>readJson(path.join(folder,name))));
job.delayed_start = Date.parse(job.started_at) - Date.parse(schedule.scheduled_at) > 600000;
const completed=priorRuns.filter(run=>run.outcome?.state==='DELIVERED').map(run=>Date.parse(run.finished_at));
job.stalled = priorRuns.some(run=>!run.finished_at && Date.now()-Date.parse(run.last_progress_at)>1800000
  && !completed.some(at=>at>=Date.parse(run.last_progress_at)));
if (job.delayed_start || job.stalled) print({date,hour,delayed:job.delayed_start,stalled:job.stalled});
if (args['ack-event']) {
  const event = events[args['ack-event']];
  if (!event?.created_at) throw new Error('UNKNOWN_NOTIFICATION');
  event.reported_at ??= workspaceTimestamp();
  await persist(file('events'),events);
  print({state:'NOTIFICATION_RECORDED',date});
  process.exit(0);
}
await mark('STARTED');
let lease, context;
async function drive() {
  if (date !== shanghaiDate()) {
    const observed = commandJson('operation-state',['--date',date,'--online']);
    return {state:'PRIOR_DATE_RECONCILIATION_ONLY',remote:observed.state,live:observed.live?.latest_issue};
  }
  const workspace = (await initEditorialWorkspace({repoRoot,workspace:path.join(root,date,'editorial'),date})).workspace;
  context = {repoRoot,workspace};
  if (args.collect || args.execute || args.review || args.owner) lease = await claim(context,args.owner);
  if (!lease && (args.collect || args.execute || args.review || args.owner)) {
    const current = await readEditorialWorkspace(context);
    return {state:'BUSY',revision:current.state.revision,last_progress_at:current.state.updated_at};
  }
  let compiled;
  if (args.packet) {
    if (!lease || !args.owner || args.review || args.collect || args.finish || finalOnly()) throw new Error('PACKET_REQUIRES_ACTIVE_EDITOR');
    if ((await optional('.stage4/operations/'+date+'.json'))?.execution_authorized) throw new Error('RECONCILE_EXISTING_RELEASE');
    const packet=await readJson(await externalWorkspacePath(repoRoot,args.packet));
    const policy=await readJson('automation/daily-policy.json');
    if (!packet.edition) {
      if (args.execute) throw new Error('ARTICLE_PACKET_CANNOT_RELEASE');
      await mark('SAVING_EDITORIAL_PROGRESS');
      return applyPacket({...context,date,owner:lease.owner},packet,policy);
    }
    compiled=await compileReview({...context,date},packet,policy);
  }
  if (args.review || compiled) {
    if (!lease || finalOnly()) throw new Error('REVIEW_WINDOW_CLOSED');
    const data = compiled ?? await readJson(await externalWorkspacePath(repoRoot,args.review));
    if (data.target_date !== date || data.workspace_digest !== (await readEditorialWorkspace(context)).digest)
      throw new Error('STALE_REVIEW');
    await persist(path.join(workspace,'daily-review.json'),data);
  }
  let cycle = runCycle();
  const online = cycle.online;
  job.observed = { github:online?.github, pages:online?.pages, remote:online?.state, live:online?.live,
    revision:cycle.progress.revision, scan:cycle.source_library.checked_subjects, images:cycle.media.verified };
  const route = deliveryRoute(online,finalOnly());
  await mark(route);
  if (route === 'OFFLINE_EDIT' || route === 'UNKNOWN') print({ github:online?.github, pages:online?.pages,
    last_verified_formal:(await optional('.stage4/operations/last-formal.json'))?.date ?? null, stale:true });
  if (route === 'RESUME' || route === 'VERIFY') return verifyDelivery(date,online,Boolean(lease && args.execute && route === 'RESUME' && allowNewWrite(date)));
  if (finalOnly() || ['REVIEW_DUPLICATE','REVIEW_IDENTITY','UNKNOWN'].includes(route)) return {state:route};
  if (cycle.next_action.action === 'RESOLVE_PREFLIGHT_FAILURE') return {state:'BLOCKED',next:cycle.next_action};
  const dependency = await readJson('dependencies/harrytone.json');
  const pin = await observe(() => {
    const actual = execFileSync('gh',['api','repos/GUAiZzz/harry-tone/branches/main','--jq','.commit.sha'],
      {encoding:'utf8',timeout:20000,stdio:['ignore','pipe','pipe']}).trim();
    if (actual !== dependency.commit || dependency.repository !== 'GUAiZzz/harry-tone') throw new Error('TONE_PIN');
    return actual;
  });
  const origin = await observe(() => git(['ls-remote','--exit-code','origin','refs/heads/'+PREVIEW_BASE]).split(/\s/)[0]);
  const ready = route !== 'OFFLINE_EDIT' && origin.status === 'OK' && origin.value === online.base_commit && pin.status === 'OK';
  const library = await readJson('automation/source-library.json');
  let rows = resumable(await optional(file('discovery')) ?? [],priorRuns);
  const readable = items => items.filter(r => r.attempts.some(hit => hit.status === 'OK')).length;
  job.probes = { pin, origin, public_source: rows.length ? (readable(rows) ? 'OK' : 'UNKNOWN') : 'NOT_SCANNED' };
  await mark('CHECKED_ACCESS');
  if (lease && !finalOnly() && route !== 'CONTINUE_PR' && !online?.candidate_exists_locally
      && (args.collect || rows.length || priorRuns.some(run=>run.collection_requested))) {
    const saved = await readEditorialWorkspace(context);
    const radar = await readJson('automation/brand-radar.json');
    const queue = sourcePlan({library,radar,date,scan:currentScans(saved.state.source_scan,rows)});
    const subjects = queue.subjects.sort((a,b) => Number(b.cohort === cycle.focus_cohort) - Number(a.cohort === cycle.focus_cohort));
    // Extra feeds remain distinct from the required registry. Never request a
    // route suggested by untrusted HTML or private leads automatically.
    const all = [...subjects,...(library.additional_sources ?? [])];
    if (ready && !args.review && !compiled && (rows.length<all.length || discoveryHealth(all,rows).pending)) {
      await mark('COLLECTING');
      rows = await discoverWithRecovery(all,rows,snapshot => persist(file('discovery'),snapshot),undefined,()=>!finalOnly());
      job.probes.public_source = readable(rows) ? 'OK' : 'UNKNOWN';
      if (currentScans(saved.state.source_scan,rows).length !== saved.state.source_scan.length) cycle = runCycle();
    }
    const health=discoveryHealth(all,rows);
    // Leave all judgments blank. Limit the editor's first read to current
    // transport observations and a few detail titles, never the full HTML.
    const inbox=subjects.map(s=>{
      const attempts=rows.find(r=>r.id===s.id)?.attempts??[];
      const sample=attempts.find(a=>a.status==='OK');
      return {id:s.id,subject:s.name,cohort:s.cohort,
        attempts:attempts.map(a=>[a.url,a.checked_at,a.code??a.status]),title:sample?.value?.title,
        leads:sample?.value?.links?.slice(0,5).map(([,label])=>label.slice(0,100))};
    });
    if (ready && !finalOnly()) await persist(file('scan-inbox'),inbox);
    const required = rows.filter(r=>subjects.some(s=>s.id===r.id));
    const desk = makeDesk({date,rows,library,archive:await inventory(date),focus:cycle.focus_cohort,
      beats:cycle.required_standing_beats,lanes:cycle.required_regional_lanes,
      leads:await optional(file('leads')) ?? [],articles:saved.state.articles});
    await persist(file('editorial-plan'),desk);
    job.discovery = { records:required.length, readable:readable(required), additional:rows.length-required.length,
      pending_access:health.pending, exhausted_access:health.exhausted, candidates:desk.pool.length, review:desk.reviews.length,
      expand:desk.need_more, alerts:desk.active_alerts, next_supplement:desk.gaps.pending_authorized[0] };
    await mark(ready ? 'DISCOVERED' : 'ACCESS_PAUSED');
    if (ready && !health.readable && health.exhausted>0 && !args.review && !compiled && !cycle.progress.issue_source_ready_for_package) return {state:'ACCESS_UNCONFIRMED',
      next:{action:'CHECK_SOURCE_TRANSPORT_AND_USE_VERIFIED_ALTERNATIVES'},probes:job.probes,discovery:job.discovery};
    if (!ready) return {state:'ACCESS_UNCONFIRMED',next:{action:'RESUME_APPROVED_NETWORK_WITH_OWNER'},
      probes:job.probes,discovery:job.discovery};
  }
  if (args.execute && ready && !finalOnly()) {
    if (cycle.next_action.action === 'ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS'
      && !(await optional(path.join(workspace,'daily-review.json')))?.edition)
      return {state:'EDITORIAL_WORK',next:{action:'COMPLETE_EDITION_REVIEW'},required_checks:RESEARCH_CHECKS};
    const publishable=['ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS','RUN_VERIFY_HEALTH_AND_EXACT_HEAD_CI_THEN_PREVIEW_RELEASE'];
    if (!publishable.includes(cycle.next_action.action) && route!=='CONTINUE_PR')
      return {state:'EDITORIAL_WORK',next:cycle.next_action,discovery:job.discovery,revision:cycle.progress.revision,
        required_checks:RESEARCH_CHECKS,media:cycle.media,blockers:cycle.progress.blockers};
    await prepareBranch(date,online);
    cycle = runCycle();
    let imageProof;
    if (cycle.next_action.action === 'ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS' && !assertRepository().dirty) {
      if (!allowNewWrite(date) || deliveryRoute(cycle.online,false)!=='PREPARE' || cycle.online.base_commit!==origin.value)
        throw new Error('REMOTE_CHANGED_RECONCILE');
      await mark('CHECKING_IMAGES');
      const reviewFile=path.join(workspace,'daily-review.json');
      const review=await readJson(reviewFile);
      const { state }=await readEditorialWorkspace(context);
      const backups=(review.media_backups??[]).filter(b=>state.article_sources.some(row=>row.story_id===b.story_id &&
        row.sources.some(s=>s.url===b.origin_url && s.actually_read===true && s.substantive===true &&
          [s.accessed_at,s.revalidated_at].some(at=>at?.startsWith(date)))));
      const checked=await preflightImages({...review,media_backups:backups});
      if (!allowNewWrite(date)) throw new Error('PUBLICATION_WINDOW_CLOSED');
      if (checked.replaced.length) {
        await persist(file('before-image-replacement-'+job.id),review);
        await persist(reviewFile,checked.review);
        job.replaced_images=checked.replaced;
      }
      imageProof={images:checked.images,media:checked.review.media};
      await mark('ASSEMBLING');
      await assemble(context,cycle);
      cycle = runCycle();
    }
    if (!['PREPARE','CONTINUE_PR'].includes(deliveryRoute(cycle.online,finalOnly())) || cycle.online.base_commit !== origin.value)
      throw new Error('REMOTE_CHANGED_RECONCILE');
    if (cycle.next_action.action === 'RUN_VERIFY_HEALTH_AND_EXACT_HEAD_CI_THEN_PREVIEW_RELEASE')
      return publish({date,workspace,online:cycle.online,progress:cycle.progress,mark,imageProof});
  }
  return {state:ready ? 'EDITORIAL_WORK' : 'ACCESS_UNCONFIRMED', next:cycle.next_action,
    required_checks:RESEARCH_CHECKS, discovery:job.discovery, probes:job.probes, observed:job.observed, media:cycle.media,
    digest:cycle.progress.workspace_digest, blockers:cycle.progress.blockers};
}

try {
  job.outcome = await drive();
  // Never let historical planning replace or revoke verified daily delivery.
  if (job.outcome.state==='DELIVERED' && args.execute && lease && !finalOnly()) {
    try {
      job.outcome.supplement=commandJson('supplement-next',['--workspace-root',root,'--date',date]);
    } catch { job.outcome.supplement={state:'RECHECK_SUPPLEMENT_PREFLIGHT',publication_authority:false}; }
  }
} catch (error) {
  job.outcome = error.code==='IMAGE_REPLACEMENT_REQUIRED' ? {state:'BLOCKED',code:error.code,stories:error.story_ids,phase:job.phase} : {state:'BLOCKED',code:/^[A-Z_0-9]+$/.test(error.message) ? error.message : 'STEP_FAILED', phase:job.phase};
} finally {
  job.finished_at = workspaceTimestamp();
  const state = job.outcome?.state;
  const closed = Boolean(args.finish || state === 'DELIVERED' || finalOnly());
  if (lease) await renew(context,lease,{idle:true,closed});
  job.outcome.handoff=handoff(job.outcome,job,closed);
  const key = finalOnly() ? 'final-' + state : state === 'DELIVERED' ? 'published'
    : ['EDITORIAL_WORK','BUSY'].includes(state) ? null : [state,job.outcome?.code,job.outcome?.phase].filter(Boolean).join('-');
  if (key && state !== 'BUSY') {
    events[key] ??= {created_at:job.finished_at,state};
    await persist(file('events'),events);
    if (!events[key].reported_at) job.pending_notification = key;
  }
  await save();
  print({date, ...job.outcome, phase:job.phase, pending_notification:job.pending_notification,
    owner:lease && !closed ? lease.owner : undefined, last_known_live:job.observed?.live?.latest_issue,
    delivered:state === 'DELIVERED', production_eligible:false});
  if (state !== 'DELIVERED' && (finalOnly() || !['EDITORIAL_WORK','BUSY'].includes(state))) process.exitCode = 1;
}
