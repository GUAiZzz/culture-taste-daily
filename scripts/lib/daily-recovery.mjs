import { setTimeout as wait } from 'node:timers/promises';
import { diagnoseOnlineFailure } from './online-diagnostics.mjs';

export async function observe(read, sleep = wait, limit = 3) {
  const start = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      const value = await read();
      return { status: 'OK', attempts: attempt, elapsed_ms: Date.now() - start, value };
    } catch (error) {
      const diagnostic = diagnoseOnlineFailure(error);
      const transient = diagnostic.code === 'GITHUB_TRANSPORT_UNAVAILABLE'
        || /^(ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN)$/.test(error.cause?.code)
        || /HTTP (502|503|504)\b/.test(String(error.stderr ?? error.message));
      if (!transient || attempt === limit) return { status: 'UNKNOWN', attempts: attempt,
        elapsed_ms: Date.now() - start, code: diagnostic.code };
      await sleep([2000, 8000][attempt - 1]);
    }
  }
}

export function mediaProgress(review, progress, date, now = Date.now()) {
  const current = review?.target_date === date && review.workspace_digest === progress.workspace_digest;
  const unresolved = [];
  for (const { story_id } of progress.stories) {
    const items = current && Array.isArray(review.media) ? review.media.filter(m => m.story_id === story_id) : [];
    const m = items[0];
    if (items.length !== 1 || m.origin_authority !== 'first_party_official'
      || ![m.origin_url, m.external_image_url].every(url => /^https:\/\/[^/]+\//.test(url))
      || !m.provenance_verified_at?.startsWith(date) || !/\+08:00$/.test(m.provenance_verified_at)
      || !(Date.parse(m.provenance_verified_at) <= now)
      || !m.visual_description?.trim() || !m.credit?.trim() || m.health_verified !== true
      || m.fallback_verified !== true || !['unknown','cleared'].includes(m.production_rights)) unresolved.push(story_id);
  }
  return { verified: progress.stories.length - unresolved.length, unresolved };
}

export function nextEditorialAction(progress, queue, media) {
  if (queue.checked_subjects < queue.total_subjects) return { action: 'COMPLETE_REQUIRED_SOURCE_SCAN',
    subject: queue.next_subject, remaining: queue.total_subjects - queue.checked_subjects };
  if (!progress.issue_source_ready_for_package) return progress.next_action;
  if (media.unresolved.length) return { action: 'VERIFY_OFFICIAL_MEDIA_OR_REPLACE_STORY', stories: media.unresolved };
  return { action: 'ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS' };
}

export function checkpoint(date, hour, now) {
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || ![11,13,15,17,18].includes(hour)) throw new Error('SCHEDULE_IDENTITY');
  const planned = Date.parse(date + 'T' + hour + ':00:00+08:00');
  if (!Number.isFinite(planned)) throw new Error('SCHEDULE_DATE');
  const current = new Date(now + 8 * 3600000).toISOString().slice(0,10);
  return { scheduled_at: new Date(planned).toISOString(), late_ms: Math.max(0,now-planned),
    wait_ms: Math.max(0,planned-now), reconcile_only: date !== current || hour === 18 || now >= Date.parse(date + 'T18:00:00+08:00') };
}

export function eligibleDelivery(live, date, sha, count) {
  return live?.state === 'PREVIEW_DEPLOYED' && live.source_commit === sha && live.date === date
    && live.latest_issue === date && live.latest_issue_status === 'formal' && live.latest_formal_issue === date
    && count >= 10 && live.routes?.length === count + 3 && new Set(live.routes).size === live.routes.length;
}
