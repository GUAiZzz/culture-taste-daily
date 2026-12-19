import { isAllowedHealthUrl, safePublicRequest } from './health-url-safety.mjs';
import { workspaceTimestamp } from './editorial-workspace.mjs';
import { observe } from './daily-recovery.mjs';

export async function collectRoute(url, request = safePublicRequest) {
  let code;
  // A discovery read uses one attempt. Retry only the failed route, within
  // the shared three-attempt budget, on a later continuation.
  const result = await observe(async () => {
    try {
      const response = await request(url, { signal: AbortSignal.timeout(9000),
        headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'CultureTasteDaily/1.0' } });
      const type = response.headers.get('content-type');
      if (response.status !== 200 || !/^(text\/html|application\/xhtml\+xml)/i.test(type)) {
        await response.body.cancel();
        throw new Error('HTTP ' + response.status);
      }
      const html = (await response.body.sample()).replace(/<(script|style)\b[^>]*>[^]*?<\/\1>/gi,'');
      const title = html.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1]?.trim();
      if (!title || /attention required|verify you are human|captcha|challenge|域名拦截|access denied|just a moment/i.test(title))
        throw new Error('ACCESS_LIMITED');
      const links = new Map();
      for (const match of html.matchAll(/<a\b[^>]*?\bhref=["']([^"'<> ]{1,500})["'][^>]*>([^]{1,1000}?)<\/a>/gi)) {
        try {
          const link = new URL(match[1], url);
          link.hash = ''; link.search = '';
          if (link.origin !== new URL(url).origin || !isAllowedHealthUrl(link.href) || link.pathname === '/'
            || /\/(?:login|account|checkout|cart|auth|signin|register|logout)\b/i.test(link.pathname)) continue;
          const label = match[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0,150);
          if (label) links.set(link.href, label);
          if (links.size === 350) break;
        } catch { /* ignore malformed anchors */ }
      }
      // Menus often occupy the first 60 anchors. Prefer detail paths before
      // applying the output cap, without fetching any linked page.
      const weight = ([href,name]) => Number(/\/(?:news|events?|articles?|exhibitions?|stories|projects?|features?|releases?)\//i.test(href))*4
        + Number(/20\d\d|[×✕]/.test(name))*2 + Number(name.length>22);
      return { title, links: [...links].sort((a,b)=>weight(b)-weight(a)).slice(0,100) };
    } catch (error) {
      const message = String(error.message);
      code = /^(ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENETUNREACH|ABORT_ERR)$/.test(error.cause?.code ?? error.code)
        || /^HTTP (502|503|504)$/.test(message) ? 'SOURCE_TRANSPORT'
        : /^HTTP \d{3}$/.test(message) ? message.replace(' ', '_') : 'SOURCE_UNAVAILABLE';
      throw error;
    }
  }, undefined, 1);
  return { url, checked_at: workspaceTimestamp(), ...result, ...(code && { code }), discovery_only: true };
}

// Old clients masked DNS failures. Require independent evidence from the same
// failed job. An isolated UNKNOWN or a real HTTP denial is never retried.
export function legacyOutage(rows, jobs) {
  const hits = rows.flatMap(r => r.attempts);
  return rows.length >= 4 && hits.length >= 4 && hits.every(h => h.status === 'UNKNOWN'
    && h.code === 'ONLINE_FAILURE_UNCLASSIFIED' && h.discovery_only === true)
    && jobs.some(j => j.discovery?.records === rows.length && j.discovery.readable === 0
      && [j.observed?.github,j.observed?.pages,j.probes?.origin,j.probes?.pin].every(p => p?.status === 'UNKNOWN')
      && hits.every(h => Date.parse(h.checked_at) >= Date.parse(j.started_at)
        && Date.parse(h.checked_at) <= Date.parse(j.finished_at)));
}

export function resumable(rows, jobs) {
  if (!legacyOutage(rows,jobs)) return rows;
  return rows.map(row => ({ ...row, attempts: row.attempts.map(hit => ({
    ...hit, previous_code: hit.code, code: 'SOURCE_TRANSPORT'
  })) }));
}

export function recoveryPlan(subjects, previous, now = Date.now()) {
  const rows = new Map(previous.map(r => [r.id, r]));
  return subjects.flatMap(subject => {
    const row = rows.get(subject.id);
    if (!row) return !subject.scan_status || subject.scan_status === 'PENDING' ? [subject] : [];
    if (row.attempts.some(h => h.status === 'OK') || ![undefined,'PENDING','ACCESS_LIMITED'].includes(subject.scan_status)) return [];
    const routes = subject.routes.filter(route => {
      const hit = row.attempts.find(h => h.url === route.url);
      const count = hit?.attempts ?? 1;
      return hit?.code === 'SOURCE_TRANSPORT' && count < 3
        && now - Date.parse(hit.checked_at) >= (count === 1 ? 2000 : 8000);
    });
    return routes.length ? [{ ...subject, routes }] : [];
  });
}

// A transport recovery invalidates an earlier outage note, never a later
// editorial judgement. A network success cannot supply a reading credit.
export function currentScans(scans, rows) {
  const byId = new Map(rows.map(r => [r.id,r.attempts]));
  return scans.filter(s => s.result !== 'ACCESS_LIMITED' || !byId.get(s.subject_id)?.some(h =>
    h.status === 'OK' && Date.parse(h.checked_at) > Date.parse(s.checked_at)));
}

export async function discover(subjects, previous, persist, read = collectRoute, current = () => true) {
  const rows = new Map(previous.map(item => [item.id,item]));
  const pending = recoveryPlan(subjects,previous);
  let writes = Promise.resolve();
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (pending.length && current()) {
      const { id, routes } = pending.shift();
      const attempts = new Map((rows.get(id)?.attempts ?? []).map(hit => [hit.url,hit]));
      for (const route of routes) {
        if (!current()) return;
        const hit = await read(route.url);
        const prior = attempts.get(route.url);
        attempts.set(route.url, prior ? { ...hit, attempts: (prior.attempts ?? 1) + 1,
          previous_code: prior.previous_code ?? prior.code } : hit);
        if (hit.status === 'OK') break;
      }
      rows.set(id, { id, attempts: [...attempts.values()] });
      const snapshot = [...rows.values()];
      writes = writes.then(() => persist(snapshot));
      await writes;
    }
  }));
  return [...rows.values()];
}
