// Graceful shutdown: SIGTERM must let an admitted request finish before the POS API exits.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function freePort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}

async function startServer(extraEnv={}){
 const dir=mkdtempSync(path.join(tmpdir(),'v5-graceful-'));
 const locationId=randomUUID();
 const identity=await startPlatformAuthFixture({locationId});
 // Delay identity introspection so a request is still in flight when SIGTERM arrives.
 const proxyPort=await freePort();
 const proxy=http.createServer(async(req,res)=>{
  let raw='';for await (const c of req) raw+=c;
  await sleep(1500);
  try{
  const upstream=await fetch(identity.url+req.url,{method:req.method,headers:{'content-type':'application/json','x-platform-auth-secret':req.headers['x-platform-auth-secret']||''},body:raw||undefined});
  res.writeHead(upstream.status,{'content-type':'application/json'});res.end(await upstream.text());
  }catch{if(!res.headersSent)res.writeHead(502);res.end();}
 });
 await new Promise(r=>proxy.listen(proxyPort,'127.0.0.1',r));
 const port=await freePort();
 let log='';
 const child=spawn(process.execPath,['server.mjs'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{...process.env,
  PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',
  PLATFORM_AUTH_INTROSPECT_URL:'http://127.0.0.1:'+proxyPort+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,
  PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',...extraEnv}});
 child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
 const exited=new Promise(r=>child.once('exit',(code,signal)=>r({code,signal})));
 const api='http://127.0.0.1:'+port+'/v5-test/api';
 for(let n=0;n<200;n++){if(child.exitCode!==null)throw Error('server exited early: '+log);try{if((await fetch(api+'/readyz')).ok)break;}catch{}await sleep(50);}
 return {child,exited,api,identity,log:()=>log,close:async()=>{proxy.closeAllConnections();proxy.close();await identity.close();if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}rmSync(dir,{recursive:true,force:true});}};
}

// 1. Default: in-flight authenticated request completes, then the process exits 0.
{
 const s=await startServer();
 try{
  const pending=fetch(s.api+'/products',{headers:{Authorization:'Bearer '+s.identity.token}}).then(async r=>({status:r.status}),e=>({error:String(e)}));
  await sleep(400);
  const stoppedAt=Date.now();
  s.child.kill('SIGTERM');
  const result=await pending;
  const exit=await s.exited;
  assert.equal(result.status,200,'in-flight request should finish during drain: '+JSON.stringify(result)+' '+s.log());
  assert.equal(exit.code,0,'expected clean exit, got '+JSON.stringify(exit)+' '+s.log());
  assert.match(s.log(),/V5 API draining/);
  assert.match(s.log(),/V5 API stopped \(drained\)/);
  assert.ok(Date.now()-stoppedAt>=800,'exit happened before the in-flight request could finish');
  console.log('PASS default SIGTERM drains in-flight request and exits 0');
 } finally { await s.close(); }
}

// 2. Legacy opt-out keeps immediate exit.
{
 const s=await startServer({V5_GRACEFUL_DRAIN:'0'});
 try{
  s.child.kill('SIGTERM');
  const exit=await s.exited;
  assert.equal(exit.signal,'SIGTERM','legacy mode should terminate on SIGTERM: '+JSON.stringify(exit));
  assert.doesNotMatch(s.log(),/V5 API draining/);
  console.log('PASS V5_GRACEFUL_DRAIN=0 keeps legacy immediate SIGTERM exit');
 } finally { await s.close(); }
}

// 3. Deadline: a request stuck longer than the deadline does not hold the stop forever.
{
 const s=await startServer({V5_DRAIN_DEADLINE_MS:'300'});
 try{
  const pending=fetch(s.api+'/products',{headers:{Authorization:'Bearer '+s.identity.token}}).then(r=>({status:r.status}),e=>({error:String(e)}));
  await sleep(300);
  const t=Date.now();
  s.child.kill('SIGTERM');
  const exit=await s.exited;
  await pending;
  assert.equal(exit.code,0);
  assert.match(s.log(),/drain deadline exceeded/);
  assert.ok(Date.now()-t<1400,'deadline did not bound the stop');
  console.log('PASS drain deadline bounds shutdown');
 } finally { await s.close(); }
}
