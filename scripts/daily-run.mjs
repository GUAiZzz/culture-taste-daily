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
import { collectRoute, discover } from './lib/daily-discovery.mjs';
import { claim, renew, optional, deliveryRoute } from './lib/daily-session.mjs';
import { observe, checkpoint } from './lib/daily-recovery.mjs';
import { prepareBranch, publish, verifyDelivery } from './lib/daily-publish.mjs';
import { assemble } from './lib/daily-package.mjs';

const str = {type:'string'}, flag = {type:'boolean'};
const {values: args} = parseArgs({options:{'workspace-root':str, date:str, hour:str, owner:str, review:str,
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
  started_at:workspaceTimestamp(), id:randomUUID(), production_eligible:false };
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
await mark('STARTED');
const events = await optional(file('events')) ?? {};
const priorRuns = await Promise.all((await readdir(folder)).filter(name=>/^[0-9a-f-]{36}\.json$/.test(name))
  .map(name=>readJson(path.join(folder,name))));
job.missed_checkpoints = [11,13,15,17,18].filter(h=>h<hour && !priorRuns.some(run=>run.hour===h));
job.delayed_start = Date.parse(job.started_at) - Date.parse(schedule.scheduled_at) > 600000;
job.stalled = priorRuns.some(run=>!run.finished_at && Date.now()-Date.parse(run.last_progress_at)>1800000);
if (job.delayed_start || job.missed_checkpoints.length || job.stalled) print({date,hour,delayed:job.delayed_start,
  missed:job.missed_checkpoints,stalled:job.stalled});
if (args['ack-event']) {
  const event = events[args['ack-event']];
  if (!event?.created_at) throw new Error('UNKNOWN_NOTIFICATION');
  event.reported_at ??= workspaceTimestamp();
  await persist(file('events'),events);
  print({state:'NOTIFICATION_RECORDED',date});
  process.exit(0);
}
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
  if (args.review) {
    if (!lease || finalOnly()) throw new Error('REVIEW_WINDOW_CLOSED');
    const data = await readJson(await externalWorkspacePath(repoRoot,args.review));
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
  if (route === 'RESUME' || route === 'VERIFY') return verifyDelivery(date,online,Boolean(lease && args.execute && route === 'RESUME'));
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
  const library = await readJson('automation/source-library.json');
  const probe = await collectRoute(library.subjects.find(s => s.routes.length).routes[0].url);
  job.probes = { pin, origin, public_source:probe.status };
  await mark('CHECKED_ACCESS');
  if (args.collect && lease && !finalOnly()) {
    const saved = await readEditorialWorkspace(context);
    const radar = await readJson('automation/brand-radar.json');
    const queue = sourcePlan({ library,radar,date,scan:saved.state.source_scan });
    const subjects = queue.subjects.sort((a,b) => Number(b.cohort === cycle.focus_cohort) - Number(a.cohort === cycle.focus_cohort));
    const previous = await optional(file('discovery')) ?? [];
    let writes = Promise.resolve();
    const rows = await discover(subjects,previous,snapshot => {
      writes = writes.then(() => persist(file('discovery'),snapshot));
      return writes;
    },collectRoute,() => !finalOnly());
    job.discovery = { records:rows.length, readable:rows.filter(r => r.attempts.some(s => s.status === 'OK')).length };
    await mark('DISCOVERED');
  }
  const ready = route !== 'OFFLINE_EDIT' && origin.status === 'OK' && origin.value === online.base_commit && pin.status === 'OK';
  if (args.execute && ready && !finalOnly()) {
    if (cycle.next_action.action === 'ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS'
      && !(await optional(path.join(workspace,'daily-review.json')))?.edition)
      return {state:'EDITORIAL_WORK',next:{action:'COMPLETE_EDITION_REVIEW'},required_checks:RESEARCH_CHECKS};
    await prepareBranch(date,online);
    cycle = runCycle();
    if (cycle.next_action.action === 'ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS' && !assertRepository().dirty) {
      await mark('ASSEMBLING');
      await assemble(context,cycle);
      cycle = runCycle();
    }
    if (!['PREPARE','CONTINUE_PR'].includes(deliveryRoute(cycle.online,finalOnly())) || cycle.online.base_commit !== origin.value)
      throw new Error('REMOTE_CHANGED_RECONCILE');
    if (cycle.next_action.action === 'RUN_VERIFY_HEALTH_AND_EXACT_HEAD_CI_THEN_PREVIEW_RELEASE')
      return publish({date,workspace,online:cycle.online,progress:cycle.progress,mark});
  }
  return {state:ready ? 'EDITORIAL_WORK' : 'ACCESS_UNCONFIRMED', next:cycle.next_action,
    required_checks:RESEARCH_CHECKS, discovery:job.discovery, probes:job.probes, observed:job.observed, media:cycle.media,
    digest:cycle.progress.workspace_digest, blockers:cycle.progress.blockers};
}

try {
  job.outcome = await drive();
} catch (error) {
  job.outcome = {state:'BLOCKED',code:/^[A-Z_0-9]+$/.test(error.message) ? error.message : 'STEP_FAILED', phase:job.phase};
} finally {
  job.finished_at = workspaceTimestamp();
  const state = job.outcome?.state;
  const closed = Boolean(args.finish || state === 'DELIVERED' || finalOnly());
  if (lease) await renew(context,lease,{idle:true,closed});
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
