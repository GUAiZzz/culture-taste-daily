import { isAllowedHealthUrl } from './health-url-safety.mjs';
import { verifyPreviewImages } from './preview-images.mjs';

const captions = ['alt', 'altEn', 'caption', 'captionEn'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const imageKey = url => new URL(url).href.split('#')[0];

function verifiedOn(stamp, date) {
  if (!text(stamp) || !stamp.startsWith(date+'T') || !stamp.endsWith('+08:00')) return false;
  const time = Date.parse(stamp);
  return time <= Date.now() && new Date(time+8*3600000).toISOString().slice(0,10) === date;
}

// Each private media_backups row carries its own first-party provenance, rights,
// per-image editorial approval and both caption pairs. Only existing citations
// with a dated read observation qualify. A working image cannot grant approval.
function eligible(item, story, review) {
  return item.editor_approved === true && item.origin_authority === 'first_party_official'
    && item.health_verified === true && item.fallback_verified === true
    && ['unknown','cleared'].includes(item.production_rights)
    && [...captions,'credit','visual_description'].every(field => text(item[field]))
    && [item.origin_url,item.external_image_url].every(url => text(url) && isAllowedHealthUrl(url))
    && verifiedOn(item.provenance_verified_at, review.target_date)
    && story.sources?.some(source => source.url === item.origin_url)
    && review.browser_checks?.some(check => check.url === item.origin_url
      && text(check.observation) && verifiedOn(check.verified_at, review.target_date));
}

function replacementRequired(ids) {
  const code = 'IMAGE_REPLACEMENT_REQUIRED';
  throw Object.assign(new Error(code+' '+ids.join(', ')), {code,story_ids:ids});
}

async function probe(batch, verify) {
  let rows;
  try { rows = await verify(batch); }
  catch (error) {
    if (!error.message?.startsWith('IMAGE_REPLACEMENT_REQUIRED ')) throw error;
    if (Array.isArray(error.results)) rows = error.results;
    else {
      // Older verifiers reported only failed IDs. Recheck missing dimensions
      // on the next pass instead of awarding an unobserved success.
      const ids = error.message.slice('IMAGE_REPLACEMENT_REQUIRED '.length)
        .split(', ').map(entry => entry.split(' ')[0]);
      if (ids.some(id => !batch.some(row => row.id === id))) throw error;
      return ids.map(id => ({id, failure:true}));
    }
  }
  if (!Array.isArray(rows) || rows.length !== batch.length
    || batch.some(item => rows.filter(row => row?.id === item.id).length !== 1)
    || rows.some(row => !row.failure && !(Array.isArray(row.size) && row.size.length === 2
      && row.size.every(value => Number.isSafeInteger(value) && value > 0))))
    throw new Error('IMAGE_PREFLIGHT_INCOMPLETE');
  return rows;
}

export async function preflightImages(review, verify = verifyPreviewImages) {
  const copy = structuredClone(review);
  const stories = copy.edition.stories;
  const ids = stories.map(story => story.id);
  if (!ids.length || new Set(ids).size !== ids.length || copy.media.length !== ids.length
    || ids.some(id => !text(id) || !/^[a-z0-9-]+$/.test(id) || copy.media.filter(m => m.story_id === id).length !== 1))
    throw new Error('ARTICLE_MAPPING');

  const reserves = Array.isArray(copy.media_backups) ? copy.media_backups : [];
  const used = new Set(copy.media.map(item => imageKey(item.external_image_url)));
  const checked = new Map(), replaced = new Set();
  while (checked.size < ids.length) {
    const batch = copy.media.filter(m => !checked.has(m.story_id))
      .map(m => ({id:m.story_id,external_image_url:m.external_image_url}));
    const results = await probe(batch,verify);
    const unresolved = [];
    for (const {id,size,failure} of results) {
      if (!failure) {
        checked.set(id,{id,size});
        continue;
      }
      const story = stories.find(s => s.id === id);
      const next = reserves.filter(item => item?.story_id === id).slice(0,2)
        .find(item => eligible(item,story,copy) && !used.has(imageKey(item.external_image_url)));
      if (!next) {
        unresolved.push(id);
        continue;
      }
      used.add(imageKey(next.external_image_url));
      const {editor_approved,alt,altEn,caption,captionEn,...media} = next;
      copy.media[copy.media.findIndex(m => m.story_id === id)] = media;
      Object.assign(story,{alt,altEn,caption,captionEn});
      replaced.add(id);
    }
    if (unresolved.length) replacementRequired(unresolved);
  }
  return {review:copy,images:ids.map(id => checked.get(id)),replaced:ids.filter(id => replaced.has(id))};
}
