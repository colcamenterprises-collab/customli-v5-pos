// Separate migration step: migrate-only run, skip-migrations serving start, and default behaviour unchanged.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {DatabaseSync} from 'node:sqlite';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function freePort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function schema(file){const db=new DatabaseSync(file,{readOnly:true});try{return JSON.stringify(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all());}finally{db.close();}}
function run(args,env){return spawnSync(process.execPath,args,{cwd:root,encoding:'utf8',timeout:60000,env:{...process.env,V5_API_PREFIX:'/v5-test/api',V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',...env}});}
async function serve(dir,extra){
 const port=await freePort();
 const child=spawn(process.execPath,['server.mjs'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',...extra}});
 let log='';child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
 const exited=new Promise(r=>child.once('exit',code=>r(code)));
 const api='http://127.0.0.1:'+port+'/v5-test/api';
 let ready=false;
 for(let n=0;n<200;n++){if(child.exitCode!==null)break;try{if((await fetch(api+'/readyz')).ok){ready=true;break;}}catch{}await sleep(50);}
 return {ready,log:()=>log,stop:async()=>{if(child.exitCode===null){child.kill('SIGTERM');}return exited;}};
}
const dirs=[];const tmp=()=>{const d=mkdtempSync(path.join(tmpdir(),'v5-migrate-step-'));dirs.push(d);return d;};
try{
 // 1. migrate-only produces the same schema as a normal start and does not listen.
 const a=tmp(),b=tmp();
 const m=run(['scripts/migrate-pos.mjs'],{V5_DATA_DIR:a});
 assert.equal(m.status,0,m.stderr);assert.match(m.stdout,/V5 migrations complete/);
 const normal=await serve(b,{});assert.equal(normal.ready,true,normal.log());await normal.stop();
 assert.equal(schema(path.join(a,'pos.sqlite')),schema(path.join(b,'pos.sqlite')),'migrate-only schema differs from normal startup schema');
 console.log('PASS migrate-only step creates the same schema as normal startup and exits');

 // 2. migrate-only is idempotent.
 const again=run(['scripts/migrate-pos.mjs'],{V5_DATA_DIR:a});assert.equal(again.status,0,again.stderr);
 assert.equal(schema(path.join(a,'pos.sqlite')),schema(path.join(b,'pos.sqlite')));
 console.log('PASS migrate-only step is idempotent');

 // 3. Serving start with skip flag works on a migrated database and leaves the schema unchanged.
 const before=schema(path.join(a,'pos.sqlite'));
 const skipped=await serve(a,{V5_SKIP_STARTUP_MIGRATIONS:'1'});assert.equal(skipped.ready,true,skipped.log());await skipped.stop();
 assert.equal(schema(path.join(a,'pos.sqlite')),before);
 console.log('PASS skip-migrations start serves readyz on a migrated database without schema change');

 // 4. Skip flag refuses an unmigrated database.
 const c=tmp();
 const refused=await serve(c,{V5_SKIP_STARTUP_MIGRATIONS:'1'});const code=await refused.stop();
 assert.equal(refused.ready,false);assert.notEqual(code,0);assert.match(refused.log(),/Skip-migrations startup/);
 console.log('PASS skip-migrations start refuses an unmigrated database');

 // 5. Conflicting modes and missing data dir fail.
 const conflict=run(['server.mjs'],{V5_DATA_DIR:tmp(),V5_MIGRATE_ONLY:'1',V5_SKIP_STARTUP_MIGRATIONS:'1'});
 assert.notEqual(conflict.status,0);assert.match(conflict.stderr,/cannot be combined/);
 const nodir=spawnSync(process.execPath,['scripts/migrate-pos.mjs'],{cwd:root,encoding:'utf8',env:{...process.env,V5_DATA_DIR:''}});
 assert.equal(nodir.status,2);
 console.log('PASS conflicting modes and missing V5_DATA_DIR are refused');
} finally { for(const d of dirs) rmSync(d,{recursive:true,force:true}); }
