import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {christmasSpecialMarkup} from '../core/rooms/reading-render.mjs';

test('Christmas entry appears only for its matching edition and points to the special',async()=>{
  const entry=christmasSpecialMarkup('2026-12-24');
  assert.match(entry,/href="\/assets\/specials\/christmas-eve-2026\/"/);
  assert.match(entry,/平安夜，灯亮着/);
  assert.match(entry,/A Little More Christmas/);
  assert.equal(christmasSpecialMarkup('2026-12-25'),'');
  assert.equal(christmasSpecialMarkup('2026-12-23'),'');
  const page=await readFile('src/site/assets/specials/christmas-eve-2026/index.html','utf8');
  for(const id of ['santa','art','treehouse','tokyo','london']) {
    assert.match(page,new RegExp('id="'+id+'"'));
    assert.match(page,new RegExp('href="#'+id+'"'));
  }
  assert.match(page,/<meta name="robots" content="noindex,nofollow">/);
  assert.match(page,/NON-PRODUCTION PREVIEW/);
  assert.match(page,/<noscript>/);
  assert.doesNotMatch(page,/<(?:audio|video|iframe)\b/i);
});
