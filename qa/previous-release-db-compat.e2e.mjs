// CI check: the previous POS release must keep working against a database migrated by this release.
// Sequence on one disposable database: previous release creates it -> migration step of this release ->
// this release serves it with startup migrations skipped -> previous release serves it again (rollback).
// Read/write API checks run on each serving phase. Loopback only; no live or Test configuration.
import assert from 'node:assert/strict';
import {spawn, spawnSync, execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, mkdirSync, existsSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const work=mkdtempSync(path.join(tmpdir(),'v5-prev-compat-'));
async function freePort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}

function previousRuntime(){
 if(process.env.QA_OLD_RUNTIME)return {dir:path.resolve(process.env.QA_OLD_RUNTIME),label:process.env.QA_OLD_RUNTIME};
 const git=(...a)=>execFileSync('git',['-C',root,...a],{encoding:'utf8'}).trim();
 let ref=process.env.QA_OLD_REF;
 if(!ref){
  for(const candidate of ['origin/main','main']){try{git('rev-parse','--verify',candidate+'^{commit}');ref=candidate;break;}catch{}}
 }
 assert(ref,'No previous release ref found (origin/main). Set QA_OLD_RUNTIME or QA_OLD_REF.');
 let commit=git('merge-base','HEAD',ref);
 if(commit===git('rev-parse','HEAD'))commit=git('rev-parse','HEAD~1');
 const dir=path.join(work,'previous');mkdirSync(dir);
 const tar=execFileSync('git',['-C',root,'archive',commit],{maxBuffer:512*1024*1024});
 execFileSync('tar',['-x','-C',dir],{input:tar});
 symlinkSync(path.join(root,'node_modules'),path.join(dir,'node_modules'));
 return {dir,label:commit};
}

const prev=previousRuntime();
console.log('Previous release runtime:',prev.label);
const data=path.join(work,'data');mkdirSync(data);
const locationId=randomUUID();
const identity=await startPlatformAuthFixture({locationId});
const baseEnv={V5_DATA_DIR:data,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''};
const children=[];

async function start(runtime,extra={}){
 const port=await freePort();
 const child=spawn(process.execPath,['server.mjs'],{cwd:runtime,stdio:['ignore','pipe','pipe'],env:{...process.env,...baseEnv,PORT:String(port),...extra}});
 children.push(child);
 let log='';child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
 const api='http://127.0.0.1:'+port+'/v5-test/api';
 for(let n=0;n<240;n++){if(child.exitCode!==null)throw Error('server exited early: '+log);try{if((await fetch(api+'/readyz')).ok)return {child,api,log:()=>log};}catch{}await sleep(50);}
 throw Error('server not ready: '+log);
}
async function stop(s){if(s.child.exitCode===null&&s.child.signalCode===null){const done=new Promise(r=>s.child.once('exit',r));s.child.kill('SIGTERM');await done;}}
async function req(s,route,method='GET',body){
 const r=await fetch(s.api+route,{method,headers:{Authorization:'Bearer '+identity.token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
 return {status:r.status,data:await r.json().catch(()=>null)};
}
function schema(){const db=new DatabaseSync(path.join(data,'pos.sqlite'),{readOnly:true});try{return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();}finally{db.close();}}
function orderCount(){const db=new DatabaseSync(path.join(data,'pos.sqlite'),{readOnly:true});try{return db.prepare('SELECT count(*) AS n FROM orders').get().n;}finally{db.close();}}

async function exercise(s,label,{openShift}){
 if(openShift){const opened=await req(s,'/shift/open','POST',{openingCash:0});assert.equal(opened.status,201,label+' shift open: '+JSON.stringify(opened));}
 const shift=await req(s,'/shift');assert.equal(shift.status,200,label+' shift: '+JSON.stringify(shift));
 const products=await req(s,'/products');assert.equal(products.status,200,label+' products');assert.ok(products.data.length>0,label+' has products');
 const product=products.data[0];
 const before=orderCount();
 const sale=await req(s,'/orders','POST',{idempotencyKey:randomUUID(),expectedShiftId:shift.data.shift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'QR'});
 assert.equal(sale.status,201,label+' checkout: '+JSON.stringify(sale));
 assert.equal(orderCount(),before+1,label+' order persisted');
 const orders=await req(s,'/orders');assert.equal(orders.status,200,label+' orders list');
 return sale;
}

try{
 // Phase 1: previous release creates and uses the database.
 let s=await start(prev.dir);
 await exercise(s,'previous release (baseline)',{openShift:true});
 await stop(s);
 const baselineSchema=schema();
 console.log('PASS previous release created the database and completed a sale');

 // Phase 2: this release's separate migration step.
 if(existsSync(path.join(root,'scripts/migrate-pos.mjs'))){
  const m=spawnSync(process.execPath,['scripts/migrate-pos.mjs'],{cwd:root,encoding:'utf8',env:{...process.env,...baseEnv}});
  assert.equal(m.status,0,'migration step failed: '+m.stderr);
 } else {
  const m=spawnSync(process.execPath,['server.mjs'],{cwd:root,encoding:'utf8',env:{...process.env,...baseEnv,V5_MIGRATE_ONLY:'1'}});
  assert.equal(m.status,0,'migration step failed: '+m.stderr);
 }
 console.log('PASS this release migration step ran on the previous release database');

 // Phase 3: this release serves with startup migrations skipped.
 s=await start(root,{V5_SKIP_STARTUP_MIGRATIONS:'1'});
 await exercise(s,'this release',{openShift:false});
 await stop(s);
 console.log('PASS this release served and completed a sale with startup migrations skipped');

 // Phase 4: rollback. Previous release serves the database migrated and written by this release.
 s=await start(prev.dir);
 await exercise(s,'previous release (rollback)',{openShift:false});
 await stop(s);
 console.log('PASS previous release served and completed a sale after this release migrated and wrote the database');

 const after=schema();
 const names=new Set(after.map(r=>r.type+':'+r.name));
 for(const row of baselineSchema)assert.ok(names.has(row.type+':'+row.name),'schema object lost: '+row.type+' '+row.name);
 assert.equal(orderCount(),3);
 console.log('PASS no schema object from the previous release was lost; all 3 sales retained');
} finally {
 for(const c of children)if(c.exitCode===null&&c.signalCode===null)c.kill('SIGKILL');
 await identity.close();
 rmSync(work,{recursive:true,force:true});
}
