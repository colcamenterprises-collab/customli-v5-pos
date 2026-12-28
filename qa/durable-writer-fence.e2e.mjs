import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,mkdirSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {openWriterFence,identity,schemaFingerprint} from '../gateway/durable-writer-fence.mjs';
const here=fileURLToPath(import.meta.url),candidate='a'.repeat(40);
if(process.argv[2]){
 const mode=process.argv[2],c=JSON.parse(process.argv[3]),f=openWriterFence(c);
 let credential,db;
 process.on('message',m=>{try{let value;
  if(m.op==='acquire'){f.acquire();value=f.reserve({candidate,expectedSchema:schemaFingerprint(c.database)});}
  if(m.op==='claim'){credential=m.credential;f.claim({...credential,candidate});if(m.open!==false)db=new DatabaseSync(c.database);f.ready(credential);}
  if(m.op==='work')value=f.withWorker(m.credential||credential,()=>db.prepare('INSERT INTO activity(value) VALUES(?)').run(m.value).changes);
  if(m.op==='activate')f.activate(m.credential);
  if(m.op==='stop'){db?.close();f.close();process.send({ok:true});process.disconnect();return}
  process.send({ok:true,value});
 }catch(e){process.send({ok:false,error:e.message})}});
}else{
 const root=mkdtempSync(path.join(tmpdir(),'v5-durable-fence-')),children=[];
 const create=(tenant)=>{const dir=path.join(root,tenant);mkdirSync(dir,{mode:0o700});const database=path.join(dir,'business.sqlite'),c={root:dir,metadata:database+'.writer-fence.sqlite',database,tenant};const d=new DatabaseSync(c.database);d.exec('PRAGMA user_version=7; CREATE TABLE activity(value TEXT)');d.close();return c};
 const spawn=(mode,c)=>{const p=fork(here,[mode,JSON.stringify(c)],{stdio:['ignore','ignore','inherit','ipc']});children.push(p);return p};
 async function ask(p,m){const response=once(p,'message');p.send(m);return (await response)[0]}
 const reply=async(p,m)=>{const a=await ask(p,m);assert.equal(a.ok,true,a.error);return a.value};
 const reject=async(p,m,re)=>{const a=await ask(p,m);assert.equal(a.ok,false);assert.match(a.error,re)};
 async function kill(p){if(p.exitCode!==null||p.signalCode!==null)return;const exited=once(p,'exit');p.kill('SIGKILL');await exited}
 const count=c=>{const d=new DatabaseSync(c.database,{readOnly:true});try{return d.prepare('SELECT value FROM activity ORDER BY rowid').all().map(x=>x.value)}finally{d.close()}};
 const a=create('a'),b=create('b');let fa,fb;
 try{
  fa=openWriterFence(a);fb=openWriterFence(b);fa.acquire();fb.acquire();assert.equal(fa.snapshot().phase,'held');
  assert.throws(()=>fa.reserve({candidate,expectedSchema:'0'.repeat(64)}),/schema incompatible/);
  const a1=fa.reserve({candidate,expectedSchema:schemaFingerprint(a.database)}),b1=fb.reserve({candidate,expectedSchema:schemaFingerprint(b.database)});
  const bad=spawn('writer',a);await reject(bad,{op:'claim',credential:{...a1,token:'invalid'}},/Invalid/);await kill(bad);
  const wa=spawn('writer',a),wb=spawn('writer',b);
  await reply(wa,{op:'claim',credential:a1});await reply(wb,{op:'claim',credential:b1});
  assert.equal(fa.snapshot().phase,'ready');assert.equal(fa.snapshot().actor.pid,wa.pid);
  assert.equal(fa.snapshot().actor.start,identity(wa.pid).start);
  assert.throws(()=>fa.activate({epoch:a1.epoch+1}),/Readiness/);
  fa.activate(a1);fb.activate(b1);assert.equal(fa.canAdmit(a1),true);assert.equal(fa.canAdmit({epoch:a1.epoch+1}),false);
  await reply(wa,{op:'work',value:'before'});await reply(wb,{op:'work',value:'independent-before'});
  const stale=spawn('writer',a);await reject(stale,{op:'claim',credential:a1},/Expected starting/);await kill(stale);
  fa.beginDrain(a1);assert.equal(fa.canAdmit(a1),false);await reject(wa,{op:'work',value:'blocked'},/Expected active/);
  assert.throws(()=>fa.confirmStopped(a1),/exit not verified/);
  assert.throws(()=>fa.reserve({candidate,expectedSchema:schemaFingerprint(a.database)}),/Expected held/);
  await reply(wb,{op:'work',value:'independent-during'});
  await kill(wa);fa.confirmStopped(a1);const a2=fa.reserve({candidate,expectedSchema:schemaFingerprint(a.database)});assert.equal(a2.epoch,a1.epoch+1);
  const wn=spawn('writer',a);await reply(wn,{op:'claim',credential:a2});fa.activate(a2);
  await reject(wn,{op:'work',credential:a1,value:'stale epoch'},/Stale/);
  await reply(wn,{op:'work',value:'after'});assert.deepEqual(count(a),['before','after']);assert.deepEqual(count(b),['independent-before','independent-during']);
  console.log('PASS two tenant processes; drain blocks new old-generation work, exact process exit required, epoch and token reject stale work, separate live tenant unaffected');
  // A child claiming but not opening DB cannot advertise readiness.
  fa.beginDrain(a2);await kill(wn);fa.confirmStopped(a2);const a3=fa.reserve({candidate,expectedSchema:schemaFingerprint(a.database)});const unopened=spawn('writer',a);
  await reject(unopened,{op:'claim',credential:a3,open:false},/does not own pinned DB/);assert.equal(fa.snapshot().phase,'starting');await kill(unopened);fa.confirmStopped(a3);
  const sameVersion=new DatabaseSync(a.database);const beforeSchema=schemaFingerprint(a.database);sameVersion.exec('CREATE TABLE unexpected(value TEXT)');sameVersion.close();assert.throws(()=>fa.reserve({candidate,expectedSchema:beforeSchema}),/schema incompatible/);console.log('PASS candidate schema fingerprint and exact DB FD ownership required before readiness; detects DDL without version change');
  // A killed supervisor leaves the durable state held on recovery even with a still-live writer.
  const c=create('crash'),sup=spawn('supervisor',c),cred=await reply(sup,{op:'acquire'}),wc=spawn('writer',c);
  await reply(wc,{op:'claim',credential:cred});await reply(sup,{op:'activate',credential:cred});await reply(wc,{op:'work',value:'committed'});
  const fc=openWriterFence(c);assert.throws(()=>fc.acquire(),/Another live supervisor/);
  await kill(sup);await reject(wc,{op:'work',value:'after owner death'},/Stale/);
  fc.acquire();assert.equal(fc.snapshot().phase,'held');assert.equal(fc.canAdmit(cred),false);assert.throws(()=>fc.reserve({candidate,expectedSchema:schemaFingerprint(c.database)}),/Previous writer is still alive/);
  await reject(wc,{op:'work',value:'after recovery'},/Expected active/);
  assert.throws(()=>fc.confirmStopped(cred),/exit not verified/);await kill(wc);fc.confirmStopped(cred);
  const next=fc.reserve({candidate,expectedSchema:schemaFingerprint(c.database)});assert.equal(next.epoch,cred.epoch+1);
  const recovery=spawn('writer',c);await reply(recovery,{op:'claim',credential:next});fc.activate(next);await reply(recovery,{op:'work',value:'recovered'});
  assert.deepEqual(count(c),['committed','recovered']);fc.close();
  console.log('PASS SIGKILL supervisor, persisted intent/epoch; new supervisor holds live actor; no automatic dual writer or stale worker operation; explicit recovery');
  // Crash before child claim: old reservation no longer usable on reacquisition.
  const e=create('abandoned'),s=spawn('supervisor',e),old=await reply(s,{op:'acquire'});await kill(s);
  const fe=openWriterFence(e);fe.acquire();assert.equal(fe.snapshot().phase,'held');const nextE=fe.reserve({candidate,expectedSchema:schemaFingerprint(e.database)});
  const delayed=spawn('writer',e);await reject(delayed,{op:'claim',credential:old},/Invalid/);await kill(delayed);
  assert.equal(nextE.epoch,old.epoch+1);fe.close();
  console.log('PASS abandoned starting intent fences late child after supervisor restart');
  const replacement=create('replacement'),fr=openWriterFence(replacement);fr.acquire();renameSync(replacement.database,replacement.database+'.old');const newDB=new DatabaseSync(replacement.database);newDB.exec('PRAGMA user_version=7');newDB.close();assert.throws(()=>fr.snapshot(),/identity changed/);fr.close();
  console.log('PASS changed DB inode refuses admission (no automatic retarget)');
 }finally{await Promise.all(children.map(kill));fa?.close();fb?.close();rmSync(root,{recursive:true,force:true})}
}
