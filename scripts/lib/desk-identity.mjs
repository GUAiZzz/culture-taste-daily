// Compare already observed identities only. Neither a similar headline nor a
// common institution is enough to disqualify a different work.
function words(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu,'')
    .replace(/[\s\p{P}]+/gu,' ').trim()
    .replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu,'$1');
}

function address(value, image=false) {
  if (typeof value !== 'string') return {};
  let u;
  try {u = new URL(value);} catch {return {};}
  if (!['http:','https:'].includes(u.protocol) || u.username || u.password) return {};
  const host = u.hostname.replace(/^www\./,'').replace(/\.$/,'');
  // Keep semantic query parameters, case-sensitive paths and encoded slashes.
  const path = u.pathname.replace(/\/+$/,'').replace(/%[0-9a-f]{2}/gi,part=>{
    const char = String.fromCharCode(parseInt(part.slice(1),16));
    return /^[a-z0-9._~-]$/i.test(char) ? char : part.toUpperCase();
  });
  for (const key of [...u.searchParams.keys()]) {
    if (/^(?:utm_.*|fbclid|gclid|mc_cid|mc_eid)$/i.test(key)) u.searchParams.delete(key);
    else if (image && /\.(?:avif|gif|jpe?g|png|webp)$/i.test(path)
      && /^(?:w|h|width|height|quality|q|dpr)$/i.test(key)
      && u.searchParams.getAll(key).every(v=>/^\d+(?:\.\d+)?$/.test(v))) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  return {host,key:host+(u.port?':'+u.port:'')+path+u.search};
}

function identity(item) {
  const origin = address(item.origin_url ?? item.url);
  return {id:words(item.id),event:words(item.event ?? item.canonical_event_id),
    title:words(item.title ?? item.label),origin:origin.key,host:origin.host,
    image:address(item.external_image_url,true).key};
}

function conflict(a,b) {
  if (a.id && a.id===b.id) return 'DUPLICATE_STORY_ID';
  if (a.event && a.event===b.event) return 'DUPLICATE_EVENT';
  if (a.title && a.title===b.title) return 'DUPLICATE_TITLE';
  if (a.origin && a.origin===b.origin) return 'DUPLICATE_ORIGIN';
  if (a.image && a.image===b.image) return 'DUPLICATE_IMAGE';
  return null;
}

export function identityConflict(candidate,articles,repair) {
  const incoming = identity(candidate);
  let target;
  if (repair!=null) {
    if (!repair || candidate.id!==repair) return 'REPAIR_ID_MISMATCH';
    target = articles.find(item=>item.id===repair);
    if (!target) return 'REPAIR_TARGET_MISSING';
    if (!incoming.event || incoming.event!==identity(target).event) return 'REPAIR_EVENT_MISMATCH';
  }
  for (const article of articles) {
    if (article===target) continue;
    const code = conflict(incoming,identity(article));
    if (code) return code;
  }
  return null;
}

// Stable partition: retain every distinct lead from an already-used host as
// a fallback. Category, role, expansion and all other assignment data survive.
export function skipPrevious(work) {
  if (!Array.isArray(work.selected)) return work;
  const current = (work.articles ?? []).map(identity);
  const hosts = new Set(current.map(item=>item.host).filter(Boolean));
  const fresh = [], familiar = [];
  for (const item of work.selected) {
    const lead = identity(item);
    if (current.some(other=>conflict(lead,other))) continue;
    (hosts.has(lead.host) ? familiar : fresh).push(item);
  }
  return {...work,selected:[...fresh,...familiar]};
}
