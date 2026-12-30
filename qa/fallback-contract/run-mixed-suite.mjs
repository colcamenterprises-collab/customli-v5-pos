// Trusted separate fallback contract. Exact names, exact case count, no broad pattern or skipped cases.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const [candidateRoot,fallbackRoot,suite]=process.argv.slice(2);
const root=fileURLToPath(new URL('.',import.meta.url)),inventory=JSON.parse(readFileSync(join(root,'inventory.json'),'utf8')),reviewed=inventory.suites[suite];assert.ok(candidateRoot&&fallbackRoot&&reviewed,'Unknown mixed suite');
for(const dir of [candidateRoot,fallbackRoot]){const bytes=readFileSync(join(dir,suite)),blob=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');assert.equal(blob,reviewed.blob,'Exact reviewed test source bytes differ: '+suite)}
const unchanged=reviewed.cases.filter(x=>x.mode==='unchanged').map(x=>x.title),counterparts=reviewed.cases.filter(x=>x.mode==='counterpart').map(x=>x.proof);
assert.equal(unchanged.length+counterparts.length,reviewed.cases.length);assert.equal(new Set(reviewed.cases.map(x=>x.title)).size,reviewed.cases.length);assert.equal(new Set(counterparts).size,counterparts.length);
const proof=join(root,reviewed.proofFile);assert.equal(createHash('sha256').update(readFileSync(proof)).digest('hex'),reviewed.proofSha256,'Reviewed counterpart proof bytes changed');
function run(args,expected){const p=spawnSync(process.execPath,args,{encoding:'utf8',cwd:resolve(fallbackRoot),maxBuffer:32*1024*1024});process.stdout.write(p.stdout||'');process.stderr.write(p.stderr||'');assert.equal(p.error,undefined);assert.equal(p.status,0,'Mixed suite failed');const lines=p.stdout.split('\n');const names=lines.map(x=>x.match(/^ok \d+ - (.+)$/)?.[1]).filter(Boolean);assert.deepEqual(names,expected,'Exact executed title inventory differs');for(const [key,value] of [['tests',expected.length],['pass',expected.length],['fail',0],['cancelled',0],['skipped',0],['todo',0]])assert.ok(lines.includes('# '+key+' '+value),'Missing exact TAP summary: '+key+' '+value);}
const escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
if(unchanged.length)run(['--test','--test-reporter=tap','--test-name-pattern=^(?:'+unchanged.map(escape).join('|')+')$',join(resolve(fallbackRoot),suite)],unchanged);
run(['--test-reporter=tap',proof,resolve(candidateRoot),resolve(fallbackRoot)],counterparts);
console.log('FALLBACK_MIXED_COVERAGE '+JSON.stringify({suite,unchanged:unchanged.length,counterparts:counterparts.length,total:reviewed.cases.length,skipped:0}));
