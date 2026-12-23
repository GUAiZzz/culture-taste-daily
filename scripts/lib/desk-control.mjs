import { identityConflict } from './desk-identity.mjs';
import { finishAvailable,reserveFinish } from './desk-finish.mjs';
import { articlePacket, requireEditionFields } from './daily-packets.mjs';
import { editorialSourceReport } from './editorial-policy.mjs';
import { validateScanBatch } from './scan-decisions.mjs';
import { mediaProgress } from './daily-recovery.mjs';
import { RESEARCH_CHECKS } from './preview-policy.mjs';
import { randomUUID } from 'node:crypto';
import Ajv from 'ajv/dist/2020.js';
import { readJson } from './files.mjs';

const {$defs}=await readJson(new URL('../../schemas/issue-manifest.public.schema.json',import.meta.url));
const artValid=new Ajv({strict:true}).compile({$defs,$ref:'#/$defs/artDirection'});

export const limits={turns:40, fresh:1400000, output:200000, idle:3};
export function shouldCollect(runs,hasDiscovery) {
  return !hasDiscovery && !runs.some(r=>r.collection_requested || r.outcome?.state==='DELIVERED');
}
export function lastPacket(text) {
  // daily-run pretty-prints a delay or offline notice before its final result.
  const pos=text.lastIndexOf('\n{');
  const result=JSON.parse(text.slice(pos+1));
  if (!result.state) throw new Error('MISSING_RUN_OUTCOME');
  return result;
}
export function charge(status,usage={}) {
  const cached=usage.cached_input_tokens??0;
  status.turns++;
  status.fresh+=Math.max(0,(usage.input_tokens??0)-cached);
  status.cached+=cached;
  status.output+=usage.output_tokens??0;
}
// A failed submission, a restart or additional scans cannot earn capacity.
// Reserve room for the second half only after the ledger qualifies five
// stories. Usage is accumulated from the first worker, even across upgrades.
export function allowance(status) {
  const count=Number.isSafeInteger(status.ready)?Math.min(status.ready,10):0;
  // Hold back one compact reporting turn for each subsequent missing
  // article plus the final review. This never increases the daily ceiling.
  if (count>=7) {
    const later=Math.max(0,9-count);
    return {...limits,fresh:2240000-(count<10?80000:0)-later*80000,
      output:340000-(count<10?20000:0)-later*14000};
  }
  const steps=count<5?0:count-3;
  return {...limits,fresh:limits.fresh+steps*120000,output:limits.output+steps*20000};
}
export function reportingPlan(s) {
  const end=allowance({ready:10});
  const left=Math.max(1,10-s.ready);
  const share=(field,review)=>Math.max(0,Math.floor((end[field]-s[field]-review)/left));
  return {remaining_stories:left,input_target:Math.min(80000,share('fresh',80000)),
    output_target:Math.min(14000,share('output',20000))};
}
// Distinguish an already rejected duplicate from actually exhausting three
// different assignments. Permit one alternate lane, without clearing idle
// or the daily charge. A fourth failure, identical exits or no ledger stop.
export function alternateLane(s) {
  if (s.idle!==limits.idle || !s.ready || !s.failedUrls?.length || s.retry || s.repair ||
      s.reason!=='RESELECT_FOR_EVIDENCE' || !Number.isSafeInteger(s.revision)) return false;
  const recent=(s.history??[]).filter(h=>h.revision===s.revision &&
    (h.phase==='CHECKPOINT' || h.phase==='RETRY_EDITOR')).slice(-limits.idle);
  return recent.length===limits.idle && recent.every(h=>h.reason==='RESELECT_FOR_EVIDENCE' || h.reason?.startsWith('DUPLICATE_'))
    && recent.some(h=>h.reason?.startsWith('DUPLICATE_')) && recent.at(-1).task==='story';
}
export function budget(status) {
  const cap=allowance(status);
  const reached=['fresh','output'].some(k=>status[k]>=cap[k]);
  return status.turns>=cap.turns || ((reached || status.finish) && !finishAvailable(status))?'EDITOR_BUDGET_LIMIT':
    status.idle>=limits.idle && !alternateLane(status)?'NO_EDITORIAL_PROGRESS':null;
}

// A rejection is not necessarily a retry: a cap, terminal blocker or a
// separate human-initiated relaunch can intervene. Count observed handoffs.
export function automaticRestarts(history) {
  return history.filter((h,i)=>h.phase==='EDITING' && history[i-1]?.phase==='RETRY_EDITOR'
    && history[i-1].revision===h.revision && history[i-1].task===h.task).length;
}

export function makeTask({batch,articles,progress,repair,substitute}) {
  if (batch.length) return {task:'scan',batch};
  if (progress.checked_scan_records!==99) throw new Error('INCOMPLETE_DISCOVERY');
  const id=repair ?? progress.stories.find(s=>!s.source_ready_for_package)?.story_id;
  if (id) {
    const previous=articles.find(a=>a.id===id);
    if (!previous) throw new Error('MISSING_STORY_PACKET');
    if (substitute) {
      if (id!==substitute) throw new Error('REPLACEMENT_TARGET_MISMATCH');
      return {task:'story',substitute:id,categories:[previous.category],level:previous.level};
    }
    return {task:'story',repair:id,category:previous.category,level:previous.level};
  }
  const counts=['city','music','objects','fashion'].map(category=>({category,n:articles.filter(a=>a.category===category).length}));
  const fewest=counts.sort((a,b)=>a.n-b.n)[0];
  if (!progress.issue_source_ready_for_package || fewest.n<2) {
    if (articles.length>=progress.required_articles && fewest.n>=2) throw new Error('RESEARCH_INCOMPLETE');
    const remaining=progress.required_articles-articles.length;
    const categories=counts.filter(c=>c.n===fewest.n).map(c=>c.category);
    return {task:'story',categories:remaining<=0?[fewest.category]:categories,level:articles.length?'major':'cover'};
  }
  return {task:'edition',checks:RESEARCH_CHECKS};
}

export function makePacket(job,work,{state,policy,commit}) {
  const target_date=state.target_date, expected_revision=state.revision;
  const edit={target_date,expected_revision,operation_id:randomUUID()};
  if (job.task==='scan') return {...edit,source_scan:validateScanBatch(job.batch,work.source_scan)};
  if (job.task==='story') {
    if (work.stories?.length!==1) throw new Error('ONE_STORY_REQUIRED');
    const row=work.stories[0];
    const {article,reads,part}=articlePacket(row,target_date);
    const id=article.story_id;
    const collision=identityConflict({id,event:article.canonical_event_id,title:article.title,
      origin_url:row.media.origin_url,external_image_url:row.media.external_image_url},[...(job.articles??[]),...(job.recentlyPublished??[])],job.repair);
    if (collision) throw new Error(collision);
    if (job.resume && id!==job.resume.id) throw new Error('STORY_ID_MISMATCH');
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || (job.repair ? id!==job.repair : state.articles.some(a=>a.story_id===id)))
      throw new Error('STORY_ID_MISMATCH');
    if (job.level!==row.story.level || !(job.categories??[job.category]).includes(row.story.category))
      throw new Error('STORY_ASSIGNMENT_MISMATCH');
    const report=editorialSourceReport({policy,allowUnlocked:true,manifest:{publication_date:target_date,stories:[part.story]},
      privateResearch:{article_sources:[{story_id:id,canonical_event_id:article.canonical_event_id,sources:reads}]}});
    if (report.blockers.length || new Set(reads.map(s=>new URL(s.url).hostname.replace(/^www\./,''))).size<2)
      throw new Error('INDEPENDENT_SOURCES_REQUIRED');
    const media=mediaProgress({media:[part.media],target_date,workspace_digest:'preview'},
      {workspace_digest:'preview',stories:[{story_id:id}]},target_date);
    if (media.unresolved.length) throw new Error('OFFICIAL_MEDIA_INCOMPLETE');
    if (job.substitute) {
      const prior=job.articles?.find(a=>a.id===job.substitute);
      if (job.repair || !prior || prior.category!==row.story.category || prior.level!==row.story.level ||
          !state.articles.some(a=>a.story_id===prior.id) || id===prior.id)
        throw new Error('REPLACEMENT_TARGET_MISMATCH');
      edit.retire_articles=[{story_id:prior.id,reason:'Original official image could not be verified after a targeted repair.'}];
    }
    return {...edit,stories:[row]};
  }
  if (job.task!=='edition' || !work.edition || work.harrytone_commit!==commit
    || !work.loaded_at?.startsWith(target_date) || !(Date.parse(work.loaded_at)<=Date.now())
    || !RESEARCH_CHECKS.every(k=>typeof work.checks?.[k]==='string' && work.checks[k].trim().length>6)) throw new Error('EDITION_REVIEW_INCOMPLETE');
  const {order,harrytone_commit,loaded_at,checks,edition}=work;
  requireEditionFields(edition);
  if (!Array.isArray(order) || order.length!==state.articles.length || new Set(order).size!==order.length
    || !order.every(id=>state.articles.some(a=>a.story_id===id))) throw new Error('EDITION_ORDER_REQUIRED');
  if (!artValid(edition.art_direction) || !edition.art_direction.closing_quotation) throw new Error('EDITION_ART_DIRECTION');
  if (!/^<svg\s/.test(edition.cover) || !/<\/svg>\s*$/.test(edition.cover)
    || /<(?:script|foreignObject|image|use)\b|\bon\w+\s*=|href\s*=|url\(/i.test(edition.cover))
    throw new Error('EDITION_STATIC_COVER_REQUIRED');
  return {target_date,expected_revision,order,harrytone_commit,loaded_at,checks,edition};
}

// A supervisor turn ends only on persisted progress, an explicit constraint,
// or a checked release. Model text and a successful child exit carry no vote.
export async function supervise(io,s) {
  let remoteRetries=0,waiting=0;
  const stop=async(reason)=>{await io.report(reason);return reason;};
  let outcome=await io.start();
  for (;;) {
    if (outcome.state==='DELIVERED') {
      if (!await io.verify(outcome)) return stop('UNVERIFIED_DELIVERY');
      s.pending=null;s.reason=null;s.next_action=null;
      s.release={sha:outcome.sha,artifact:outcome.artifact,routes:outcome.routes,pr:outcome.pr};
      return stop('DELIVERED');
    }
    if (!io.open()) return stop('PUBLICATION_WINDOW_CLOSED');
    if (outcome.state==='BUSY') return stop('BUSY');
    if (['ACCESS_UNCONFIRMED','UNKNOWN'].includes(outcome.state)) {
      if (++remoteRetries>2) return stop('ACCESS_UNCONFIRMED');
      await io.pause(remoteRetries===1?2000:8000);
      outcome=await io.continue();continue;
    }
    if (['AWAITING_DEPLOYMENT','CI_PENDING'].includes(outcome.state)) {
      if (++waiting>3) return stop(outcome.state);
      await io.pause(20000);outcome=await io.continue();continue;
    }
    if (outcome.state==='BLOCKED' && ['STEP_FAILED','RELEASE_UNCONFIRMED'].includes(outcome.code)
      && await io.authorized() && ++waiting<=3) {
      await io.pause(20000);outcome=await io.continue();continue;
    }
    if (outcome.code==='IMAGE_REPLACEMENT_REQUIRED' && outcome.stories?.length && !await io.packaged()) {
      s.repair=outcome.stories[0];s.reason=outcome.code;s.retry=null;s.substitute=null;
    } else if (outcome.state!=='EDITORIAL_WORK') return stop(outcome.code||outcome.state);
    if (outcome.next?.action==='REPAIR_PUBLIC_PACKAGE' || await io.packaged()) return stop('PROTECT_EXISTING_PACKAGE');
    if (outcome.next?.action) s.next_action=outcome.next.action;
    if (s.pending) {
      // Reissue the identical edit across the workspace/sidecar crash window.
      // For an edition, start() first reconciled any existing release.
      outcome=await io.submit(s.pending);
      if (['ACCESS_UNCONFIRMED','BUSY','UNKNOWN'].includes(outcome.state)) continue;
      if (outcome.state==='EDITORIAL_WORK' && !s.pending.edition) {
        if (outcome.revision!==s.pending.revision+1) return stop('REVISION_DRIFT');
        if (Number.isSafeInteger(outcome.ready)) s.ready=outcome.ready;
        if (Number.isSafeInteger(outcome.reads)) s.reads=outcome.reads;
        s.next_action=outcome.next?.action??null;
        s.idle=0;s.reason=null;s.repair=null;s.replace=null;s.retry=null;s.substitute=null;s.revision=outcome.revision;
      } else if (outcome.state==='EDITORIAL_WORK' || outcome.state==='BLOCKED') {
        s.reason=outcome.code??outcome.next?.action??'INCOMPLETE_REVIEW';s.idle++;
        if (s.reason==='DUPLICATE_CANONICAL_EVENT') s.retry=null;
        if (/^(CHECK_|EDITION_|ARTICLE_|STORY_|SOURCE_SCAN_|BILINGUAL_|WORKSPACE_DRAFT_|INVALID_STORY_|DUPLICATE_CANONICAL_EVENT)/.test(s.reason))
          outcome={state:'EDITORIAL_WORK'};
      }
      s.pending=null;
      await io.report('CHECKPOINT');
      continue;
    }
    const limit=budget(s);
    if (limit) return stop(limit);
    const job=await io.next();
    if (!io.open()) return stop('PUBLICATION_WINDOW_CLOSED');
    // report durably saves this reservation BEFORE any worker can start.
    if (s.finish) reserveFinish(s,job);
    s.next_action=job.task==='edition'?'COMPLETE_EDITION_REVIEW':job.work?.repair?'REPAIR_STORY':
      job.work?.substitute?'REPLACE_STORY':job.task==='story'?'COMPLETE_STORY':'COMPLETE_REQUIRED_SOURCE_SCAN';
    await io.report('EDITING',job.task);
    let result;
    try {result=await io.edit(job);}
    catch (e) { result={reason:codeOf(e)}; }
    charge(s,result.usage);
    if (!io.open()) return stop('PUBLICATION_WINDOW_CLOSED');
    if (!result.packet) {
      if (result.reason?.startsWith('DUPLICATE_')) s.retry=null;
      s.reason=result.reason||'WORKER_EARLY_EXIT';s.idle++;s.restarts++;
      await io.report('RETRY_EDITOR',job.task);
      if (['WORKER_ACCOUNT_LIMIT','WORKER_EXEC_FAILED','WORKER_STATE_WRITE_FAILED'].includes(s.reason)) return stop(s.reason);
      if (s.idle<limits.idle) await io.pause(s.idle===1?2000:8000);
      continue;
    }
    // Persist immutable bytes before making a potentially interruptible call.
    s.pending=await io.stage(result.packet);
    await io.report('PACKET_READY',job.task);
  }
}
export const codeOf=error=>/^[A-Z][A-Z0-9_]{2,100}$/.test(error.message)?error.message:'EDITOR_STEP_FAILED';
