import { chromium } from 'playwright';
import { workspaceTimestamp } from './editorial-workspace.mjs';
import { isAllowedHealthUrl, safePublicRequest } from './health-url-safety.mjs';

const failure = code => Object.assign(new Error(code), { code });
const challenge = /attention required|just a moment|access denied|\bcaptcha\b|verify (?:that )?you are human|checking your browser|enable javascript and cookies|(?:log in|sign in|subscribe) to (?:read|continue)|人机验证|访问受限|安全验证|请先登录|域名拦截/i;
const compact = text => text.replace(/\s+/gu,' ').trim();

// Render one public document for the editor to inspect. A browser observation
// never supplies editorial judgement, a source count or approval on its own.
export async function browserRead(url, {request=safePublicRequest}={}) {
  if (typeof url !== 'string' || !isAllowedHealthUrl(url) || new URL(url).port)
    throw failure('UNSAFE_TARGET_BLOCKED');
  const parsed = new URL(url);
  parsed.hash = '';
  const target = parsed.href;
  const browser = await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL ?? 'chrome'})
    .catch(() => chromium.launch()).catch(() => { throw failure('BROWSER_UNAVAILABLE'); });
  try {
    const page = await browser.newPage({offline:true, serviceWorkers:'block', javaScriptEnabled:false,
      acceptDownloads:false});
    let requested = false, reason;
    await page.context().route('**/*', async route => {
      const req = route.request();
      if (requested || req.method() !== 'GET' || req.resourceType() !== 'document'
        || req.url() !== target || req.frame() !== page.mainFrame()) return route.abort();
      requested = true;
      try {
        // No cookies, referrer, credentials, browser storage or publisher headers.
        const response = await request(target, {method:'GET', signal:AbortSignal.timeout(15000),
          headers:{'user-agent': req.headers()['user-agent'], accept:'text/html,application/xhtml+xml'}});
        const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if ((response.url && response.url !== target) || response.headers.get('refresh')
            || (response.status >= 300 && response.status < 400)) reason = 'BROWSER_REDIRECT';
        else if (response.status !== 200) reason = 'HTTP_' + response.status;
        else if (!['text/html','application/xhtml+xml'].includes(type)) reason = 'BROWSER_NOT_HTML';
        if (reason) {
          await response.body.cancel();
          return route.abort();
        }
        const html = await response.body.sample();
        await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:html,headers:{
          'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; sandbox",
          'x-dns-prefetch-control':'off', 'cache-control':'no-store'
        }});
      } catch (error) {
        reason ??= error.code === 'HEALTH_DNS_UNAVAILABLE_OR_NONPUBLIC' ? error.code : 'BROWSER_TRANSPORT';
        await route.abort().catch(()=>{});
      }
    });
    const response = await page.goto(target,{waitUntil:'domcontentloaded',timeout:20000})
      .catch(() => { throw failure(reason ?? 'BROWSER_NAVIGATION_FAILED'); });
    if (!requested || !response?.ok() || response.url() !== target || page.url() !== target
      || await page.locator('meta[http-equiv="refresh" i]').count()) throw failure('BROWSER_REDIRECT');
    const title = compact(await page.title()).slice(0,300);
    const body = compact(await page.locator('body').innerText({timeout:3000}));
    if (!title || !body || challenge.test(title + ' ' + body.slice(0,1000)) ||
        await page.locator('input[type="password" i]:visible').count()) throw failure('BROWSER_ACCESS_LIMITED');
    // Keep navigation and promotional copy from displacing the actual article.
    const main = page.locator('main:visible, [role="main"]:visible, article:visible');
    const text = await main.count() ? compact(await main.first().innerText({timeout:3000})) : body;
    if (!text || challenge.test(text.slice(0,1000))) throw failure('BROWSER_ACCESS_LIMITED');
    return {url,verified_at:workspaceTimestamp(),title,text:text.slice(0,5000)};
  } catch (error) {
    if (error.code === error.message) throw error;
    throw failure('BROWSER_READ_FAILED');
  } finally { await browser.close(); }
}
