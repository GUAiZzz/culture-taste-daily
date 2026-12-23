import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';

export const label = 'local.culture-taste.daily-desk';
const key = (k, v) => '<key>' + k + '</key>' + v;
function string(value) {
  if (/[\x00-\x1f]/.test(value)) throw new Error('DESK_INVALID_PATH');
  return '<string>' + value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</string>';
}

// A passive job. The existing scheduled task is the only source of starts.
export function deskPlist({ repo, root, node }) {
  if (![repo, root, node].every(v => path.isAbsolute(v))) throw new Error('DESK_ABSOLUTE_PATH_REQUIRED');
  const args = ['/usr/bin/caffeinate', '-i', node, 'scripts/daily-desk.mjs', '--workspace-root', root];
  const envPath = [...new Set([path.dirname(node), '/opt/homebrew/bin', '/usr/local/bin',
    '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    key('Label', string(label)),
    key('WorkingDirectory', string(repo)),
    key('ProgramArguments', '<array>' + args.map(string).join('') + '</array>'),
    key('EnvironmentVariables', '<dict>' + key('PATH', string(envPath)) + key('TZ', string('Asia/Shanghai')) + '</dict>'),
    key('Umask', '<integer>63</integer>'),
    key('StandardOutPath', string(path.join(root, '.daily-desk', 'stdout.log'))),
    key('StandardErrorPath', string(path.join(root, '.daily-desk', 'stderr.log'))),
    '</dict></plist>', ''
  ].join('\n');
}

async function inspect(file, uid, directory = false) {
  const info = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return false;
  if (info.uid !== uid || (info.mode & 0o022) ||
      (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw new Error('DESK_UNSAFE_PATH');
  }
  return info;
}

// Never unload another job or replace a different plist, even when idle.
export async function installDesk({ repo, root, home, node, uid, run }) {
  const domain = 'gui/' + uid;
  const target = domain + '/' + label;
  const agents = path.join(home, 'Library', 'LaunchAgents');
  const file = path.join(agents, label + '.plist');
  const logs = path.join(root, '.daily-desk');
  const xml = deskPlist({ repo, root, node });
  run('/usr/bin/plutil', ['-lint', '-'], xml);
  if (!await inspect(root, uid, true)) throw new Error('DESK_WORKSPACE_REQUIRED');
  function loaded() {
    try {
      const details = run('/bin/launchctl', ['print', target]).split('\n').map(line => line.trim());
      if (!details.includes('path = ' + file) || !details.includes('program = /usr/bin/caffeinate') ||
          !details.includes('scripts/daily-desk.mjs') || !details.includes(root) || !details.includes(node)) {
        throw new Error('DESK_LABEL_CONFLICT');
      }
      return true;
    } catch (error) {
      if (error.status === 113 || /Could not find service/.test(String(error.stderr))) return false;
      throw error;
    }
  }
  const active = loaded();
  await mkdir(agents, { recursive: true, mode: 0o700 });
  await inspect(agents, uid, true);
  const exists = await inspect(file, uid);
  if ((exists && await readFile(file, 'utf8') !== xml) || (!exists && active)) throw new Error('DESK_PLIST_CONFLICT');
  await mkdir(logs, { recursive: true, mode: 0o700 });
  const info = await inspect(logs, uid, true);
  if (info.mode & 0o077) throw new Error('DESK_LOG_DIRECTORY_NOT_PRIVATE');
  for (const name of ['stdout.log', 'stderr.log']) await inspect(path.join(logs, name), uid);
  if (!exists) {
    const temp = path.join(agents, '.' + randomUUID() + '.tmp');
    await writeFile(temp, xml, { flag: 'wx', mode: 0o600 });
    try { await link(temp, file); } finally { await unlink(temp); }
  }
  if (!active) {
    run('/bin/launchctl', ['bootstrap', domain, file]);
    if (!loaded()) throw new Error('DESK_LOAD_NOT_VERIFIED');
  }
  return { label, state: active ? 'ALREADY_LOADED' : 'LOADED', scheduled: false, started_by_installer: false };
}
