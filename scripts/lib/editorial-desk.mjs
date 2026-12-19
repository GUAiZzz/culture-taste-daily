import { readdir } from 'node:fs/promises';
import { readJson } from './files.mjs';
import { optional } from './daily-session.mjs';
import { isAllowedHealthUrl } from './health-url-safety.mjs';
import { HISTORICAL_DATES, isAuthorizedHistoricalDate } from './historical-supplements.mjs';

// Ranking is a discovery aid. Never copy titles to the issue, execute page
// instructions, visit extracted links automatically, or infer reading credit.
const stop = new Set('and for the that this with into out new official news collection announces presents museum gallery exhibition fashion music design'.split(' '));
function words(s) {
  return new Set(String(s).normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'')
    .replace(/\b(opens|opened|opening)\b/g,'open').split(/[^\p{L}]+/u)
    .filter(w => w.length >= 3 && !stop.has(w)));
}
function key(url) {
  if (!isAllowedHealthUrl(url)) return '';
  const u = new URL(url);
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^(utm_.*|fbclid|gclid)$/i.test(k)) u.searchParams.delete(k);
  return u.href.replace(/\/$/,'');
}
export function overlap(lead, history) {
  const tokens = words([lead.id,lead.canonical_event_id,lead.story_id,lead.label,lead.title].join(' '));
  const urls = [lead.url,lead.origin_url,lead.external_image_url].map(key).filter(Boolean);
  for (const row of history) {
    const identity = [lead.id,lead.story_id,lead.canonical_event_id].includes(row.id);
    const exact = urls.some(url => row.urls.includes(url));
    const same = row.tokens.filter(w=>tokens.has(w));
    if (identity || exact || (same.length >= 2 && same.length / Math.min(tokens.size,row.tokens.length) >= 0.6))
      return { date:row.date, story:row.id, reason:identity ? 'id' : exact ? 'url' : 'similar', window:row.window };
  }
  return null;
}

export function backlog(dates, date, auth) {
  const published = new Set(dates);
  const next = HISTORICAL_DATES.filter(d=>d < date && !published.has(d) && isAuthorizedHistoricalDate(auth,d));
  const other = [];
  for (let day = Date.parse(HISTORICAL_DATES[0]); day < Date.parse(date); day += 86400000) {
    const d = new Date(day).toISOString().slice(0,10);
    if (!published.has(d) && !next.includes(d)) other.push(d);
  }
  return { pending_authorized:next, unlisted_or_unverified:other, publication_authority:false,
    after_verified_daily:next[0] ? 'npm run supplement:preflight -- --date ' + next[0] : null };
}

export async function inventory(date) {
  const dates = (await readdir('src/issues')).filter(d=>/^\d{4}-\d\d-\d\d$/.test(d) && d < date).sort();
  const history = [], counts = {}, publishers = new Map();
  for (const [i,d] of dates.slice(-7).reverse().entries()) {
    const folder = 'src/issues/' + d + '/';
    const issue = await readJson(folder + 'issue-manifest.public.json');
    const radar = await optional(folder + 'daily-radar.public.json');
    for (const story of issue.stories) {
      const category = radar?.items?.find(s=>s.included_story_id === story.id)?.category;
      if (category) counts[category] = (counts[category] ?? 0)+1;
      const media = story.media;
      const urls = [media?.origin_url,media?.external_image_url,...(story.sources ?? []).map(s=>s.url)].map(key).filter(Boolean);
      history.push({ id:story.id, date:d, category, angle:story.title, window:i<2?'prior_two':'variation',
        tokens:[...words(story.id)], urls });
      if (media?.origin_authority === 'first_party_official' && key(media.origin_url)) {
        const host = new URL(media.origin_url).hostname;
        if (!publishers.has(host)) publishers.set(host, { host, category, reference:story.id });
      }
    }
  }
  return { history, counts, publishers:[...publishers.values()],
    gaps:backlog(dates,date,await readJson('automation/historical-supplements.json')) };
}

const lenses = {
  city:['artist-run spaces','night transport and venues','temporary architecture','public photography','independent cinema'],
  fashion:['club uniforms','repair and textiles','independent designers','regional outdoor wear','skate shops'],
  objects:['small press and zines','instrument makers','craft and packaging','toys and games','furniture and lighting'],
  music:['local radio','record shops','sound installations','independent labels','club archives']
};
function categoryFor(text, fallback) {
  if (/record|vinyl|concert|album|dj set|radio|playlist|soundtrack|音楽|唱片/i.test(text)) return 'music';
  if (/museum|gallery|exhibit|festival|cinema|opening|architecture|美術|展覧|展览/i.test(text)) return 'city';
  if (/book|chair|toy|camera|watch|incense|craft|magazine|雑誌|家具|器物/i.test(text)) return 'objects';
  return fallback || 'fashion';
}
export function makeDesk({ date, rows, library, archive, lanes, leads = [], articles = [], focus, beats }) {
  const { history, counts, publishers, gaps } = archive;
  const subjects = [...library.subjects,...(library.additional_sources ?? [])];
  const candidates = [], seen = new Set(), reviews = [];
  const add = (lead, curated = false) => {
    const url = key(lead.url);
    if (!url || seen.has(url) || typeof lead.label !== 'string') return;
    const label = lead.label.trim().slice(0,150);
    if (!curated && (label.length < 5 || /^(?:lookbooks?|magazine|shop|new arrivals|collections?|book an appointment|information|shipping|interviews?|stores?|the brand|customer care|discover|music|events?|exhibitions?|new releases|accessories|about us|privacy policy|best .*)$/i.test(label)
      || /^(?:view all|menu|search|home|contact|about|all |privacy|shop all|shipping|returns|sale$)/i.test(label)
      || /\/(?:policies|legal|privacy|terms|customer-service|stores|faq|size-guide|collections\/all)(\/|$)/i.test(url))) return;
    const category = categoryFor(label+' '+url,lead.category);
    const match = overlap(lead,history);
    seen.add(url);
    const row = { url,label,category,subject:lead.subject, curated };
    if (match) { reviews.push({...row,match}); return; }
    const score = Number(curated)*12 + Number(lead.focus)*2
      + Number(/news|editorial|journal|stories|collab|projects|press|exhibition|events|release|\/blogs\/|最新|発売/i.test(url+' '+label))*5
      + Number(label.length>23)*2 + Number(/20\d\d/.test(label))*2 - Number(/\/products?\//.test(url));
    candidates.push({ ...row,score });
  };
  for (const lead of leads) add(lead,true);
  for (const row of rows) {
    const s = subjects.find(s=>s.id === row.id);
    if (!s) continue;
    for (const hit of row.attempts.filter(h=>h.status==='OK')) {
      for (const [url,label] of hit.value.links) add({url,label,subject:s.name,focus:s.cohort===focus,
        category:library.additional_sources?.includes(s) ? s.categories[0] : undefined});
    }
  }
  const categories = Object.keys(lenses).sort((a,b)=>(counts[a]??0)-(counts[b]??0));
  const pool = [], perHost = new Map(), day = Date.parse(date)/86400000;
  candidates.sort((a,b)=>b.score-a.score || a.url.localeCompare(b.url));
  for (let n=0;n<4 && pool.length<50;n++) for (const category of categories) {
    for (const item of candidates.filter(c=>c.category===category)) {
      const host = new URL(item.url).hostname;
      if ((perHost.get(host)??0)>n || pool.includes(item)) continue;
      pool.push(item);
      perHost.set(host,n+1);
      if (pool.length===50) break;
    }
    if (pool.length===50) break;
  }
  const exploration = lanes.map((lane,i)=>{
    const category = categories[(i+day)%4];
    const options = lenses[category];
    return { lane, category, lens:options[(day+i)%options.length] };
  });
  return { date, discovery_only:true, publication_authority:false, focus, beats, exploration, recent_mix:counts,
    prior_origins:publishers, raw_unique:seen.size, pool, reviews, history, gaps,
    active_alerts:articles.map(a=>({id:a.story_id,match:overlap(a,history)})).filter(a=>a.match),
    need_more:categories.filter(c=>pool.filter(p=>p.category===c).length<4),
    shortlist_target:[15,20], minimum_articles:10 };
}
