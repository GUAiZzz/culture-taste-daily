import { isAllowedHealthUrl } from './health-url-safety.mjs';
import { verifyPreviewImages } from './preview-images.mjs';
import { probeHealthTarget } from './site-health.mjs';
import { identityConflict } from './desk-identity.mjs';

const safe=url=>typeof url==='string' && isAllowedHealthUrl(url) && !new URL(url).port;
const usable=size=>Array.isArray(size) && size.length===2 && size.every(Number.isSafeInteger)
  && Math.min(...size)>=480 && Math.max(...size)>=960;

export function diversifiedBatch(rows,failedHosts) {
  return rows.some(row=>safe(row?.origin_url) && (failedHosts.get(new URL(row.origin_url).hostname)??0)<2);
}

// Inspect the precise pairs requested by the editor. Contact sheet cells
// alone are not evidence of availability from a reader's browser.
export async function screenImages(rows,work,{verify=verifyPreviewImages,probe=probeHealthTarget,render}={}) {
  if (!Array.isArray(rows)||!rows.length||rows.length>6||rows.some(r=>!r?.id||
      !safe(r.origin_url)||!safe(r.external_image_url))) throw new Error('INVALID_SHORTLIST');
  const occupied=[...(work?.articles??[]).filter(a=>a.id!==work?.repair),...(work?.recentlyPublished??[])];
  const review=rows.map(({origin_url,external_image_url},i)=>({
    index:i+1,eligible:false,reason:identityConflict({origin_url,external_image_url},occupied)
  }));
  const images=review.filter(r=>!r.reason).map(({index})=>({
    id:'cell-'+index,external_image_url:rows[index-1].external_image_url
  }));
  if (!images.length) return {review,accepted:[]};
  const checks=new Map();
  for (const {external_image_url:url} of images) if (!checks.has(url))
    checks.set(url,probe({url,expect:'image'},{timeoutMs:9000,retries:1}).then(r=>r.status).catch(()=>'FAIL'));
  const results=await verify(images,{timeout:14000}).catch(e=>{
    if (!e.message.startsWith('IMAGE_REPLACEMENT_REQUIRED') || !Array.isArray(e.results)) throw e;
    return e.results;
  });
  const eligible=[];
  for (const row of review) {
    if (row.reason) continue;
    const image=results.find(r=>r.id==='cell-'+row.index);
    const candidate=rows[row.index-1];
    row.size=image?.size;
    row.reason=image?.failure ?? (!image?'NO_DECODE_RESULT':!usable(row.size)?'SEEK_LARGER':
      await checks.get(candidate.external_image_url)!=='PASS'?'IMAGE_HEALTH_FAILED':null);
    if (!row.reason) eligible.push(row);
  }
  if (!eligible.length) return {review,accepted:[]};
  // A failed cell remains unavailable even when another picture in the
  // batch passed. The sheet is numbered independently of input order.
  const {image,cells}=await render(eligible.map(r=>rows[r.index-1]));
  const accepted=[];
  for (const [i,row] of eligible.entries()) {
    row.cell=i+1;
    if (cells[i]?.index!==row.cell || cells[i].review!=='INSPECT_PIXELS' ||
        !usable(cells[i].size) || cells[i].same_pixels_as) {
      row.reason=cells[i]?.same_pixels_as?'DUPLICATE_PIXELS':'SHEET_UNAVAILABLE';
    } else {
      row.eligible=true;
      accepted.push(rows[row.index-1]);
    }
  }
  return {image,review,accepted};
}
