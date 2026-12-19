import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { git, gh, assertRepository } from './github-scope.mjs';
import { readJson, sha256, sha256File } from './files.mjs';
import { followDeployment, checkWriteWindow } from './daily-control.mjs';
import { verifyPreviewImages } from './preview-images.mjs';
import { exportEditorialResearch, workspaceTimestamp } from './editorial-workspace.mjs';
import { saveReleaseReceipt as persist } from './preview-handoff.mjs';
import { observe, eligibleDelivery } from './daily-recovery.mjs';
import { optional } from './daily-session.mjs';
import { REPOSITORY, RESEARCH_CHECKS, PREVIEW_BASE, policyDigest, validResumeReceipt } from './preview-policy.mjs';

export const branchFor = date => 'automation/culture-taste-' + date;
const repo = ['--repo', REPOSITORY];
const operations = '.stage4/operations/';
// A long CI wait and hundreds of successful tests need no model turns. Keep
// their exit semantics and a bounded diagnostic for failures. The gate inputs,
// full health report and technical evidence are stored by their own producers.
export function failureSummary(stdout,stderr) {
  const lines = (String(stdout ?? '') + '\n' + String(stderr ?? '')).split('\n').filter(Boolean);
  const focus = lines.filter(line => /Error:|^not ok |^✖|FAIL|BLOCKED|^[ ]+"[A-Z_]+"[,]?$/.test(line));
  return [...new Set([...focus.slice(-8),...lines.slice(-8)])].map(line=>line.slice(0,240)).join('\n').slice(-2400);
}
function step(name, executable, args, timeout) {
  try {
    execFileSync(executable,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout,maxBuffer:16*1024*1024});
    console.error('Completed',name);
  } catch (error) {
    if (name !== 'site-health' || error.status !== 2)
      console.error(name,'failed',error.status ?? error.code,failureSummary(error.stdout,error.stderr));
    throw error;
  }
}
export const script = (name, ...args) => step(name, process.execPath, ['scripts/' + name + '.mjs',...args],2000000);
const npm = (...args) => step('npm '+args.join(' '),'npm',args,1800000);
function requireToday(date) { checkWriteWindow(date); }
async function get(args) {
  const check = await observe(() => JSON.parse(gh(args)));
  if (check.status !== 'OK') throw new Error(check.code);
  return check.value;
}

export async function prepareBranch(date, online) {
  const branch = branchFor(date);
  const current = assertRepository();
  if (current.dirty) {
    if (current.branch !== branch) throw new Error('PROTECT_DIRTY_WORKTREE');
    return;
  }
  const fetched = await observe(() => git(['fetch','origin',PREVIEW_BASE]));
  if (fetched.status !== 'OK' || git(['rev-parse','origin/' + PREVIEW_BASE]) !== online.base_commit) throw new Error('BASE_SYNC_FAILED');
  if (current.branch !== branch) {
    const exists = git(['branch','--list',branch]);
    if (exists) git(['switch',branch]);
    else {
      const remote = git(['ls-remote','--heads','origin','refs/heads/' + branch]).split(/\s/)[0];
      const pr = online.prs.find(row => row.state === 'OPEN');
      if (pr && pr.headRefOid !== remote) throw new Error('DATED_REMOTE_DRIFT');
      if (remote) git(['fetch','origin',branch]);
      git(['switch','--no-track','-c',branch,remote || online.base_commit]);
    }
  }
  const fork = git(['merge-base',online.base_commit,'HEAD']);
  if (fork !== online.base_commit) {
    if (fork === git(['rev-parse','HEAD'])) git(['merge','--ff-only',online.base_commit]);
    else throw new Error('BASE_CHANGED_REVALIDATE');
  }
}

export function validateReview(review, manifest, digest, tone) {
  if (review.workspace_digest !== digest || review.target_date !== manifest.publication_date
    || review.harrytone_commit !== tone || manifest.harrytone?.commit !== tone
    || !RESEARCH_CHECKS.every(key => typeof review.checks?.[key] === 'string' && review.checks[key].trim()))
    throw new Error('EDITORIAL_REVIEW_REQUIRED');
  for (const story of manifest.stories) {
    const item = review.media.find(row => row.story_id === story.id);
    if (!item || item.origin_url !== story.media.origin_url || item.external_image_url !== story.media.external_image_url
      || item.credit !== story.media.credit || !story.sources.some(source => source.url === item.origin_url))
      throw new Error('MEDIA_BINDING_FAILED');
  }
}

export function attestHealth(report, review) {
  if (report.scope !== 'daily' || report.issue_dates.length !== 1 || report.issue_dates[0] !== review.target_date
    || report.failures.length || !report.checks.length) throw new Error('HEALTH_BLOCKED');
  const source_pages = [], media = [];
  for (const { url, expect, status } of report.checks) {
    if (expect === 'page') {
      const browser_verified_at = review.browser_checks?.find(row => row.url === url && row.observation?.trim())?.verified_at;
      if (status !== 'PASS' && (status !== 'REVIEW_REQUIRED' || !browser_verified_at?.startsWith(review.target_date)
          || !/\+08:00$/.test(browser_verified_at) || !(Date.parse(browser_verified_at) <= Date.now()))) throw new Error('SOURCE_REVIEW_REQUIRED');
      source_pages.push({ url, status, ...(browser_verified_at && { browser_verified_at }) });
    } else {
      const item = review.media.find(row => row.external_image_url === url);
      if (status !== 'PASS' || !item?.fallback_verified || !item.health_verified || !item.visual_description
        || !item.provenance_verified_at?.startsWith(review.target_date) || !item.origin_url) throw new Error('MEDIA_REVIEW_REQUIRED');
      media.push({ url, status, provenance_verified_at: item.provenance_verified_at, production_rights: item.production_rights,
        linked_origin: true, fallback_verified: item.fallback_verified });
    }
  }
  return { source_pages, media };
}

// A later maintenance merge can advance Preview without deploying a new issue.
// A matching completed receipt authorizes only a fresh read of the deployed bytes.
export function verifiedReadOnly(receipt, merged, date, liveSha, policy) {
  const sha = merged.mergeCommit.oid;
  return liveSha === sha && (!receipt || (
    receipt.state === 'PREVIEW_DEPLOYED' && receipt.live_source_commit === sha
    && /^[a-f0-9]{64}$/.test(receipt.live_artifact_digest ?? '')
    && validResumeReceipt(receipt,merged,policy,date)
  ));
}

export function editionDelivered(live, date, sha, stories, receipt) {
  if (!Array.isArray(stories) || !eligibleDelivery(live,date,sha,stories.length)) return false;
  if (receipt && (receipt.state !== 'PREVIEW_DEPLOYED' || receipt.live_source_commit !== sha
    || receipt.live_artifact_digest !== live.artifact_digest)) return false;
  const expected = new Set(['index.html','archive/index.html','issues/'+date+'/index.html',
    ...stories.map(s => 'issues/'+date+'/stories/'+s.id+'/index.html')]);
  return expected.size === live.routes.length && live.routes.every(route => expected.has(route));
}

export async function verifyDelivery(date, online, execute) {
  const initial=await verifyOnce(date,online,execute);
  if (!execute) return initial;
  return followDeployment({initial,verify:()=>verifyOnce(date,online,false),readRun:async sha=>{
    const result=await get(['api','repos/'+REPOSITORY+'/actions/workflows/preview.yml/runs?event=workflow_dispatch&head_sha='+sha+'&per_page=5']);
    return result.workflow_runs[0];
  }});
}

async function verifyOnce(date, online, execute) {
  const receipt = operations + date + '.json';
  const merged = online.prs.find(pr => pr.state === 'MERGED');
  const sha = merged.mergeCommit.oid;
  const existing = await optional(receipt);
  // Verify a past execution against the policy that authorized its exact head.
  // Any new dispatch still goes through preview-resume and today's policy.
  const originalPolicy = JSON.parse(git(['show',merged.headRefOid + ':automation/daily-policy.json']));
  if (!execute && verifiedReadOnly(existing,merged,date,online.live?.source_commit,originalPolicy)) {
    script('preview-live','--sha',sha,'--date',date);
  } else script('preview-resume','--date',date,...(execute ? ['--execute'] : []));
  const live = await optional(operations + 'live.json');
  const {stories} = JSON.parse(git(['show',merged.headRefOid + ':src/issues/' + date + '/issue-manifest.public.json']));
  const dated = await optional(receipt);
  if ((!existing || dated) && editionDelivered(live,date,sha,stories,dated)
    && Date.parse(live.verified_at) >= Date.parse(online.checked_at)) {
    return { state: 'DELIVERED', date, sha, artifact: live.artifact_digest, routes: live.routes.length };
  }
  return { state: 'AWAITING_DEPLOYMENT', date, sha };
}

export async function publish({ date, workspace, online, progress, mark, imageProof }) {
  const branch = branchFor(date), base = online.base_commit;
  const dir = 'src/issues/' + date, cover = 'src/site/assets/covers/' + date + '.svg';
  const reviewFile = path.join(workspace, 'daily-review.json');
  const review = await readJson(reviewFile);
  const manifest = await readJson(dir + '/issue-manifest.public.json');
  const tone = (await readJson('dependencies/harrytone.json')).commit;
  validateReview(review, manifest, progress.workspace_digest, tone);
  if (assertRepository().branch !== branch || git(['merge-base',base,'HEAD']) !== base) throw new Error('STALE_BRANCH');
  if (git(['ls-tree',base,'--',dir])) throw new Error('EXISTING_ISSUE');
  const permitted = file => file === cover || file.startsWith(dir + '/') &&
    /^(?:(?:content\.md|issue\.css|(?:issue-manifest\.public|daily-radar\.public|reading-locale\.public|art-direction)\.json)|assets\/[a-z0-9-]+-fallback\.svg)$/.test(file.slice(dir.length+1));
  const changes = () => [...git(['diff','--name-only',base]).split('\n'),
    ...git(['ls-files','--others','--exclude-standard']).split('\n')].filter(Boolean);
  if (!changes().length || changes().some(file => !permitted(file)) || git(['diff','--cached','--name-only'])) throw new Error('PROTECT_WORKTREE');
  const candidate = async () => sha256(JSON.stringify(await Promise.all(changes().sort().map(async file => [file,await sha256File(file)]))));
  const before = await candidate();
  const target = path.join(workspace, 'release-' + before.slice(0,16));
  await mkdir(target, {recursive:true, mode:0o700});
  const research = await exportEditorialResearch({ repoRoot: process.cwd(), workspace, output: path.join(target,'research.json') });
  if (research.revision !== progress.revision) throw new Error('WORKSPACE_EXPORT_STALE');
  await mark('VERIFYING');
  script('editorial-check','--date',date,'--private-evidence',research.path);
  npm('ci'); npm('audit','--audit-level=high');
  await mark('CHECKING_IMAGES');
  let images;
  try {
    // Only reuse the preflight from this invocation for identical URLs.
    const bound = imageProof && imageProof.images.length===manifest.stories.length &&
      manifest.stories.every(({id,media})=>imageProof.media.some(m=>m.story_id===id && m.external_image_url===media.external_image_url)
        && imageProof.images.some(r=>r.id===id && r.size?.every(n=>n>0)));
    images = bound ? imageProof.images : await verifyPreviewImages(manifest.stories.map(({id,media})=>({id,external_image_url:media.external_image_url})));
  } catch (error) {
    if (!error.message.startsWith('IMAGE_REPLACEMENT_REQUIRED ')) throw error;
    console.error(error.message.slice(0,1200));
    throw new Error('IMAGE_REPLACEMENT_REQUIRED');
  }
  await persist(path.join(target,'image-decodes.json'),{checked_at:workspaceTimestamp(), images});
  await mark('VERIFYING');
  npm('run','verify');
  await mark('CHECKING_LINKS');
  const reportPath = path.join(target, 'health.json');
  try { script('site-health','--scope','daily','--date',date,'--report',reportPath); }
  catch (error) { if (error.status !== 2) throw error; }
  const checked = await readJson(reportPath);
  console.error('Health',checked.status,'targets',checked.target_count,'browser reviews',checked.review_required_count);
  const health = attestHealth(checked,review);
  const report = await readJson('dist/build-report.json');
  const issue = report.issues.find(item => item.issue_id === date);
  if (!issue || before !== await candidate() || assertRepository().branch !== branch || git(['diff','--cached','--name-only'])) throw new Error('CANDIDATE_CHANGED');
  requireToday(date);
  if (assertRepository().dirty) {
    git(['add','--',dir,cover]);
    git(['diff','--cached','--check']);
    git(['commit','--only','-m','Publish Culture & Taste Preview ' + date,'--',dir,cover]);
  }
  const head = git(['rev-parse','HEAD']);
  script('operation-preflight','--daily','--online','--date',date);
  script('check-public-diff','--base',base);
  const policy = await readJson('automation/daily-policy.json');
  const evidence = { schema_version: 1, kind: 'preview_run_attestation', target_date: date,
    source_commit: head, base_commit: base, candidate_digest: issue.candidate_digest, artifact_digest: report.artifact_digest,
    policy_digest: policyDigest(policy), checked_at: workspaceTimestamp(), health,
    research: { complete: true, checks: RESEARCH_CHECKS.filter(key => review.checks[key]), harrytone_commit: tone,
      within_production_window: false, private_evidence_sha256: research.sha256 } };
  const file = path.join(target,'attestation-' + sha256(JSON.stringify(evidence)) + '.json');
  await persist(file,evidence);
  const prs = async () => (await get(['pr','list',...repo,'--head',branch,'--base',PREVIEW_BASE,'--state','all',
    '--json','number,state,headRefOid,isCrossRepository'])).filter(row => row.state !== 'CLOSED');
  const guard = async () => {
    const current = await prs();
    if (current.length > 1 || current.some(row => row.state !== 'OPEN' || row.isCrossRepository)) throw new Error('PR_CONFLICT');
    return current[0];
  };
  await guard();
  await mark('PUSHING');
  const remote = () => git(['ls-remote','--heads','origin','refs/heads/' + branch]).split(/\s/)[0];
  requireToday(date);
  if (remote() !== head) {
    try { git(['push','origin',head + ':refs/heads/' + branch]); }
    catch { if (remote() !== head) throw new Error('PUSH_NOT_CONFIRMED'); }
  }
  if (!await guard()) {
    requireToday(date);
    await mark('CREATING_PR');
    try {
      gh(['pr','create',...repo,'--base',PREVIEW_BASE,'--head',branch,'--title','Culture & Taste · ' + date,
        '--body','Complete dated non-production Preview. Official media remain externally linked. Production stays disabled.']);
    } catch { if (!await guard()) throw new Error('PR_NOT_CONFIRMED'); }
  }
  const pr = await guard();
  if (pr?.headRefOid !== head) throw new Error('PR_HEAD_DRIFT');
  await mark('WAITING_FOR_CI');
  for (let attempt = 0; attempt < 84; attempt++) {
    requireToday(date);
    const result = await get(['api','repos/' + REPOSITORY + '/actions/workflows/preview.yml/runs?event=pull_request&head_sha=' + head + '&per_page=10']);
    const run = result.workflow_runs.filter(r => r.head_sha === head && r.event === 'pull_request').sort((a,b) => b.id-a.id)[0];
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error('CI_FAILED');
      requireToday(date);
      await mark('RELEASING');
      const args = ['--evidence',file,'--private-evidence',research.path];
      script('preview-release',...args);
      requireToday(date);
      script('preview-release',...args,'--execute');
      const receipt = await readJson(operations + date + '.json');
      const live = await readJson(operations + 'live.json');
      if (!editionDelivered(live,date,receipt.merge_commit,manifest.stories,receipt))
        throw new Error('RELEASE_UNCONFIRMED');
      return { state:'DELIVERED', date, sha:receipt.merge_commit, artifact:live.artifact_digest, routes:live.routes.length, pr:pr.number };
    }
    await wait(15000);
  }
  return {state:'CI_PENDING',pr:pr.number,head};
}
