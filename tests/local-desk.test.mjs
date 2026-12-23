import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deskPlist, installDesk, label } from '../scripts/lib/local-desk.mjs';

const args = { repo: '/work/Culture & Taste', node: '/opt/homebrew/bin/node', root: '/data/<issues>' };
test('desk is passive, uses argument boundaries and keeps logs private', () => {
  const xml = deskPlist(args);
  assert.doesNotMatch(xml, /StartInterval|StartCalendarInterval|KeepAlive|RunAtLoad|WatchPaths|QueueDirectories|kickstart/);
  assert.match(xml, /Culture &amp; Taste/);
  assert.match(xml, /&lt;issues&gt;\/.daily-desk\/stderr.log/);
  assert.match(xml, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:/);
  assert.match(xml, /<key>Umask<\/key><integer>63<\/integer>/);
  const items = [...xml.match(/<array>(.*)<\/array>/)[1].matchAll(/<string>(.*?)<\/string>/g)].map(m => m[1]);
  assert.deepEqual(items, ['/usr/bin/caffeinate', '-i', args.node, 'scripts/daily-desk.mjs', '--workspace-root', '/data/&lt;issues&gt;']);
  assert.throws(() => deskPlist({ ...args, root: '.' }), /ABSOLUTE_PATH/);
  assert.throws(() => deskPlist({ ...args, repo: '/work/\nother' }), /INVALID_PATH/);
});

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'local-desk-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const root = path.join(home, 'data');
  await mkdir(root, { mode: 0o700 });
  const file = path.join(home, 'Library', 'LaunchAgents', label + '.plist');
  const calls = [];
  let details;
  const options = { ...args, root, home, uid: process.getuid(), run(bin, argv, input) {
    calls.push(argv[0]);
    if (bin === '/usr/bin/plutil') {
      assert.equal(input, deskPlist(options));
      return '';
    }
    assert.equal(bin, '/bin/launchctl');
    if (argv[0] === 'bootstrap') {
      assert.deepEqual(argv, ['bootstrap', 'gui/' + options.uid, file]);
      details = ['path = ' + file, 'program = /usr/bin/caffeinate', args.node, 'scripts/daily-desk.mjs', root].join('\n');
      return '';
    }
    assert.deepEqual(argv, ['print', 'gui/' + options.uid + '/' + label]);
    if (details === undefined) throw Object.assign(new Error('not loaded'), { status: 113 });
    return details;
  } };
  return { file, options, calls };
}

test('installation validates and loads once with no kickstart or reload', async t => {
  const { file, options, calls } = await fixture(t);
  assert.equal((await installDesk(options)).state, 'LOADED');
  assert.equal((await installDesk(options)).state, 'ALREADY_LOADED');
  assert.deepEqual(calls, ['-lint', 'print', 'bootstrap', 'print', '-lint', 'print']);
  assert.equal(await readFile(file, 'utf8'), deskPlist(options));
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal((await lstat(path.join(options.root, '.daily-desk'))).mode & 0o777, 0o700);
});

test('a conflicting job or existing file is never replaced', async t => {
  const { file, options, calls } = await fixture(t);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'other job');
  await assert.rejects(installDesk(options), /PLIST_CONFLICT/);
  await assert.rejects(installDesk({ ...options, run: () => 'path = another.plist' }), /LABEL_CONFLICT/);
  assert.equal(await readFile(file, 'utf8'), 'other job');
  assert.deepEqual(calls, ['-lint', 'print']);
});

test('a redirected log cannot be used', async t => {
  const { options, calls } = await fixture(t);
  const dir = path.join(options.root, '.daily-desk');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await symlink('other', path.join(dir, 'stdout.log'));
  await assert.rejects(installDesk(options), /UNSAFE_PATH/);
  assert.deepEqual(calls, ['-lint', 'print']);
});

test('a failed loader preserves the original file for a verified retry', async t => {
  const { file, options } = await fixture(t);
  const run = (bin, argv, input) => {
    if (argv[0] === 'bootstrap') throw new Error('simulated failure');
    return options.run(bin, argv, input);
  };
  await assert.rejects(installDesk({ ...options, run }), /simulated failure/);
  const previous = await lstat(file);
  assert.equal((await installDesk(options)).state, 'LOADED');
  assert.equal((await lstat(file)).ino, previous.ino);
});
