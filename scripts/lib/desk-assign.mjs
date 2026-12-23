import { isAllowedHealthUrl } from './health-url-safety.mjs';

// Rank existing discovery only. This module never opens a link, grants
// reading credit or determines whether a story is publishable.
function key(url) {
  if (typeof url !== 'string' || !isAllowedHealthUrl(url)) return '';
  const u = new URL(url);
  if (u.port) return '';
  u.hash = '';
  u.hostname = u.hostname.replace(/^www\./,'');
  for (const k of [...u.searchParams.keys()]) {
    if (/^(?:utm_.*|fbclid|gclid)$/i.test(k)) u.searchParams.delete(k);
  }
  u.searchParams.sort();
  return u.href.replace(/\/$/,'');
}

function slug(url) {
  const part = new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
  try { return decodeURIComponent(part).replace(/[-_]+/g,' '); }
  catch { return ''; }
}

const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const generic = new Set('the and for from with new official opening exhibition exhibitions museum gallery galleries design fashion music city objects press news release releases project projects collection series event events'.split(' '));
function terms(text) {
  const result = new Set();
  for (const word of normalize(text).split(' ')) {
    if (word.length<3 || generic.has(word) || /^\d+$/.test(word)) continue;
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word)) {
      for (let i=0;i<=word.length-3;i++) result.add(word.slice(i,i+3));
    } else result.add(word);
  }
  return result;
}

function related(a,b) {
  const smaller = Math.min(a.size,b.size);
  if (smaller < 2) return false;
  let common = 0;
  for (const t of a) if (b.has(t)) common++;
  return common >= 2 && common / smaller >= 0.7;
}

// A FOUND record may not have made the ranked pool. Route it only when
// the observed subject and link provide a category signal.
function categoryOf(record, url) {
  if (record.category) return record.category;
  const text = normalize([new URL(url).pathname,slug(url),record.subject_id,record.notes].join(' '));
  if (/\b(album|vinyl|concert|records?|radio|music|songs?|tour)\b|唱片|专辑|音乐|音楽|演出/.test(text)) return 'music';
  if (/\b(exhibitions?|museum|gallery|architecture|cinema|festival|city)\b|展览|展訊|展讯|建筑|美術|展覧/.test(text)) return 'city';
  if (/\b(books?|objects?|watches|camera|zines?|chairs?|furniture)\b|物件|出版|家具|器物/.test(text)) return 'objects';
  if (/\b(fashion|runway|sneakers?|wear|clothing|lookbooks?|apparel)\b|服装|时装|服饰|穿搭|街头/.test(text)) return 'fashion';
}

function rotate(items, turn) {
  if (!items.length) return [];
  const offset = turn % items.length;
  return [...items.slice(offset),...items.slice(0,offset)];
}

export function assignStory(work,state = {}) {
  if (work.task !== 'story') return work;
  const {pool=[],found=[],exploration=[],...context} = work;
  const turn = (state.turns ?? 0) + (state.restarts ?? 0);
  const categories = rotate(work.categories ?? [work.category],turn);
  const candidates = new Map();
  for (const item of pool) {
    const k = key(item.url);
    if (k && item.label?.trim() && !candidates.has(k)) candidates.set(k,{...item});
  }
  for (const record of found) {
    if (record.result && record.result !== 'FOUND') continue;
    for (const url of record.detail_urls ?? []) {
      const k = key(url);
      if (!k || k === key(record.route_url)) continue;
      const prior = candidates.get(k);
      candidates.set(k,{url,subject:record.subject_id,category:categoryOf(record,url),
        label:slug(url),...prior,reviewed:true});
    }
  }

  const excluded = new Set(), labels = new Set(), topics = [], subjects = new Set(), hosts = new Set();
  function exclude(url,...titles) {
    const k = key(url);
    if (k) {
      excluded.add(k);
      topics.push(terms(slug(k)));
      titles.push(candidates.get(k)?.label);
    }
    for (const title of titles.filter(Boolean)) {
      labels.add(normalize(title));
      topics.push(terms(title));
    }
  }
  for (const url of state.failedUrls ?? []) exclude(url);
  for (const row of [...(work.articles ?? []),...(work.previous ?? [])]) {
    exclude(row.origin_url ?? row.url,row.title,row.event,row.id,row.angle);
  }
  const ranked = [...candidates.values()].sort((a,b) =>
    Number(!!b.reviewed)-Number(!!a.reviewed) || (b.score ?? 0)-(a.score ?? 0));
  const selected = [];
  const queues = categories.map(category=>ranked.filter(c=>c.category===category));
  while (selected.length < 5 && queues.some(q=>q.length)) {
    for (const queue of queues) {
      while (queue.length) {
        const candidate = queue.shift();
        const {url,category} = candidate;
        const k = key(url), host = new URL(k).hostname;
        const subject = candidate.subject || host;
        const label = candidate.label.trim().slice(0,150);
        const identity = normalize(subject).replaceAll(' ','');
        if (excluded.has(k) || labels.has(normalize(label)) || hosts.has(host) || subjects.has(identity)
          || !new URL(k).pathname.replaceAll('/','') || !/\p{L}/u.test(label)
          || /^(?:news|events?|home|login|about|shop|cart|read more|more|press|privacy|contact)$/i.test(label)) continue;
        const tokens = [terms(label),terms(slug(k))];
        if (topics.some(t=>tokens.some(candidateTopic=>related(candidateTopic,t)))) continue;
        selected.push({url,label,category,subject});
        exclude(url,label);
        subjects.add(identity);
        hosts.add(host);
        break;
      }
      if (selected.length===5) break;
    }
  }

  // Preserve the desk's day-specific search lens and recency clause. If a
  // retry exhausts the same category, move that lens to another supplied lane.
  const expansion = selected.length >= 3 ? [] : categories.map((category,i)=>{
    const match = exploration.find(l=>l.category===category);
    const ordered = match ? [match,...exploration.filter(l=>l.lane!==match.lane)] : exploration;
    const target = rotate(ordered,match ? state.restarts ?? 0 : turn+i)[0];
    const lane = target?.lane ?? '';
    const lens = match?.lens || category;
    const query = target?.lens && target.query?.includes(target.lens)
      ? target.query.replace(target.lens,()=>lens) : (lane.replaceAll('_',' ')+' '+lens).trim();
    return {category,lane,lens,query,local_language:true};
  });
  return {...context,selected,expansion};
}
