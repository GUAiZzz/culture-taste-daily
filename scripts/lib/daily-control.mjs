import { setTimeout as sleep } from 'node:timers/promises';
import { checkpoint } from './daily-recovery.mjs';

export function allowNewWrite(date, now=Date.now()) {
  const phase=checkpoint(date,11,now);
  return !phase.wait_ms && !phase.reconcile_only;
}
export function checkWriteWindow(date, now=Date.now()) {
  if (!allowNewWrite(date,now)) throw new Error('PUBLICATION_WINDOW_CLOSED');
}

// The first resume can use the existing guarded release helper. All waits
// after that strictly observe one deployment SHA, without any write.
export async function followDeployment({initial, readRun, verify, pause=sleep,limit=60}) {
  if (initial.state!=='AWAITING_DEPLOYMENT') return initial;
  for (let i=0;i<limit;i++) {
    const run=await readRun(initial.sha);
    if (!run || run.head_sha!==initial.sha || run.event!=='workflow_dispatch') return initial;
    if (run.status==='completed') {
      if (run.conclusion!=='success') throw new Error('PREVIEW_DEPLOY_FAILED');
      return verify();
    }
    if (i+1<limit) await pause(20000);
  }
  return initial;
}

export function handoff(outcome,job,closed) {
  if (closed || outcome.state==='DELIVERED' || outcome.state==='BUSY') return undefined;
  const action=outcome.next?.action;
  const failed=outcome.code;
  if (outcome.state==='ACCESS_UNCONFIRMED')
    return {step:'RESTORE_NETWORK',instruction:'Use approved network access for this command too. Continue with the same owner. No fresh scan.'};
  if (failed==='IMAGE_REPLACEMENT_REQUIRED')
    return {step:'REPLACE_ARTWORK',stories:outcome.stories, instruction:'Correct the affected private story packet and resubmit the edition. Keep all other evidence.'};
  if (['CI_PENDING','AWAITING_DEPLOYMENT'].includes(outcome.state))
    return {step:'RECONCILE_EXISTING_RELEASE',instruction:'Continue with the same owner and --execute. Never issue a second PR or direct dispatch.'};
  if (outcome.state!=='EDITORIAL_WORK') return undefined;
  const edition=['COMPLETE_EDITION_REVIEW','ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS','VERIFY_OFFICIAL_MEDIA_OR_REPLACE_STORY'].includes(action);
  return {step:edition?'SUBMIT_REVIEW':'CONTINUE_EDITING',revision:outcome.revision??job.observed?.revision,
    instruction:edition?'Submit --packet <private edition JSON> --execute with current owner, or complete the original --review path.'
      :'Continue now in this same task. Submit --packet <private scan or article JSON> with current owner. Read the next action. Never end on a partial count.'};
}
