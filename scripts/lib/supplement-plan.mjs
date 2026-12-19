import { checkpoint } from './daily-recovery.mjs';
import { HISTORICAL_DATES, isAuthorizedHistoricalDate } from './historical-supplements.mjs';
import { PREVIEW_BASE } from './preview-policy.mjs';

export function supplementWindow(date,receipt,live,now) {
  const window=checkpoint(date,11,now);
  const verified=Date.parse(live?.verified_at);
  return !window.wait_ms && !window.reconcile_only && receipt?.date===date
    && receipt.execution_authorized===true && receipt.state==='PREVIEW_DEPLOYED'
    && receipt.production_eligible===false && live?.production_eligible===false
    && /^[0-9a-f]{40}$/.test(receipt.merge_commit) && receipt.merge_commit===live.source_commit
    && /^[0-9a-f]{64}$/.test(live.artifact_digest) && receipt.live_artifact_digest===live.artifact_digest
    && verified>=Date.parse(window.scheduled_at) && verified<=now;
}

export function nextGap(published,date,authorization) {
  if (!isAuthorizedHistoricalDate(authorization,HISTORICAL_DATES[0])) throw new Error('HISTORICAL_AUTHORITY');
  return HISTORICAL_DATES.find(day=>day<date && !published.includes(day));
}

export function branchDecision(branch,prs,remote,local) {
  const stop={ready:false,action:'RECONCILE_EXISTING_WORK'};
  if (prs.length>1 || (local && local!==remote) || (remote && !/^[a-f0-9]{40}$/.test(remote))) return stop;
  if (!prs.length) return remote ? stop : {ready:true,action:'PREPARE_PRIVATE_DRAFT'};
  const pr=prs[0];
  if (pr.state!=='OPEN' || pr.isCrossRepository!==false || pr.headRefName!==branch || pr.baseRefName!==PREVIEW_BASE
      || !remote || pr.headRefOid!==remote) return stop;
  return {ready:true,action:'CONTINUE_EXISTING_PR',pr:pr.number,head:remote};
}

export function adjacentEvents(date,radar,issue) {
  if (issue.issue_id!==date || radar.date!==date || !radar.items?.length) throw new Error('ADJACENT_IDENTITY');
  return radar.items.map(item=>{
    const story=issue.stories.find(s=>s.id===item.included_story_id);
    const url=story?.media?.origin_url ?? item.official_url;
    if (!url || (item.included_story_id && !story)) throw new Error('ADJACENT_REFERENCE');
    return {date,id:item.id,story:story?.id,title:story?.title ?? item.title,official_url:url};
  });
}
