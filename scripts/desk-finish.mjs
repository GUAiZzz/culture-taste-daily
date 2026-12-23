// Explicit owner command only. This does not start a worker or publish.
import { parseArgs } from 'node:util';
import { externalWorkspacePath } from './lib/editorial-workspace.mjs';
import { issueFinish } from './lib/desk-finish.mjs';

const {values}=parseArgs({options:{'workspace-root':{type:'string'},date:{type:'string'},turns:{type:'string'}}});
if (!/^[1-3]$/.test(values.turns??'')) throw new Error('INVALID_FINISH_TURNS');
const root=await externalWorkspacePath(process.cwd(),values['workspace-root']);
console.log(JSON.stringify(await issueFinish(root,values.date,Number(values.turns))));
