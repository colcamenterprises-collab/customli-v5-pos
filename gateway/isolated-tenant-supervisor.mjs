// Isolated POS process supervisor for pre-verified, disposable loopback registries.
// Not a production installer, public API, or replacement for controller admission.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,lstatSync,realpathSync,readdirSync} from 'node:fs';
import {readFile,lstat,realpath,readdir} from 'node:fs/promises';
import path from 'node:path';
import {identity,schemaFingerprint} from './durable-writer-fence.mjs';

const pin=x=>typeof x==='string'&&/^[0-9a-f]{40}$/.test(x);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
const digest=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const alive=(a,b)=>!!a&&!!b&&!b.zombie&&a.pid===b.pid&&a.start===b.start&&a.boot===b.boot;
const privateDir=p=>path.isAbsolute(p)&&realpathSync(p)===p&&lstatSync(p).isDirectory()&&lstatSync(p).uid===process.getuid()&&!(lstatSync(p).mode&0o077);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function bounded(work,ms,message){let timer;try{return await Promise.race([work(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),ms);})]);}finally{clearTimeout(timer);}}
const sha=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const check=(ok,msg)=>{if(!ok)throw Error(msg)};

// This verifies the complete runtime tree against a digest pinned by a separate
// trusted artifact verifier, excluding no files. No marker alone grants trust.
export function runtimeInventoryDigest(root){
 check(path.isAbsolute(root)&&realpathSync(root)===root&&lstatSync(root).isDirectory(),'Noncanonical runtime root');
 const lines=[];
 const walk=(p,rel='')=>{
  const s=lstatSync(p);check(!s.isSymbolicLink()&&!((s.mode)&0o022),'Untrusted writable or symbolic runtime entry');
  if(s.isDirectory()){
   lines.push(JSON.stringify([rel,'directory',s.mode&0o777]));
   for(const n of readdirSync(p).sort())walk(path.join(p,n),rel?rel+'/'+n:n);
  }else{
   check(s.isFile()&&s.nlink===1,'Untrusted runtime file type or alias');
   lines.push(JSON.stringify([rel,'file',s.mode&0o777,s.size,sha(p)]));
  }
 };
 walk(root);return createHash('sha256').update(lines.join('\n')+'\n').digest('hex');
}
// During live-loopback handoff the large artifact read must not monopolize the
// shared event loop: other tenants continue while this verification yields.
async function runtimeInventoryDigestAsync(root){
 check(path.isAbsolute(root)&&await realpath(root)===root&&(await lstat(root)).isDirectory(),'Noncanonical runtime root');
 const lines=[];
 async function walk(p,rel=''){
  const s=await lstat(p);check(!s.isSymbolicLink()&&!(s.mode&0o022),'Untrusted writable or symbolic runtime entry');
  if(s.isDirectory()){
   lines.push(JSON.stringify([rel,'directory',s.mode&0o777]));
   for(const n of (await readdir(p)).sort())await walk(path.join(p,n),rel?rel+'/'+n:n);
  }else{
   check(s.isFile()&&s.nlink===1,'Untrusted runtime file type or alias');
   lines.push(JSON.stringify([rel,'file',s.mode&0o777,s.size,createHash('sha256').update(await readFile(p)).digest('hex')]));
  }
 }
 await walk(root);return createHash('sha256').update(lines.join('\n')+'\n').digest('hex');
}
async function validateArtifactAsync(artifact){
 check(await runtimeInventoryDigestAsync(artifact.root)===artifact.inventory,'Runtime artifact bytes or modes differ');
 check((await readFile(path.join(artifact.root,'CUSTOMLI_V5_SOURCE_COMMIT'),'utf8')).trim()===artifact.commit,'Runtime source marker differs');
}
function validateArtifact(artifact){
 check(artifact&&pin(artifact.commit)&&digest(artifact.inventory)&&typeof artifact.root==='string','Verified artifact pin required');
 check(runtimeInventoryDigest(artifact.root)===artifact.inventory,'Runtime artifact bytes or modes differ');
 check(readFileSync(path.join(artifact.root,'CUSTOMLI_V5_SOURCE_COMMIT'),'utf8').trim()===artifact.commit,'Runtime source marker differs');
}
export function createIsolatedTenantSupervisor({sandboxRoot,auth,entries,startMs=15000,stopMs=15000}){
 check(privateDir(sandboxRoot)&&sandboxRoot.startsWith('/tmp/'),'Only private disposable /tmp supervisor roots admitted');
 const u=new URL(auth.url);check(u.protocol==='http:'&&u.hostname==='127.0.0.1'&&u.port&&u.pathname==='/api/auth/introspect'&&!u.search&&!u.hash&&!u.username&&!u.password&&typeof auth.secret==='string'&&auth.secret.length>0,'Pinned loopback identity service required');
 check(Number.isSafeInteger(startMs)&&startMs>=100&&startMs<=30000&&Number.isSafeInteger(stopMs)&&stopMs>=100&&stopMs<=30000,'Bounded process deadlines required');
 check(Array.isArray(entries)&&entries.length>0,'Fixed registry required');
 const authUrl=u.href,authSecret=auth.secret;
 const routes=new Map(),ports=new Set(),roots=new Set(),scopes=new Set();
 for(const e of entries){
  const scope=JSON.stringify([e.tenantId,e.locationId]);
  check(id(e.key)&&id(e.tenantId)&&id(e.locationId)&&!routes.has(e.key)&&!scopes.has(scope)&&privateDir(e.dir)&&path.dirname(e.dir)===sandboxRoot&&!roots.has(e.dir)&&Array.isArray(e.slots)&&e.slots.length>=2,'Invalid isolated tenant registry entry');
  const db=path.join(e.dir,'pos.sqlite');check(realpathSync(db)===db&&lstatSync(db).isFile()&&lstatSync(db).nlink===1,'Canonical initialized tenant DB required');
  roots.add(e.dir);scopes.add(scope);const slots=new Map();
  for(const s of e.slots){
   check(id(s.key)&&!slots.has(s.key)&&Number.isSafeInteger(s.port)&&s.port>=1024&&s.port<=65535&&!ports.has(s.port)&&digest(s.schema),'Invalid or duplicate runtime slot');
   validateArtifact(s.artifact);ports.add(s.port);
   slots.set(s.key,{...s,artifact:{...s.artifact},target:'http://127.0.0.1:'+s.port+'/v5-test/api'});
  }
  routes.set(e.key,{tenantId:e.tenantId,locationId:e.locationId,dir:e.dir,db,slots,process:null,busy:false});
 }
 const route=key=>{const e=routes.get(key);check(e,'Unknown internal tenant key');return e;};
 const slot=(e,key)=>{const s=e.slots.get(key);check(s,'Unknown fixed runtime slot');return s;};
 const stopped=p=>p.child.exitCode!==null||p.child.signalCode!==null;
 async function terminate(e){
  const p=e.process;if(!p)return true;if(!p.child.pid)return false;
  if(!stopped(p)){
   if(!alive(p.identity,identity(p.child.pid)))return false;
   p.child.kill('SIGTERM');
   const deadline=Date.now()+stopMs;while(!stopped(p)&&Date.now()<deadline)await delay(20);
  }
  if(!stopped(p)||(p.child.pid&&alive(p.identity,identity(p.child.pid))))return false;
  e.process=null;return true;
 }
 return {
  // A different schema requires an independently approved migration/preflight.
  // This procedure never mutates the active DB or substitutes a candidate hash.
  async preflight(key,slotKey){const e=route(key),s=slot(e,slotKey);await bounded(()=>validateArtifactAsync(s.artifact),startMs,'Artifact preflight deadline exceeded');check(schemaFingerprint(e.db)===s.schema,'Active schema incompatible with candidate pin');return {target:s.target,candidate:s.artifact.commit,expectedSchema:s.schema};},
  target(key,slotKey){return slot(route(key),slotKey).target;},
  async start(key,slotKey,reservation){
   const e=route(key),s=slot(e,slotKey);check(!e.busy&&!e.process,'Previous managed child still registered');
   check(reservation&&Number.isSafeInteger(reservation.epoch)&&reservation.epoch>0&&typeof reservation.token==='string'&&/^[a-f0-9-]{36}$/.test(reservation.token),'Exact fence reservation required');
   e.busy=true;
   try{
    await bounded(()=>validateArtifactAsync(s.artifact),startMs,'Artifact verification deadline exceeded');check(schemaFingerprint(e.db)===s.schema,'Schema changed before managed spawn');
    const env={PATH:process.env.PATH,HOME:sandboxRoot,PORT:String(s.port),V5_DATA_DIR:e.dir,V5_API_PREFIX:'/v5-test/api',PLATFORM_TENANT_ID:e.tenantId,PLATFORM_LOCATION_ID:e.locationId,PLATFORM_AUTH_INTROSPECT_URL:authUrl,PLATFORM_AUTH_SERVICE_SECRET:authSecret,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',V5_GRACEFUL_DRAIN:'1',V5_DEMO_SEED:'0',V5_WRITER_FENCE:'1',V5_WRITER_EPOCH:String(reservation.epoch),V5_WRITER_TOKEN:reservation.token,V5_WRITER_CANDIDATE:s.artifact.commit};
    const child=spawn(process.execPath,['server.mjs'],{cwd:s.artifact.root,env,stdio:['ignore','ignore','ignore']});
    const p={child,identity:child.pid?identity(child.pid):null,target:s.target};e.process=p;
    let spawnError=false;child.on('error',()=>{spawnError=true;});
    check(p.identity,'Managed child identity unavailable');
    const deadline=Date.now()+startMs;
    while(Date.now()<deadline&&!spawnError&&!stopped(p)&&alive(p.identity,identity(child.pid))){
     try{const r=await fetch(s.target+'/readyz',{redirect:'error',signal:AbortSignal.timeout(500)});if(r.ok&&(await r.json()).ready===true&&alive(p.identity,identity(child.pid)))return true;}catch{}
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
