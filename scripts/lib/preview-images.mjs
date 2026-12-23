import { setTimeout as wait } from 'node:timers/promises';
import { isAllowedHealthUrl, safePublicRequest } from './health-url-safety.mjs';

// A range GET can pass while the reader receives a block page. Check the
// browser's image request and decode every byte before creating a dated PR.
// Network access stays in the same DNS-bound, no-redirect transport as health.
// No publisher HTML, cookies, files, credentials, scripts or extra subrequests.
const reader = 'https://reader.test/';
const allowed = new Set(['user-agent','accept','accept-language','sec-ch-ua','sec-ch-ua-mobile','sec-ch-ua-platform']);
async function readRaster(url, request, headers, timeout, sleep) {
  for (let attempt=0; ; attempt++) {
    try {
      const response = await request(url, { signal:AbortSignal.timeout(timeout), headers });
      const policy = response.headers.get('cross-origin-resource-policy')?.trim().toLowerCase();
      if (response.status !== 200 || ['same-origin','same-site'].includes(policy)) {
        await response.body.cancel();
        throw new Error(response.status === 200 ? 'EMBED_DENIED' : 'HTTP_' + response.status);
      }
      return await response.body.raster();
    } catch (error) {
      // Node can attach a DOMException (numeric code 23) as the cause
      // of ABORT_ERR. Inspect both layers without retrying HTTP denials.
      const transient = [error.code,error.cause?.code].some(code=>
        /^(ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ABORT_ERR|ERR_STREAM_PREMATURE_CLOSE)$/.test(code))
        || /^HTTP_(502|503|504)$/.test(error.message);
      if (attempt || !transient) throw error;
      await sleep(2000);
    }
  }
}

export async function verifyPreviewImages(images, { request=safePublicRequest, sleep=wait, timeout=45000 } = {}) {
  const queue = new Map();
  for (const {id,external_image_url:url} of images) {
    if (!id || !isAllowedHealthUrl(url)) throw new Error('INVALID_PREVIEW_IMAGE');
    const parsed = new URL(url);
    parsed.hash = '';
    if (parsed.origin === new URL(reader).origin) throw new Error('INVALID_PREVIEW_IMAGE');
    if (!queue.has(parsed.href)) queue.set(parsed.href,[]);
    queue.get(parsed.href).push(id);
  }
  if (!queue.size) throw new Error('NO_PREVIEW_IMAGES');
  const {chromium}=await import('playwright');
  const browser = await chromium.launch({ channel:process.env.PLAYWRIGHT_CHANNEL ?? 'chrome' })
    .catch(()=>chromium.launch());
  try {
    const jobs = [...queue.entries()], results=[];
    await Promise.all(Array.from({length:Math.min(jobs.length,3)}, async () => {
      const page = await browser.newPage({ offline:true, serviceWorkers:'block' });
      let current, reason;
      await page.route('**/*',async route=>{
        const req = route.request();
        if (req.url() === reader && req.resourceType() === 'document')
          return route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'});
        if (req.resourceType() !== 'image' || req.method() !== 'GET' || req.url() !== current)
          return route.abort();
        try {
          const headers=Object.fromEntries(Object.entries(await req.allHeaders()).filter(([key])=>allowed.has(key)));
          const {type,data}=await readRaster(current,request,headers,timeout,sleep);
          await route.fulfill({status:200,contentType:type,body:data});
        } catch (error) {
          reason=/^(HTTP_\d{3}|EMBED_DENIED|RASTER_UNAVAILABLE|RASTER_TOO_LARGE)$/.test(error.message)
            ? error.message : 'IMAGE_TRANSPORT';
          await route.abort();
        }
      });
      await page.goto(reader);
      while (jobs.length) {
        const [url,ids]=jobs.shift();
        current=url;
        reason=undefined;
        const size=await page.evaluate(async src=>{
          const img=new Image();
          img.referrerPolicy='no-referrer';
          document.body.replaceChildren(img);
          img.src=src;
          try { await img.decode(); return [img.naturalWidth,img.naturalHeight]; }
          catch { return null; }
        },url);
        for (const id of ids) results.push({id,...(size?.[0] && size[1] ? {size} : {failure:reason ?? 'DECODE_FAILED'})});
      }
    }));
    const failures=results.filter(row=>row.failure);
    if (failures.length) {
      const error=new Error('IMAGE_REPLACEMENT_REQUIRED '+failures.map(row=>row.id+' '+row.failure).join(', '));
      error.results=results;
      throw error;
    }
    return results;
  } finally { await browser.close(); }
}
