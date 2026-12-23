import { chromium } from 'playwright';
import { contrastRatio } from './build.mjs';
import { fallback } from './daily-package.mjs';
import { workspaceTimestamp } from './editorial-workspace.mjs';
import { sha256 } from './files.mjs';

const failure = code => Object.assign(new Error(code), {code});

// Inspect the actual packaged fallback in isolation. This is a reading aid
// for the editor. Origin, rights, availability and final page QA are separate.
export async function inspectFallback(date, index=0) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date
      || !Number.isSafeInteger(index) || index<0 || index>=Number.MAX_SAFE_INTEGER)
    throw failure('FALLBACK_INVALID_INPUT');
  const svg = fallback(index,date);
  const browser = await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL ?? 'chrome'})
    .catch(()=>chromium.launch()).catch(()=>{throw failure('FALLBACK_BROWSER_UNAVAILABLE');});
  try {
    const page = await browser.newPage({offline:true,serviceWorkers:'block',javaScriptEnabled:false,
      viewport:{width:1200,height:800}});
    await page.context().route('**/*', route=>route.abort());
    await page.setContent('<!doctype html><body style="margin:0">'+svg);
    const observation = await page.evaluate(async src=>{
      const img = new Image();
      img.src = src;
      await img.decode();
      const size = [img.naturalWidth,img.naturalHeight];
      if (size[0]!==1200 || size[1]!==800) return {size};
      const canvas = document.createElement('canvas');
      [canvas.width,canvas.height] = size;
      const ctx = canvas.getContext('2d',{willReadFrequently:true});
      ctx.drawImage(img,0,0);
      const color = ([r,g,b])=>'#'+[r,g,b].map(x=>x.toString(16).padStart(2,'0')).join('');
      const bg = color(ctx.getImageData(0,0,1,1).data);
      const rows = [...document.querySelectorAll('svg text')].map(node=>{
        const {x,y,width,height} = node.getBBox();
        const style=getComputedStyle(node);
        ctx.fillStyle=style.fill;
        const fg=ctx.fillStyle;
        // A DOM string alone does not prove the image contains legible ink.
        let ink=0;
        if (width>0 && height>0 && x>=0 && y>=0 && x+width<=size[0] && y+height<=size[1]) {
          const pixels=ctx.getImageData(x,y,width,height).data;
          const rgb=Number.parseInt(fg.slice(1),16);
          for(let i=0;i<pixels.length;i+=4)
            if(pixels[i+3]===255 && ((pixels[i]<<16)|(pixels[i+1]<<8)|pixels[i+2])===rgb) ink++;
        }
        return {text:node.textContent,box:{x,y,width,height},fg,ink};
      });
      return {size,rows,bg,png:canvas.toDataURL('image/png')};
    },'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64'));
    const {size,rows,bg,png} = observation;
    if (!rows) throw failure('FALLBACK_SIZE');
    const expected = ['CULTURE & TASTE · '+date+' · '+String(index+1).padStart(2,'0'),
      '图片暂不可用，请打开官方来源','Image unavailable. Open the official source.'];
    if (rows.length!==expected.length || rows.some((row,i)=>row.text!==expected[i]))
      throw failure('FALLBACK_TEXT');
    const boxes=rows.map(r=>r.box);
    if (boxes.some(({x,y,width,height},i)=>x<0 || y<0 || width<=0 || height<=0
      || x+width>size[0] || y+height>size[1] || (i && y<boxes[i-1].y+boxes[i-1].height)))
      throw failure('FALLBACK_LAYOUT');
    if (rows.some(row=>row.ink<row.text.length)) throw failure('FALLBACK_INVISIBLE');
    const contrast=Math.min(...rows.map(row=>contrastRatio(bg,row.fg)));
    if (!(contrast>=4.5)) throw failure('FALLBACK_CONTRAST');
    return {date,index,verified_at:workspaceTimestamp(),visible_text:rows.map(row=>row.text),
      size,contrast,boxes,sha256:sha256(svg),image:Buffer.from(png.split(',')[1],'base64')};
  } catch (error) {
    if (error.code?.startsWith('FALLBACK_')) throw error;
    throw failure('FALLBACK_RENDER_FAILED');
  } finally { await browser.close(); }
}
