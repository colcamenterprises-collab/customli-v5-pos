import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
const dir=mkdtempSync(tmpdir()+'/customli-readiness-');
const reserve=http.createServer();
await new Promise(r=>reserve.listen(0,'127.0.0.1',r));
const port=reserve.address().port;
await new Promise(r=>reserve.close(r));
const api=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_DEMO_SEED:'1',V5_API_PREFIX:'/v5/api',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',PLATFORM_AUTH_INTROSPECT_URL:'',PLATFORM_TENANT_ID:'',PLATFORM_LOCATION_ID:''},stdio:['ignore','pipe','pipe']});
let log='';api.stderr.on('data',c=>log+=c);
const call=async()=>{const r=await fetch('http://127.0.0.1:'+port+'/v5/api/readyz');return {status:r.status,body:await r.json()}};
try{
 let first;
 for(let i=0;i<100;i++){try{first=await call();break}catch{}if(api.exitCode!==null)throw Error(log);await new Promise(r=>setTimeout(r,30))}
 assert.deepEqual(first,{status:200,body:{ready:true}});
 const db=new DatabaseSync(dir+'/pos.sqlite');
 try{
  for(const table of ['kitchen_outbox','order_items','shifts','order_request_hashes','native_auto_jobs']){
   db.exec('ALTER TABLE '+table+' RENAME TO qa_missing_table');
   try{assert.equal((await call()).status,503,'Missing critical '+table+' must make readiness fail closed');}
   finally{db.exec('ALTER TABLE qa_missing_table RENAME TO '+table)}
   assert.deepEqual(await call(),{status:200,body:{ready:true}},'Restored schema is ready again');
  }
 }finally{db.close()}
 console.log('PASS readiness detects missing critical checkout, queue and shift tables and recovers on restoration');
}finally{api.kill();await new Promise(r=>api.once('exit',r));rmSync(dir,{recursive:true,force:true})}
