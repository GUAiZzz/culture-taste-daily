import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {christmasSpecialMarkup} from '../core/rooms/reading-render.mjs';

test('Christmas entry appears only for its matching edition and points to the special',async()=>{
  const entry=christmasSpecialMarkup('2026-12-24');
  assert.match(entry,/href="\/assets\/specials\/christmas-eve-2026\/"/);
  assert.match(entry,/圣诞，也可以是一头蓝色大象/);
  assert.match(entry,/Christmas can be a blue elephant/);
  assert.equal(christmasSpecialMarkup('2026-12-25'),'');
  assert.equal(christmasSpecialMarkup('2026-12-23'),'');
  const page=await readFile('src/site/assets/specials/christmas-eve-2026/index.html','utf8');
  for(const id of ['bonsai','paris','va','objects','santa','art','treehouse','tokyo','london']) {
    assert.match(page,new RegExp('id="'+id+'"'));
    assert.match(page,new RegExp('href="#'+id+'"'));
  }
  const articleIds = [...page.matchAll(/<article class="story" id="([^"]+)">/g)].map(match=>match[1]);
  const directoryIds = [...page.matchAll(/<a href="#([^"]+)"><span>\d{2}<\/span>/g)].map(match=>match[1]);
  assert.equal(articleIds.length, 9);
  assert.deepEqual(directoryIds, articleIds);
  assert.match(page,/taste-image-fallback/);
  assert.match(page,/<meta name="robots" content="noindex,nofollow">/);
  assert.match(page,/NON-PRODUCTION PREVIEW/);
  assert.match(page,/<noscript>/);
  assert.doesNotMatch(page,/<(?:audio|video|iframe)\b/i);
});
