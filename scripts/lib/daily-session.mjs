import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson } from './files.mjs';
import { withEditorialWorkspaceLock, workspaceTimestamp } from './editorial-workspace.mjs';
import { saveReleaseReceipt as persist } from './preview-handoff.mjs';

export async function optional(file) {
  try { return await readJson(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function running(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid,0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// A live command always owns the slot, including slow subprocesses. Between
// commands the agent holds a renewable, fenced 30-minute editorial lease.
export async function claim(context, token, now = Date.now()) {
  const file = path.join(context.workspace, '.daily-owner.json');
  return withEditorialWorkspaceLock(context, async () => {
    const prior = await optional(file);
    if (running(prior?.pid)) return null;
    if (token && (prior?.owner !== token || prior.closed)) throw new Error('DAILY_OWNER_EXPIRED');
    if (!token && prior && !prior.closed && prior.expires > now) return null;
    const lease = { owner: token ?? randomUUID(), pid: process.pid, expires: now + 1800000,
      started_at: token ? prior.started_at : workspaceTimestamp(new Date(now)), heartbeat_at: workspaceTimestamp(new Date(now)) };
    await persist(file, lease);
    return lease;
  });
}

export async function renew(context, lease, { idle = false, closed = false } = {}) {
  const file = path.join(context.workspace, '.daily-owner.json');
  await withEditorialWorkspaceLock(context, async () => {
    const prior = await readJson(file);
    if (prior.owner !== lease.owner || prior.pid !== process.pid) throw new Error('DAILY_OWNER_EXPIRED');
    await persist(file, { ...lease, pid: idle ? null : process.pid, expires: Date.now()+1800000,
      closed, heartbeat_at: workspaceTimestamp() });
  });
}

export function deliveryRoute(online, finalOnly) {
  if (online?.state === 'DUPLICATE_PR') return 'REVIEW_DUPLICATE';
  if (online?.github?.status !== 'OK' || online.pages?.status !== 'OK') return finalOnly ? 'UNKNOWN' : 'OFFLINE_EDIT';
  const merged = online.prs.find(pr => pr.state === 'MERGED');
  if (online.live?.today_disposition === 'formal') {
    return merged && merged.mergeCommit?.oid === online.live.source_commit ? 'VERIFY' : 'REVIEW_IDENTITY';
  }
  if (!['provisional','other'].includes(online.live?.today_disposition)) return 'UNKNOWN';
  if (merged) return 'RESUME';
  if (finalOnly) return 'MISSING';
  return online.prs.some(pr => pr.state === 'OPEN') ? 'CONTINUE_PR' : 'PREPARE';
}
