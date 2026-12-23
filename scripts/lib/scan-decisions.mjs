import { currentScans } from './daily-discovery.mjs';
import { articleHint } from './editorial-desk.mjs';
import { workspaceTimestamp } from './editorial-workspace.mjs';
import { isAllowedHealthUrl } from './health-url-safety.mjs';

// Reuse discovery only. Rank likely details above menus but keep room for
// unusual links. A suggestion is neither a read nor an instruction to fetch.
function suggestions(hit) {
  if (hit?.status !== 'OK') return [];
  const origin = new URL(hit.url).origin;
  const links = new Map();
  for (const [url, label] of hit.value?.links ?? []) {
    if (typeof url !== 'string' || !isAllowedHealthUrl(url) || new URL(url).origin !== origin
      || url === hit.url || typeof label !== 'string' || !label.trim()) continue;
    const score = articleHint(url, label, hit.checked_at.slice(0,10))?.score ?? -1;
    links.set(url, { score, label: label.trim().slice(0,100) });
  }
  return [...links].sort((a,b) => b[1].score - a[1].score).slice(0,6)
    .map(([url, item]) => [url, item.label]);
}

const normalize = s => s.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
const placeholder = /limited machine-captured index|captured leads:|no claim that no news exists/i;

// Keep a negative decision tied to a particular observed link. A one-line
// title, a transport code or the old bulk observation cannot rule out news.
function citesLink(notes, links) {
  return links.some(([url,label]) => {
    const slug = new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
    return [label,slug].some(text => {
      const key = normalize(text);
      if (key.length < 4) return key.length > 0 && notes.includes(key);
      for (let i = 0; i <= key.length-4; i++) {
        const part = key.slice(i,i+4);
        if (/[\p{L}\p{N}]/u.test(part) && notes.includes(part)) return true;
      }
      return false;
    });
  });
}

// Consume the focus-first inbox in small, resumable units. Corrections go
// through the usual packet writer so the old observations remain in history.
export function nextScanBatch(inbox, state, rows, now = new Date()) {
  const saved = new Map(currentScans(state.source_scan ?? [],rows)
    .filter(s => !state.target_date || s.checked_at.startsWith(state.target_date))
    .map(s => [s.subject_id,s]));
  const discovery = new Map(rows.map(r => [r.id,r.attempts]));
  const batch = [];
  for (const {id,subject,cohort} of inbox) {
    const prior = saved.get(id);
    const attempts = discovery.get(id);
    if (!attempts) {
      if (prior) continue;
      throw new Error('SCAN_DISCOVERY_INCOMPLETE');
    }
    const hit = attempts.find(a => a.status === 'OK') ?? attempts.at(-1);
    const links = suggestions(hit);
    if (prior) {
      if (prior.result !== 'NO_NEW_SIGNAL' || (!placeholder.test(prior.notes)
        && citesLink(normalize(prior.notes), links))) continue;
    }
    const checked_at = !hit || Date.parse(prior?.checked_at) > Date.parse(hit.checked_at)
      ? workspaceTimestamp(now) : hit.checked_at;
    if (state.target_date && !checked_at.startsWith(state.target_date))
      throw new Error('SCAN_DISCOVERY_DATE_MISMATCH');
    batch.push({subject_id:id,subject,cohort,route_url:hit?.url ?? null,checked_at,
      status:hit ? hit.code ?? hit.status : 'IDENTITY_UNRESOLVED',title:hit?.value?.title ?? '',links});
    if (batch.length === 15) break;
  }
  return batch;
}

// Only the judgement comes from the editor. The subject, URL and timestamps
// are bound to the captured observation and never copied from generated text.
export function validateScanBatch(batch, decisions) {
  if (!Array.isArray(decisions) || !batch.length || batch.length > 15 || decisions.length !== batch.length)
    throw new Error('SCAN_BATCH_SIZE');
  const byId = new Map(decisions.map(d => [d?.subject_id,d]));
  const seen = new Set();
  return batch.map(({subject_id,route_url,checked_at,status,links}) => {
    const decision = byId.get(subject_id);
    if (!decision) throw new Error('SCAN_BATCH_SUBJECT');
    byId.delete(subject_id);
    const {result,notes,detail_urls = []} = decision;
    if (typeof notes !== 'string' || notes.trim().length < 12 || placeholder.test(notes)
      || seen.has(normalize(notes))) throw new Error('SCAN_INDIVIDUAL_NOTES_REQUIRED');
    seen.add(normalize(notes));
    const allowed = status === 'IDENTITY_UNRESOLVED' ? ['IDENTITY_UNRESOLVED']
      : status === 'OK' ? ['ACCESS_LIMITED','FOUND','NO_NEW_SIGNAL'] : ['ACCESS_LIMITED'];
    if (!allowed.includes(result)) throw new Error('SCAN_DECISION_STATUS_MISMATCH');
    if (!Array.isArray(detail_urls) || (result === 'FOUND') !== (detail_urls.length > 0)
      || detail_urls.some(url => !links.some(([candidate]) => candidate === url)))
      throw new Error('SCAN_DETAIL_URL_MISMATCH');
    if (result === 'NO_NEW_SIGNAL' && !citesLink(normalize(notes), links))
      throw new Error('SCAN_LINK_OBSERVATION_REQUIRED');
    return {subject_id,route_url,checked_at,result,notes:notes.trim(),detail_urls:[...new Set(detail_urls)]};
  });
}
