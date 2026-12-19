import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { assertRepository, git, gh } from './lib/github-scope.mjs';
import { readJson } from './lib/files.mjs';
import { externalWorkspacePath, workspaceTimestamp } from './lib/editorial-workspace.mjs';
import { PREVIEW_BASE, REPOSITORY } from './lib/preview-policy.mjs';
import { saveReleaseReceipt } from './lib/preview-handoff.mjs';
import { editionDelivered } from './lib/daily-publish.mjs';
import { checkpoint } from './lib/daily-recovery.mjs';
import { optional } from './lib/daily-session.mjs';
import { supplementWindow, nextGap, branchDecision, adjacentEvents } from './lib/supplement-plan.mjs';

// The only persistent output is a private research brief. Never edit a branch,
// publish, change the release receipt, or award credit for old source records.
const str = {type:'string'};
const {values:args} = parseArgs({options:{date:str,'workspace-root':str}});
const date=args.date;
async function prepare() {
  const time=checkpoint(date,11,Date.now());
  if (time.wait_ms || time.reconcile_only) return {state:'OUTSIDE_WINDOW'};
  const repo=assertRepository();
  if (repo.root !== process.cwd() || repo.dirty) return {state:'PROTECT_WORKTREE'};
  const ops='.stage4/operations/';
  const receipt=await optional(ops+date+'.json'), live=await optional(ops+'live.json');
  if (!supplementWindow(date,receipt,live,Date.now())) return {state:'VERIFY_DAILY_FIRST'};
  const manifest=await readJson('src/issues/'+date+'/issue-manifest.public.json');
  if (!editionDelivered(live,date,receipt.merge_commit,manifest.stories,receipt)) return {state:'VERIFY_DAILY_FIRST'};

  const root=await externalWorkspacePath(repo.root,args['workspace-root']);
  const subdir=async parts=>{
    const expected=path.join(root,...parts);
    if (await externalWorkspacePath(repo.root,expected)!==expected) throw new Error('PRIVATE_PLAN_SCOPE');
    return externalWorkspacePath(repo.root,expected,{create:true});
  };
  const folder=await subdir([date,'operations']);
  const target=path.join(folder,'supplement-plan.json');
  const prior=await optional(target);
  if (prior) return {state:'RECHECK_EXISTING_PLAN',date:prior.target_date,publication_authority:false};

  git(['fetch','--no-tags','origin',PREVIEW_BASE]);
  const base=git(['rev-parse','origin/'+PREVIEW_BASE]);
  git(['merge-base','--is-ancestor',receipt.merge_commit,base]);
  if (git(['rev-parse',base+':src/issues']) !== git(['rev-parse','HEAD:src/issues']))
    return {state:'REFRESH_ISSUE_INVENTORY'};
  const auth=JSON.parse(git(['show',base+':automation/historical-supplements.json']));
  const dates=git(['ls-tree','--name-only',base+':src/issues']).split('\n');
  const gap=nextGap(dates,date,auth);
  if (!gap) return {state:'NO_AUTHORIZED_GAP'};
  const branch='automation/culture-taste-'+gap;
  const prs=JSON.parse(gh(['pr','list','--repo',REPOSITORY,'--head',branch,'--state','all',
    '--json','number,state,headRefName,baseRefName,headRefOid,isCrossRepository']));
  const refs=git(['ls-remote','--heads','origin','refs/heads/'+branch,'refs/heads/'+PREVIEW_BASE]);
  const heads=new Map(refs.split('\n').map(r=>r.split(/\s+/).reverse()));
  if (heads.get('refs/heads/'+PREVIEW_BASE)!==base) return {state:'BASE_CHANGED'};
  const local=git(['for-each-ref','--format=%(objectname)','refs/heads/'+branch]);
  const decision=branchDecision(branch,prs,heads.get('refs/heads/'+branch),local);
  if (!decision.ready) return {state:decision.action,date:gap};
  const pre=JSON.parse(execFileSync(process.execPath,['scripts/historical-preflight.mjs','--date',gap],
    {encoding:'utf8',timeout:60000,stdio:['ignore','pipe','pipe']}));
  if (pre.status!=='READY_FOR_HISTORICAL_RESEARCH' || pre.target_date!==gap || pre.research_date!==date
      || pre.blockers.length || checkpoint(date,11,Date.now()).reconcile_only) return {state:'PREFLIGHT_BLOCKED'};
  const adjacent=[...pre.previous_issue_dates.slice(0,2),...pre.following_issue_dates_for_deduplication];
  const exclusions=adjacent.flatMap(day=>{
    const radar=JSON.parse(git(['show',base+':src/issues/'+day+'/daily-radar.public.json']));
    const issue=JSON.parse(git(['show',base+':src/issues/'+day+'/issue-manifest.public.json']));
    return adjacentEvents(day,radar,issue);
  });
  const plans=await subdir(['supplements',gap,'plans']);
  if (checkpoint(date,11,Date.now()).reconcile_only) return {state:'OUTSIDE_WINDOW'};
  const brief={target_date:gap,prepared_at:workspaceTimestamp(),daily_sha:receipt.merge_commit,base,
    decision,preflight:pre,exclusions,publication_authority:false,reading_credit:0};
  await saveReleaseReceipt(path.join(plans,date+'.json'),brief);
  await saveReleaseReceipt(target,brief);
  return {state:'READY_FOR_RESEARCH',date:gap,action:decision.action,adjacent,events:exclusions.length,publication_authority:false};
}
try { console.log(JSON.stringify(await prepare())); }
catch { console.log(JSON.stringify({state:'RECHECK_SUPPLEMENT_PREFLIGHT',publication_authority:false})); process.exitCode=1; }
