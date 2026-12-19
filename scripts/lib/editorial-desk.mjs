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
// Reject menus even when they came from a news page. Some publisher feeds use
// "Read more" with a descriptive permalink. Keep the slug in that case.
export function articleHint(url, title, date) {
  const path = new URL(url).pathname.replace(/\/$/,'');
  if (!path || /(?:\$\{|[<>]|&(?:lt|gt|nbsp);|terms and conditions|shipping|privacy|service notice|operating hours|customer service|membership|feedback|reports results|financial results|maintenance|newsletter|skip to|利用規約|メンテナンス|組織再編|営業時間変更)/i.test(title)
    || /\/(?:account|policies|terms|jobs|legal|faqs?|help|careers|customers?|support|recruit|press-kit|shop|stores?|catalogue|genres|stockists|login|register|collections|search|checkout|cart|privacy|subscribe|shipping|profile|returns|accessibility|contact|about)(?:\/|$)/i.test(path)) return null;
  if (/^(?:careers?|vouchers?|bags & backpacks|partners & collaboration.*|winter boots|seasonal catalogue|all accessories|recruit|enter|impact|profile|stores?|event|new arrivals|all accessories|partners & (collaborations?|partnerships?)|more info|read the story|extra \d+% off.*|.*(?:policy|guidelines|customer care|shipping guide|gift card|shipping returns))$/i.test(title)
    || /(?:privacy|policy|cookie|guidelines|vouchers?|gift-cards?|discount|clearance|terms-of-use|investors?|sustainability|store-locator|recruitment)/i.test(path)) return null;
  const slug = path.split('/').at(-1);
  const detail = /\/(?:news|journal|features?|events?|stories|story|projects?|topics|press|exhibitions?|specialitem|whats-on|releases?|campaigns?|editorials?|detail|lookbooks?)\/[^/]+/i.test(path);
  const collaboration = /[×✕]|\s+[xX]\s+|collaborat|コラボ|联名/i.test(title);
  const descriptive = slug.length>18 && slug.split('-').length>=4;
  const when = (title+' '+path).match(/\b(20\d\d)[./-](\d\d)[./-](\d\d)\b/);
  const stamp = when?.slice(1).join('-');
  const age = (Date.parse(date)-Date.parse(stamp))/86400000;
  if (age > 7 || age < -30) return null;
  if (!detail && !collaboration && !stamp && !(descriptive && (title.length>17 || /^read more$/i.test(title)))) return null;
  const generic = /^(?:\(?read\)?|read more|more|view|watch|learn more|click here|lookbooks?|all|next|previous|magazine|home|see more|編集部|詳細|もっと見る)$/i.test(title);
  if (generic && !descriptive) return null;
  const label = generic ? slug.replaceAll('-',' ') : title.replace(/&#(?:x27|039);/gi,"'").replace(/&amp;/g,'&');
  if (label.length<5 || !/\p{L}/u.test(label)) return null;
  return { label, ...(stamp && {stamp}), score: Number(age>=0 && age<=3)*12
    + Number(detail)*4 + Number(collaboration)*3 + Number(descriptive)*2 + Number(label.length>22) };
}

export function makeDesk({ date, rows, library, archive, lanes, leads = [], articles = [], focus, beats }) {
  const { history, counts, publishers, gaps } = archive;
  const subjects = [...library.subjects,...(library.additional_sources ?? [])];
  const candidates = [], seen = new Set(), reviews = [];
  const add = (lead, curated = false) => {
    const url = key(lead.url);
    if (!url || seen.has(url) || typeof lead.label !== 'string') return;
    const title = lead.label.trim().slice(0,150);
    const hint = curated ? { label:title, score:25 } : articleHint(url,title,date);
    if (!hint?.label) return;
    const {label,score} = hint;
    const category = Object.hasOwn(lenses,lead.category) ? lead.category : categoryFor(label+' '+url);
    const match = overlap(lead,history);
    seen.add(url);
    const row = { url,label,category,subject:lead.subject, curated, ...(hint.stamp && {date_hint:hint.stamp}) };
    if (match) { reviews.push({...row,match}); return; }
    candidates.push({ ...row, score:score+Number(Boolean(lead.focus))*2 });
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
  const pool = [], perHost = new Map(), titles = new Set(), day = Date.parse(date)/86400000;
  candidates.sort((a,b)=>b.score-a.score || a.url.localeCompare(b.url));
  // Reserve the first positions for screened proposals, without burying
  // the weakest category under a single prolific host.
  for (const item of candidates.filter(c=>c.curated)) {
    if (pool.length>=20) break;
    const identity=item.label.normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
    if (titles.has(identity)) continue;
    const host=new URL(item.url).hostname;
    if ((perHost.get(host)??0)>=4) continue;
    titles.add(identity);
    perHost.set(host,(perHost.get(host)??0)+1);
    pool.push(item);
  }
  for (let n=0;n<4 && pool.length<50;n++) for (const category of categories) {
    for (const item of candidates.filter(c=>c.category===category)) {
      const host = new URL(item.url).hostname;
      const identity = item.label.normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
      if ((perHost.get(host)??0)>n || titles.has(identity)) continue;
      titles.add(identity);
      pool.push(item);
      perHost.set(host,n+1);
      if (pool.length===50) break;
    }
    if (pool.length===50) break;
  }
  const exploration = lanes.map((lane,i)=>{
    const category = categories[i===4 ? 0 : (i+day)%4];
    const options = lenses[category];
    const lens = options[(day+i)%options.length];
    const regions = ['Lagos','Mexico City','São Paulo','Jakarta','Mumbai','Melbourne','Cape Town','Auckland'];
    const area = lane==='rotating_global_lane' ? regions[day%regions.length] : lane.replaceAll('_',' ');
    const since = new Date((day-3)*86400000).toISOString().slice(0,10);
    return { lane, category, lens, query:area+' '+lens+' after:'+since };
  });
  return { date, discovery_only:true, publication_authority:false, focus, beats, exploration, recent_mix:counts,
    prior_origins:publishers, raw_unique:seen.size, pool, reviews, history, gaps,
    active_alerts:articles.map(a=>({id:a.story_id,match:overlap(a,history)})).filter(a=>a.match),
    need_more:categories.filter(c=>pool.filter(p=>p.category===c).length<4),
    shortlist_target:[15,20], minimum_articles:10 };
}
