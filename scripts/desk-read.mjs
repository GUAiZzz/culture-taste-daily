// Text transport for the private editorial desk. Untrusted page data only.
// No browser, redirects, scripts, automatic link fetching or reading credit.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants } from 'node:fs';
import { mkdir, open, lstat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { HtmlValidate, StaticConfigLoader } from 'html-validate';
import { decodeHTML } from 'entities';
import { isAllowedHealthUrl, safePublicRequest } from './lib/health-url-safety.mjs';
import { externalWorkspacePath, workspaceTimestamp } from './lib/editorial-workspace.mjs';
import { sha256 } from './lib/files.mjs';
import { saveReleaseReceipt } from './lib/preview-handoff.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const parser = new HtmlValidate(new StaticConfigLoader({elements:['html5']}));
const clean = text => decodeHTML(text).replace(/\s+/gu,' ').trim();
const ignore = new Set(['script','style','noscript','svg','nav','footer','form','template','iframe']);
const chunk = 4500;
const challenge = /attention required|verify (?:that )?you are human|captcha|access denied|just a moment|sign in to (?:read|continue)|subscribe to (?:read|continue)|人机验证|访问受限|安全验证|请先登录|域名拦截/i;
const safe = url => typeof url === 'string' && isAllowedHealthUrl(url) && !new URL(url).port;

function extract(node) {
  const words = [], stack = [node];
  while (stack.length) {
    const item = stack.pop();
    if (item.nodeType === 3) words.push(item.textContent);
    else if (!ignore.has(item.tagName) && !item.hasAttribute('hidden')
      && item.getAttributeValue('aria-hidden') !== 'true') {
      for (let i=item.childNodes.length-1; i>=0; i--) stack.push(item.childNodes[i]);
    }
  }
  return clean(words.join(' '));
}

async function parsePage(html, url) {
  const doc = (await parser.getParserFor('page.html')).parseHtml(html);
  const title = clean(doc.querySelector('title')?.textContent ?? '').slice(0,300);
  const main = doc.querySelector('article') ?? doc.querySelector('main') ?? doc.querySelector('body');
  if (!main) throw new Error('UNREADABLE');
  const text = extract(main);
  if (!text || text === title || challenge.test(title+' '+text.slice(0,1000))) throw new Error('UNREADABLE');
  const links = new Map(), images = new Set(), dates = [];
  const resolve = value => {
    if (!value || value.startsWith('#') || value.length > 1500) return;
    try {
      const candidate = new URL(decodeHTML(value),url);
      candidate.hash = '';
      if (candidate.href !== url && safe(candidate.href)) return candidate.href;
    } catch { /* unusable metadata */ }
  };
  for (const tag of main.querySelectorAll('a[href]')) {
    const href = resolve(tag.getAttributeValue('href'));
    if (!href) continue;
    const label = extract(tag).slice(0,110);
    if (label) links.set(href,label);
    if (links.size === 20) break;
  }
  const add = value => {
    const image = resolve(value);
    if (image && images.size < 12 && !/\.svg(?:\?|$)/i.test(image)) images.add(image);
  };
  for (const tag of doc.querySelectorAll('meta')) {
    if (tag.getAttributeValue('http-equiv')?.toLowerCase() === 'refresh') throw new Error('UNREADABLE');
    const key = tag.getAttributeValue('property') ?? tag.getAttributeValue('name');
    const value = tag.getAttributeValue('content');
    if (/^(og:image(?::secure_url)?|twitter:image)$/i.test(key)) add(value);
    if (/^(article:(published|modified)_time|date|publishdate)$/i.test(key) && value && dates.length < 6)
      dates.push([key,value.slice(0,60)]);
  }
  for (const tag of main.querySelectorAll('time[datetime]')) {
    if (dates.length === 6) break;
    dates.push(['time',tag.getAttributeValue('datetime').slice(0,60)]);
  }
  for (const img of main.querySelectorAll('img')) {
    const sizes = img.getAttributeValue('srcset') ?? img.getAttributeValue('data-srcset');
    if (sizes) add(sizes.split(',').at(-1).trim().split(/\s/)[0]);
    add(img.getAttributeValue('data-src') ?? img.getAttributeValue('src'));
    if (images.size === 12) break;
  }
  return {title,text,dates,links:[...links],images:[...images],truncated:Buffer.byteLength(html) >= 384*1024};
}

async function readCache(file, url, today) {
  const handle = await open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!handle) return;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2000000) throw new Error('UNSAFE_READ_CACHE');
    const cached = JSON.parse(await handle.readFile('utf8'));
    if (cached.url === url && cached.status === 'OK' && cached.http_status === 200
      && cached.accessed_at?.startsWith(today) && cached.text?.trim()) return cached;
  } finally { await handle.close(); }
}

async function requestPage(url, dir, request,scout) {
  if (!safe(url)) return {status:'UNSAFE_TARGET_BLOCKED'};
  const file = path.join(dir,sha256(url)+'.json');
  const cached = await readCache(file,url,workspaceTimestamp().slice(0,10));
  if (cached) {
    if (cached.discovery_only && !scout) {
      delete cached.discovery_only;
      cached.accessed_at=workspaceTimestamp();
      await saveReleaseReceipt(file,cached);
    }
    return cached;
  }
  let page;
  try {
    const response = await request(url,{signal:AbortSignal.timeout(15000),
      headers:{Accept:'text/html,application/xhtml+xml','User-Agent':'CultureTasteDaily/1.0'}});
    const type = response.headers.get('content-type') ?? '';
    if (response.status !== 200 || response.url !== url || response.headers.get('refresh')
      || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(type)) {
      await response.body.cancel();
      return {url,status:'UNAVAILABLE',http_status:response.status};
    }
    page = await parsePage(await response.body.sample(),url);
  } catch {
    return {url,status:'UNAVAILABLE'};
  }
  const record = {url,status:'OK',http_status:200,accessed_at:workspaceTimestamp(),...page,...(scout?{discovery_only:true}:{})};
  await saveReleaseReceipt(file,record);
  return record;
}

export async function readPages(urls, {cwd=process.cwd(),offset=0,request=safePublicRequest,scout=false}={}) {
  if (!Array.isArray(urls) || !urls.length || urls.length > 6 || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error('INVALID_READ_ARGUMENTS');
  const workspace = await externalWorkspacePath(root,cwd);
  const dir = path.join(workspace,'reads');
  await mkdir(dir,{mode:0o700}).catch(e => { if (e.code !== 'EEXIST') throw e; });
  if (!(await lstat(dir)).isDirectory()) throw new Error('UNSAFE_READ_CACHE');
  return Promise.all([...new Set(urls)].map(async url => {
    const record = await requestPage(url,dir,request,scout);
    if (record.status !== 'OK') return record;
    const {text,...metadata} = record;
    return {...metadata,text:text.slice(offset,offset+chunk),offset,
      next_offset:offset+chunk<text.length ? offset+chunk : null};
  }));
}

// The short reference identifies a local response, never reading credit.
export function textPages(pages) {
  return pages.map(({url,status,http_status,title,dates,accessed_at,text,offset,next_offset,truncated})=>{
    if (status!=='OK'||http_status!==200||!text?.trim()) return {url,status,http_status,offset,next_offset,truncated};
    return {ref:sha256(url).slice(0,12),url,status,title,dates,accessed_at,text,offset,next_offset,truncated};
  });
}

export function scoutPages(pages) {
  return textPages(pages).map(({ref,url,status,title,dates,text},i)=>({
    ref,url,status,title,dates,excerpt:text?.slice(0,360),discovery_only:true,
    images:(pages[i].images??[]).map((src,index)=>{
      const parsed=new URL(src);
      return [index+1,parsed.hostname,parsed.pathname.slice(-64)];
    })
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {positionals,values} = parseArgs({allowPositionals:true,options:{offset:{type:'string'},compact:{type:'boolean'},text:{type:'boolean'},scout:{type:'boolean'}}});
  const pages=await readPages(positionals,{offset:Number(values.offset ?? 0),scout:values.scout});
  console.log(JSON.stringify(values.scout?scoutPages(pages):values.text?textPages(pages):values.compact?pages.map(({links,images,...body})=>body):pages));
}
