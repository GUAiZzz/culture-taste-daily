import { execFileSync } from 'node:child_process';
import { access, constants, lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { externalWorkspacePath } from './lib/editorial-workspace.mjs';
import { assertRepository } from './lib/github-scope.mjs';
import { installDesk } from './lib/local-desk.mjs';

const { values } = parseArgs({ options: { 'workspace-root': { type: 'string' } } });
if (process.platform !== 'darwin' || !process.getuid()) throw new Error('DESK_MAC_USER_REQUIRED');
const repo = process.cwd();
if (assertRepository().root !== repo) throw new Error('CHECKOUT_ROOT_REQUIRED');
const entry = path.join(repo, 'scripts/daily-desk.mjs');
if (!(await lstat(entry)).isFile() || await realpath(entry) !== entry) throw new Error('DESK_INVALID_ENTRY');
await access('/usr/bin/caffeinate', constants.X_OK);
const root = await externalWorkspacePath(repo, values['workspace-root']);
const result = await installDesk({
  repo, root, home: homedir(), node: process.execPath, uid: process.getuid(),
  run: (bin, args, input) => execFileSync(bin, args, { input, encoding: 'utf8', stdio: 'pipe', timeout: 15000 })
});
console.log(JSON.stringify(result));
