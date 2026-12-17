import { readdir, mkdir } from 'node:fs/promises';
import { observe } from './lib/daily-recovery.mjs';
import { saveReleaseReceipt as persist } from './lib/preview-handoff.mjs';
import { createLiveTransport } from './lib/live-transport.mjs';
import { parseArgs } from 'node:util';
import { readJson } from './lib/files.mjs';
import { assertRepository, gh } from './lib/github-scope.mjs';
import { REPOSITORY, PREVIEW_BASE, shanghaiDate } from './lib/preview-policy.mjs';
import { liveIssueDisposition, reconcileLiveState } from './lib/preview-issue-metadata.mjs';
const { values } = parseArgs({ options: { online: { type: 'boolean' }, date: { type: 'string' } } });
const state = assertRepository();
const date = values.date ?? shanghaiDate();
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('DATE_IDENTITY');
const dirs = (await readdir('src/issues')).filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort();
const manifests = await Promise.all(dirs.map(name => readJson(`src/issues/${name}/issue-manifest.public.json`)));
state.latest_issue = manifests.filter(m => m.visibility === 'published_preview').at(-1)?.issue_id;
state.formal_stories = manifests.reduce((total, m) => total + m.stories.length, 0);
state.issue_packages = manifests.length;
state.target_date = date;
state.candidate_exists_locally = dirs.includes(date);
state.state = state.candidate_exists_locally ? 'PACKAGE_PRESENT_UNVERIFIED' : 'MISSING_DAY';
state.production_eligible = false;
if (values.online) {
  const remote = async () => {
    const prs = JSON.parse(gh(['pr', 'list', '--repo', REPOSITORY, '--head', `automation/culture-taste-${date}`, '--base', PREVIEW_BASE, '--state', 'all', '--json', 'number,state,headRefOid,mergeCommit,url']));
    state.prs = prs;
    if (prs.filter(pr => pr.state === 'OPEN').length > 1) state.state = 'DUPLICATE_PR';
    else if (prs.some(pr => pr.state === 'MERGED')) state.state = 'PREVIEW_MERGED_UNVERIFIED';
    else if (prs.some(pr => pr.state === 'OPEN')) state.state = 'PR_OPEN';
    state.base_commit = JSON.parse(gh(['api', `repos/${REPOSITORY}/git/ref/heads/${PREVIEW_BASE}`])).object.sha;
    state.recent_runs = JSON.parse(gh(['api', `repos/${REPOSITORY}/actions/workflows/preview.yml/runs?per_page=5`])).workflow_runs.map(run => ({ id: run.id, sha: run.head_sha, event: run.event, status: run.status, conclusion: run.conclusion,
      role: run.event === 'workflow_dispatch' ? 'preview_deployment' : 'pull_request_verification',
      pull_requests: (run.pull_requests ?? []).map(pr => ({ number: pr.number, base: pr.base?.ref, head: pr.head?.ref })) }));
    state.recent_deployments = JSON.parse(gh(['api', `repos/${REPOSITORY}/actions/workflows/preview.yml/runs?event=workflow_dispatch&branch=${PREVIEW_BASE}&per_page=3`])).workflow_runs
      .map(run => ({ id: run.id, sha: run.head_sha, status: run.status, conclusion: run.conclusion }));
    if (prs.filter(pr => ['OPEN','MERGED'].includes(pr.state)).length > 1) state.state = 'DUPLICATE_PR';
  };
  const transport = createLiveTransport();
  const [github, pages] = await Promise.all([observe(remote), observe(async () => {
    const stamp = JSON.parse((await transport.get('preview-release.json')).toString('utf8'));
    if (stamp.repository !== REPOSITORY || !/^[a-f0-9]{40}$/.test(stamp.source_commit)) throw new Error('STAMP_IDENTITY');
    return stamp;
  }, undefined, 1)]);
  await transport.close();
  state.github = github;
  if (github.status !== 'OK') {
    state.state = 'REMOTE_UNKNOWN';
    delete state.prs;
    delete state.base_commit;
  }
  const { value: live, ...diagnostic } = pages;
  state.pages = diagnostic;
  if (live) {
    const disposition = liveIssueDisposition(live, REPOSITORY, date);
    state.live = { source_commit: live.source_commit, latest_issue: live.latest_issue,
      latest_issue_status: live.latest_issue_status ?? 'legacy_unspecified',
      latest_formal_issue: live.latest_formal_issue ?? null, today_disposition: disposition };
    if (state.state !== 'DUPLICATE_PR') state.state = reconcileLiveState(state.state, disposition);
  } else state.live_status = 'UNKNOWN';
  state.publication_authority = false;
}
state.checked_at = new Date().toISOString();
await mkdir('.stage4/operations', { recursive: true });
await persist('.stage4/operations/current-state.json', state);
console.log(JSON.stringify(state, null, 2));
