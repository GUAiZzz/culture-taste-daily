// Read-only, advisory visual review of manually identified first-party
// candidates. No browser networking, cookies, third-party JS or redirects.
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { readJson, sha256 } from './lib/files.mjs';
import { safePublicRequest, isAllowedHealthUrl } from './lib/health-url-safety.mjs';
import { externalWorkspacePath } from './lib/editorial-workspace.mjs';
import { inventory, overlap } from './lib/editorial-desk.mjs';
import { shanghaiDate } from './lib/preview-policy.mjs';
import { checkpoint } from './lib/daily-recovery.mjs';

const {values:{input,date,sheet,cells}} = parseArgs({options:{input:{type:'string'},date:{type:'string'},sheet:{type:'boolean'},cells:{type:'boolean'}}});
const allowed = () => date === shanghaiDate() && !checkpoint(date,11,Date.now()).reconcile_only;
if (!allowed()) throw new Error('REVIEW_WINDOW_CLOSED');
const choices = await readJson(await externalWorkspacePath(process.cwd(),input));
if (!Array.isArray(choices) || !choices.length || choices.length>20 || choices.some(c=>!c.id
  || !isAllowedHealthUrl(c.origin_url) || !isAllowedHealthUrl(c.external_image_url))) throw new Error('INVALID_SHORTLIST');
const {history} = await inventory(date);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({offline:true,viewport:{width:1040,height:264*Math.ceil(choices.length/4)}});
  await page.route('**/*', r=>r.abort());
  await page.setContent('<style>body{margin:0;display:grid;grid-template-columns:repeat(4,260px)}div{height:264px;text-align:center}img{display:block;width:256px;height:236px;object-fit:contain}</style>'
    + choices.map((_,i)=>'<div><img alt="unavailable">'+(i+1)+'</div>').join(''));
  const hits = new Map(), queue=choices.map((c,i)=>[c,i]), result=[];
  await Promise.all(Array.from({length:3},async()=>{
    while (queue.length && allowed()) {
      const [c,i]=queue.shift();
      const row=result[i]={index:i+1,id:c.id,history:overlap(c,history),review:'UNAVAILABLE'};
      try {
        const url=c.external_image_url;
        if (!hits.has(url)) hits.set(url,safePublicRequest(url,{signal:AbortSignal.timeout(15000),
          headers:{Accept:'image/avif,image/webp,image/*','User-Agent':'CultureTasteDaily/1.0'}}).then(r=>r.body.raster()));
        const {type,data}=await hits.get(url);
        row.digest=sha256(data);
        const [w,h]=await page.evaluate(async ([i,src])=>{
          const img=document.images[i];
          img.src=src;
          await img.decode();
          return [img.naturalWidth,img.naturalHeight];
        },[i,'data:'+type+';base64,'+data.toString('base64')]);
        row.size=[w,h];
        row.review=Math.max(w,h)<960 || Math.min(w,h)<480 ? 'SEEK_LARGER' : 'INSPECT_PIXELS';
      } catch { row.review='UNAVAILABLE'; }
    }
  }));
  if (queue.length) throw new Error('REVIEW_WINDOW_CLOSED');
  const seen=new Map();
  for (const item of result) if (item.digest) {
    if (seen.has(item.digest)) item.same_pixels_as=seen.get(item.digest);
    else seen.set(item.digest,item.index);
    delete item.digest;
  }
  if (cells) process.stderr.write(JSON.stringify(result.map(({index,review,size,same_pixels_as})=>({index,review,size,same_pixels_as}))));
  if (sheet) process.stdout.write(await page.screenshot({type:'jpeg',quality:88}));
  else console.log(JSON.stringify({publication_authority:false,visual_review_required:true,result}));
} finally { await browser.close(); }
