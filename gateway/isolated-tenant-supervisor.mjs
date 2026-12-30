// Isolated POS process supervisor for pre-verified, disposable loopback registries.
// Not a production installer, public API, or replacement for controller admission.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs,{readFileSync,lstatSync,realpathSync,readdirSync} from 'node:fs';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import path from 'node:path';
import {identity,schemaFingerprint} from './durable-writer-fence.mjs';
import {verifyFixtureDatabaseAcl,requireFixtureQuiescence,requireFixtureWriterProof} from './protected-test-preflight.mjs';

const pin=x=>typeof x==='string'&&/^[0-9a-f]{40}$/.test(x);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const alive=(a,b)=>!!a&&!!b&&!b.zombie&&a.pid===b.pid&&a.start===b.start&&a.boot===b.boot;
const privateDir=p=>path.isAbsolute(p)&&realpathSync(p)===p&&lstatSync(p).isDirectory()&&lstatSync(p).uid===process.getuid()&&!(lstatSync(p).mode&0o077);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const sha=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const check=(ok,msg)=>{if(!ok)throw Error(msg)};

// Descriptor walk: canonical sticky /tmp anchor, each descendant opened relative
// to its already-open, no-follow parent. Same-UID fixture is not production ACL.
const stamp=s=>[s.dev,s.ino,s.uid,s.gid,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].map(String);
const statFd=fd=>fs.fstatSync(fd,{bigint:true});
const statPath=p=>fs.lstatSync(p,{bigint:true});
const sameStamp=(a,b)=>JSON.stringify(stamp(a))===JSON.stringify(stamp(b));
const dirFlags=fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW;
const fileFlags=fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
function scanArtifact(root,ownerUid=process.getuid()){
 check(typeof root==='string'&&path.isAbsolute(root)&&root.startsWith('/tmp/')&&path.normalize(root)===root&&realpathSync(root)===root,'Noncanonical disposable runtime root');
 check(Number.isSafeInteger(ownerUid)&&ownerUid>=0,'Pinned artifact owner required');
 const anchor=statPath('/tmp');check(anchor.isDirectory()&&anchor.uid===0n&&(anchor.mode&0o1000n)!==0n,'Expected canonical sticky root-owned /tmp anchor');
 const lines=[],generations=[],chain=[];let marker=null,count=0,bytes=0;
 const fdPath=fd=>'/proc/self/fd/'+fd;
 const safeDir=(st)=>check(st.isDirectory()&&st.uid===BigInt(ownerUid)&&!(st.mode&0o022n),'Artifact directory owner/mode unsafe');
 const record=(fd,p,rel)=>{
  const st=statFd(fd);check(sameStamp(st,statPath(p)),'Artifact entry identity differs before scan');
  generations.push(JSON.stringify([rel,stamp(st)]));
  if(st.isDirectory()){
   safeDir(st);lines.push(JSON.stringify([rel,'directory',Number(st.mode&0o777n)]));
   for(const name of readdirSync(fdPath(fd)).sort()){
    check(name!=='.'&&name!=='..'&&!/[\\/\u0000-\u001f]/.test(name),'Unsafe artifact name');
    const child=fdPath(fd)+'/'+name,pre=statPath(child);
    check(!pre.isSymbolicLink()&&(pre.isDirectory()||pre.isFile()),'Untrusted runtime entry type');
    const c=fs.openSync(child,pre.isDirectory()?dirFlags:fileFlags);
    try{check(sameStamp(pre,statFd(c)),'Artifact entry changed before open');record(c,child,rel?rel+'/'+name:name);}finally{fs.closeSync(c);}
   }
  }else{
   check(st.isFile()&&st.nlink===1n&&st.uid===BigInt(ownerUid)&&!(st.mode&0o022n),'Artifact file owner/mode/type unsafe');
   count++;bytes+=Number(st.size);check(count<=100000&&bytes<=4*1024*1024*1024,'Runtime inventory bounds exceeded');
   const h=createHash('sha256'),b=Buffer.alloc(65536);let n=0,total=0,markerChunks=[];
   while((n=fs.readSync(fd,b,0,b.length,null))!==0){h.update(b.subarray(0,n));total+=n;check(total<=Number(st.size),'Artifact grew during read');if(rel==='CUSTOMLI_V5_SOURCE_COMMIT'){check(total<=128,'Source marker size unsafe');markerChunks.push(Buffer.from(b.subarray(0,n)));}}
   check(total===Number(st.size),'Artifact size changed during read');
   if(rel==='CUSTOMLI_V5_SOURCE_COMMIT')marker=Buffer.concat(markerChunks).toString('utf8').trim();
   lines.push(JSON.stringify([rel,'file',Number(st.mode&0o777n),total,h.digest('hex')]));
  }
  check(sameStamp(st,statFd(fd))&&sameStamp(st,statPath(p)),'Artifact identity changed during scan');
 };
 try{
  let fd=fs.openSync('/tmp',dirFlags);chain.push({fd,p:'/tmp',st:statFd(fd)});
  for(const name of root.slice('/tmp/'.length).split('/')){
   const p=fdPath(fd)+'/'+name,pre=statPath(p);safeDir(pre);fd=fs.openSync(p,dirFlags);const st=statFd(fd);check(sameStamp(pre,st),'Artifact ancestor changed before open');chain.push({fd,p,st});
  }
  for(const e of chain.slice(1,-1))generations.push(JSON.stringify(['ancestor',stamp(e.st)]));
  record(fd,chain.at(-1).p,'');
  for(const e of chain.slice(1))check(sameStamp(e.st,statFd(e.fd))&&sameStamp(e.st,statPath(e.p)),'Artifact ancestor changed during scan');
  check(sameStamp(chain.at(-1).st,statPath(root)),'Artifact root path changed during scan');
  return {digest:createHash('sha256').update(lines.join('\n')+'\n').digest('hex'),generation:createHash('sha256').update(generations.join('\n')+'\n').digest('hex'),marker};
 }finally{for(const e of chain.reverse())fs.closeSync(e.fd);}
}
export function runtimeInventoryDigest(root){return scanArtifact(root).digest;}
if(!isMainThread&&workerData?.task==='scan-isolated-artifact'){
 try{parentPort.postMessage({ok:true,result:scanArtifact(workerData.root,workerData.ownerUid)});}catch(e){parentPort.postMessage({ok:false,error:e.message});}
}
function scanAsync(artifact,ms){return new Promise((resolve,reject)=>{
 const worker=new Worker(new URL(import.meta.url),{workerData:{task:'scan-isolated-artifact',root:artifact.root,ownerUid:artifact.ownerUid}});
 let done=false;const finish=(e,result)=>{if(done)return;done=true;clearTimeout(timer);void worker.terminate();e?reject(e):resolve(result);};
 const timer=setTimeout(()=>finish(Error('Artifact verification deadline exceeded')),ms);
 worker.once('message',m=>m?.ok?finish(null,m.result):finish(Error(m?.error||'Artifact verification worker failed')));
 worker.once('error',e=>finish(e));worker.once('exit',()=>finish(Error('Artifact verification worker exited without proof')));
});}
function checkArtifact(artifact,proof,generation){
 check(proof.digest===artifact.inventory&&proof.marker===artifact.commit,'Runtime artifact bytes or source marker differ');
 if(generation)check(proof.generation===generation,'Runtime artifact inode/ownership generation changed');
 return proof.generation;
}
function validateArtifact(artifact){
 check(artifact&&pin(artifact.commit)&&digest(artifact.inventory)&&typeof artifact.root==='string','Verified artifact pin required');
 return checkArtifact(artifact,scanArtifact(artifact.root,artifact.ownerUid));
}
async function validateArtifactAsync(artifact,generation,ms){return checkArtifact(artifact,await scanAsync(artifact,ms),generation);}
export function createIsolatedTenantSupervisor({sandboxRoot,auth,entries,startMs=15000,stopMs=15000}){
 check(privateDir(sandboxRoot)&&sandboxRoot.startsWith('/tmp/v5-protected-test-fixture-'),'Only private disposable /tmp supervisor roots admitted');
 const u=new URL(auth.url);check(u.protocol==='http:'&&u.hostname==='127.0.0.1'&&u.port&&u.pathname==='/api/auth/introspect'&&!u.search&&!u.hash&&!u.username&&!u.password&&typeof auth.secret==='string'&&auth.secret.length>0,'Pinned loopback identity service required');
 check(Number.isSafeInteger(startMs)&&startMs>=100&&startMs<=30000&&Number.isSafeInteger(stopMs)&&stopMs>=100&&stopMs<=30000,'Bounded process deadlines required');
 check(Array.isArray(entries)&&entries.length>0,'Fixed registry required');
 const authUrl=u.href,authSecret=auth.secret;
 const routes=new Map(),ports=new Set(),roots=new Set(),scopes=new Set();
 for(const e of entries){
  const scope=JSON.stringify([e.tenantId,e.locationId]);
  check(id(e.key)&&id(e.tenantId)&&id(e.locationId)&&!routes.has(e.key)&&!scopes.has(scope)&&privateDir(e.dir)&&path.dirname(e.dir)===sandboxRoot&&!roots.has(e.dir)&&Array.isArray(e.slots)&&e.slots.length>=2,'Invalid isolated tenant registry entry');
  const db=path.join(e.dir,'pos.sqlite');const databasePath=path.relative(sandboxRoot,db),dbPin=verifyFixtureDatabaseAcl({root:sandboxRoot,databasePath,serviceUid:process.getuid(),serviceGid:process.getgid()});const dirPin=statPath(e.dir);
  roots.add(e.dir);scopes.add(scope);const slots=new Map();
  for(const s of e.slots){
   check(id(s.key)&&!slots.has(s.key)&&Number.isSafeInteger(s.port)&&s.port>=1024&&s.port<=65535&&!ports.has(s.port)&&digest(s.schema),'Invalid or duplicate runtime slot');
   const artifact={...s.artifact,ownerUid:s.artifact?.ownerUid??process.getuid()};const generation=validateArtifact(artifact);ports.add(s.port);
   slots.set(s.key,{...s,artifact,generation,target:'http://127.0.0.1:'+s.port+'/v5-test/api'});
  }
  routes.set(e.key,{tenantId:e.tenantId,locationId:e.locationId,dir:e.dir,db,databasePath,dbPin,dirPin,slots,process:null,busy:false});
 }
 const route=key=>{const e=routes.get(key);check(e,'Unknown internal tenant key');return e;};
 const slot=(e,key)=>{const s=e.slots.get(key);check(s,'Unknown fixed runtime slot');return s;};
 const uid=process.getuid(),gid=process.getgid(),expectedNode=realpathSync(process.execPath),expectedNodeSha256=sha(expectedNode);
 const verifyDb=e=>{const proof=verifyFixtureDatabaseAcl({root:sandboxRoot,databasePath:e.databasePath,serviceUid:uid,serviceGid:gid});const now=statPath(e.dir);check(proof.inode===e.dbPin.inode&&now.dev===e.dirPin.dev&&now.ino===e.dirPin.ino,'Tenant database/directory identity changed');};
 const osOptions=(e,s)=>({root:sandboxRoot,databasePath:e.databasePath,port:s.port,serviceUid:uid,serviceGid:gid});
 const stopped=p=>p.child.exitCode!==null||p.child.signalCode!==null;
 async function terminate(e){
  const p=e.process;if(!p)return true;if(!p.child.pid)return false;
  if(!stopped(p)){
   if(!alive(p.identity,identity(p.child.pid)))return false;
   p.child.kill('SIGTERM');
   const deadline=Date.now()+stopMs;while(!stopped(p)&&Date.now()<deadline)await delay(20);
  }
  if(!stopped(p)||(p.child.pid&&alive(p.identity,identity(p.child.pid))))return false;
  verifyDb(e);requireFixtureQuiescence(osOptions(e,p.slot));e.process=null;return true;
 }
 return {
  // A different schema requires an independently approved migration/preflight.
  // This procedure never mutates the active DB or substitutes a candidate hash.
  async preflight(key,slotKey){const e=route(key),s=slot(e,slotKey);verifyDb(e);await validateArtifactAsync(s.artifact,s.generation,startMs);verifyDb(e);check(schemaFingerprint(e.db)===s.schema,'Active schema incompatible with candidate pin');return {target:s.target,candidate:s.artifact.commit,expectedSchema:s.schema};},
  target(key,slotKey){return slot(route(key),slotKey).target;},
  async start(key,slotKey,reservation){
   const e=route(key),s=slot(e,slotKey);check(!e.busy&&!e.process,'Previous managed child still registered');
   check(reservation&&Number.isSafeInteger(reservation.epoch)&&reservation.epoch>0&&typeof reservation.token==='string'&&/^[a-f0-9-]{36}$/.test(reservation.token),'Exact fence reservation required');
   e.busy=true;
   try{
    verifyDb(e);await validateArtifactAsync(s.artifact,s.generation,startMs);verifyDb(e);requireFixtureQuiescence(osOptions(e,s));check(schemaFingerprint(e.db)===s.schema,'Schema changed before managed spawn');
    const env={PATH:process.env.PATH,HOME:sandboxRoot,PORT:String(s.port),V5_DATA_DIR:e.dir,V5_API_PREFIX:'/v5-test/api',PLATFORM_TENANT_ID:e.tenantId,PLATFORM_LOCATION_ID:e.locationId,PLATFORM_AUTH_INTROSPECT_URL:authUrl,PLATFORM_AUTH_SERVICE_SECRET:authSecret,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',V5_GRACEFUL_DRAIN:'1',V5_DEMO_SEED:'0',V5_WRITER_FENCE:'1',V5_WRITER_EPOCH:String(reservation.epoch),V5_WRITER_TOKEN:reservation.token,V5_WRITER_CANDIDATE:s.artifact.commit};
    const child=spawn(process.execPath,['server.mjs'],{cwd:s.artifact.root,env,stdio:['ignore','ignore','ignore']});
    const p={child,identity:child.pid?identity(child.pid):null,target:s.target,slot:s};e.process=p;
    let spawnError=false;child.on('error',()=>{spawnError=true;});
    check(p.identity,'Managed child identity unavailable');
    const deadline=Date.now()+startMs;
    while(Date.now()<deadline&&!spawnError&&!stopped(p)&&alive(p.identity,identity(child.pid))){
     let ready=false;try{const r=await fetch(s.target+'/readyz',{redirect:'error',signal:AbortSignal.timeout(500)});ready=r.ok&&(await r.json()).ready===true;}catch{}
     if(ready&&alive(p.identity,identity(child.pid))){try{
      verifyDb(e);requireFixtureWriterProof({...osOptions(e,s),actor:p.identity,expectedNode,expectedNodeSha256,expectedCwd:s.artifact.root});
      await validateArtifactAsync(s.artifact,s.generation,startMs);verifyDb(e);
      requireFixtureWriterProof({...osOptions(e,s),actor:p.identity,expectedNode,expectedNodeSha256,expectedCwd:s.artifact.root});
      return true;
     }catch(error){await terminate(e);throw error;}}

     await delay(30);
    }
    // Do not claim a candidate route after an uncertain start; no fallback.
    await terminate(e);throw Error('Managed child readiness failed or timed out');
   }finally{e.busy=false;}
  },
  async stop(key){const e=route(key);check(!e.busy,'Managed lifecycle already running');e.busy=true;try{return await terminate(e)}finally{e.busy=false;}},
  state(key){const e=route(key),p=e.process;return p?{pid:p.child.pid,target:p.target,alive:!!p.child.pid&&alive(p.identity,identity(p.child.pid))}:null;}
 };
}
