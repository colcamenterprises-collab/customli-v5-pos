// Protected Test *design and evidence* only. No live/Test paths or process signalling.
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {createHash} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';
import {identity,schemaFingerprint} from './durable-writer-fence.mjs';
const fail=m=>{throw Error(m)};
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const commit=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const digest=b=>createHash('sha256').update(b).digest('hex');
const keys=(o,k)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===k.length&&k.every(x=>Object.hasOwn(o,x));
const rel=p=>typeof p==='string'&&p.length>0&&p.length<=350&&!path.isAbsolute(p)&&p.split('/').every(x=>x&&x!=='.'&&x!=='..'&&!/[\\\u0000-\u001f]/.test(x));
const fileId=p=>{const s=fs.statSync(p,{bigint:true});return String(s.dev)+':'+String(s.ino)};
const same=(a,b)=>!!a&&!!b&&a.pid===b.pid&&a.boot===b.boot&&a.start===b.start&&!b.zombie;
const transient=e=>['ENOENT','ESRCH','ENOTDIR'].includes(e?.code);
function rootCheck(root){
 if(process.platform!=='linux'||typeof root!=='string'||!path.isAbsolute(root)||fs.realpathSync(root)!==root||!root.startsWith(path.join(os.tmpdir(),'v5-protected-test-fixture-'))||!fs.lstatSync(root).isDirectory()||fs.statSync(root).uid!==process.getuid()||(fs.statSync(root).mode&0o077))fail('Private disposable Test fixture only.');
 return root;
}
function inside(root,relative,kind){
 if(!rel(relative))fail('Fixed relative fixture path required.');
 const p=path.join(root,relative);if(fs.realpathSync(p)!==p||!p.startsWith(root+path.sep))fail('Noncanonical fixture path.');
 const st=fs.lstatSync(p);if(st.isSymbolicLink()||(kind==='file'&&(!st.isFile()||st.nlink!==1))||(kind==='dir'&&!st.isDirectory()))fail('Unexpected fixture file type.');
 return p;
}
function hashFile(file){const h=createHash('sha256'),fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const b=Buffer.alloc(65536);for(let n;(n=fs.readSync(fd,b,0,b.length,null));)h.update(b.subarray(0,n));return h.digest('hex')}finally{fs.closeSync(fd)}}
function parsePinned(bytes,expected){if(!Buffer.isBuffer(bytes)||bytes.length>16*1024*1024||!sha(expected)||digest(bytes)!==expected)fail('Root-reviewed exact manifest pin required.');try{return JSON.parse(bytes.toString('utf8'))}catch{fail('Invalid pinned manifest.')}}
export function verifyCompleteFixtureArtifact({root,artifactPath,manifestBytes,manifestSha256,artifactOwnerUid,serviceUid}){
 rootCheck(root);const base=inside(root,artifactPath,'dir'),doc=parsePinned(manifestBytes,manifestSha256);
 if(!keys(doc,['schema','commit','entries'])||doc.schema!==1||!commit(doc.commit)||!Array.isArray(doc.entries)||!doc.entries.length||doc.entries.length>100000||!Number.isSafeInteger(artifactOwnerUid)||!Number.isSafeInteger(serviceUid))fail('Complete exact runtime and dependency manifest required.');
 const entries=new Map();
 for(const r of doc.entries){if(!keys(r,['path','sha256','size','mode'])||!rel(r.path)||!sha(r.sha256)||!Number.isSafeInteger(r.size)||r.size<0||!Number.isSafeInteger(r.mode)||r.mode<0||r.mode>0o777||entries.has(r.path))fail('Invalid complete artifact record.');entries.set(r.path,r);}
 for(let ancestor=path.dirname(base);ancestor!==root;ancestor=path.dirname(ancestor)){const a=fs.lstatSync(ancestor);if(!a.isDirectory()||a.uid!==artifactOwnerUid||(a.mode&0o022)||fs.realpathSync(ancestor)!==ancestor)fail('Artifact ancestor ownership or mode unsafe.');}
 let count=0,bytes=0;
 function walk(dir){
  const ds=fs.lstatSync(dir);if(!ds.isDirectory()||ds.uid!==artifactOwnerUid||(ds.mode&0o022)||fs.realpathSync(dir)!==dir)fail('Artifact directory ownership or mode unsafe.');
  for(const name of fs.readdirSync(dir)){const p=path.join(dir,name),st=fs.lstatSync(p),relative=path.relative(base,p);if(fs.realpathSync(p)!==p||st.isSymbolicLink())fail('Artifact symlink is not admitted.');
   if(st.isDirectory()){walk(p);continue}
   if(!st.isFile()||st.nlink!==1||st.uid!==artifactOwnerUid||(st.mode&0o022)||!entries.has(relative))fail('Undeclared or mutable artifact file.');
   const e=entries.get(relative);if(st.size!==e.size||(st.mode&0o777)!==e.mode||hashFile(p)!==e.sha256)fail('Artifact content/mode hash mismatch.');
   entries.delete(relative);count++;bytes+=st.size;if(count>100000||bytes>4*1024*1024*1024)fail('Artifact validation bound exceeded.');
  }
 }
 walk(base);if(entries.size)fail('Pinned artifact file missing.');
 return {commit:doc.commit,manifestSha256,fileCount:count,totalBytes:bytes,aclStatus:artifactOwnerUid!==serviceUid?'separate_owner_fixture':'same_uid_fixture_not_production_acl'};
}
export function verifyFixtureDatabaseAcl({root,databasePath,serviceUid,serviceGid}){
 rootCheck(root);const p=inside(root,databasePath,'file'),dir=path.dirname(p);
 for(const [f,d] of [[dir,true],[p,false]]){const s=fs.lstatSync(f);if(s.uid!==serviceUid||s.gid!==serviceGid||(s.mode&0o077)||(d?!s.isDirectory():!s.isFile()))fail('Private service-account database ownership required.');}
 return {path:p,inode:fileId(p),uid:serviceUid,gid:serviceGid};
}
function socketInodes(port){
 if(!Number.isSafeInteger(port)||port<1024||port>65535)fail('Fixed loopback port required.');
 const hex=port.toString(16).toUpperCase().padStart(4,'0'),found=[];
 for(const file of ['/proc/net/tcp','/proc/net/tcp6'])for(const line of fs.readFileSync(file,'utf8').trim().split('\n').slice(1)){const x=line.trim().split(/\s+/);if(x[3]!=='0A'||!x[1]?.endsWith(':'+hex))continue;if(file!=='/proc/net/tcp'||x[1]!=='0100007F:'+hex)fail('Unexpected non-loopback listener on reserved port.');found.push(x[9]);}
 return found;
}
function dbIds(p){const out=new Map();for(const suffix of ['', '-wal','-shm']){const f=p+suffix;try{const s=fs.lstatSync(f);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||fs.realpathSync(f)!==f)fail('Database sidecar identity unsafe.');out.set(fileId(f),suffix||'db')}catch(e){if(e.code!=='ENOENT')throw e}}if(!out.size)fail('Database inode unavailable.');return out}
function processAccount(pid){const s=fs.readFileSync('/proc/'+pid+'/status','utf8'),u=/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(s),g=/^Gid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(s);if(!u||!g)fail('Process account proof unavailable.');return {uids:u.slice(1).map(Number),gids:g.slice(1).map(Number)}}
export function inspectFixtureFileAndSocketOwners({root,databasePath,port=null}){
 rootCheck(root);const p=inside(root,databasePath,'file'),before=dbIds(p),listen=port===null?[]:socketInodes(port),dbOwners=new Map(),socketOwners=new Set();let inaccessible=0;
 for(const entry of fs.readdirSync('/proc')){if(!/^\d+$/.test(entry))continue;const pid=Number(entry),dir='/proc/'+pid+'/fd';let fds;
  try{fds=fs.readdirSync(dir)}catch(e){if(!transient(e))inaccessible++;continue}
  for(const fd of fds){const file=dir+'/'+fd;try{
   const st=fs.statSync(file,{bigint:true}),match=before.get(String(st.dev)+':'+String(st.ino));
   if(match!==undefined){const info=fs.readFileSync('/proc/'+pid+'/fdinfo/'+fd,'utf8'),flags=/^flags:\s+([0-7]+)/m.exec(info);if(!flags){inaccessible++;continue}const writable=(parseInt(flags[1],8)&3)!==0,owner=dbOwners.get(pid)||{pid,files:new Set(),writable:false};owner.files.add(match);owner.writable||=writable;dbOwners.set(pid,owner);}
   if(listen.length){const link=fs.readlinkSync(file),m=/^socket:\[(\d+)\]$/.exec(link);if(m&&listen.includes(m[1]))socketOwners.add(pid)}
  }catch(e){if(!transient(e))inaccessible++}}
 }
 const after=dbIds(p),afterListen=port===null?[]:socketInodes(port),stable=JSON.stringify([...before])===JSON.stringify([...after])&&JSON.stringify(listen)===JSON.stringify(afterListen);
 return {complete:inaccessible===0&&stable,inaccessible,stable,dbOwners:[...dbOwners.values()].map(x=>({...x,files:[...x.files].sort()})),socketOwners:[...socketOwners],listenerCount:listen.length};
}
export function requireFixtureQuiescence(options){
 const p=inspectFixtureFileAndSocketOwners(options);if(!p.complete||p.dbOwners.length||options.port!==null&&options.port!==undefined&&(p.listenerCount||p.socketOwners.length))fail('Quiescent database/slot topology not proven; keep route held.');return {status:'quiescent',evidence:p};
}
export function requireFixtureWriterProof({root,databasePath,port,actor,serviceUid,serviceGid,expectedNode,expectedNodeSha256,expectedCwd}){
 rootCheck(root);if(!same(actor,identity(actor.pid)))fail('Tracked process identity unavailable.');
 const a=processAccount(actor.pid);if(a.uids.some(u=>u!==serviceUid)||a.gids.some(g=>g!==serviceGid))fail('Writer OS account mismatch.');
 const exe=fs.realpathSync('/proc/'+actor.pid+'/exe'),cwd=fs.realpathSync('/proc/'+actor.pid+'/cwd');
 if(exe!==expectedNode||!sha(expectedNodeSha256)||hashFile(exe)!==expectedNodeSha256||cwd!==expectedCwd)fail('Writer executable or workdir mismatch.');
 const argv=fs.readFileSync('/proc/'+actor.pid+'/cmdline','utf8').split('\0').filter(Boolean);if(argv.length!==2||fs.realpathSync(argv[0])!==expectedNode||argv[1]!=='server.mjs')fail('Writer command identity mismatch.');
 const observed=inspectFixtureFileAndSocketOwners({root,databasePath,port});
 if(!observed.complete||observed.dbOwners.length!==1||observed.dbOwners[0].pid!==actor.pid||!observed.dbOwners[0].writable||observed.listenerCount!==1||observed.socketOwners.length!==1||observed.socketOwners[0]!==actor.pid||!same(actor,identity(actor.pid)))fail('Exclusive database and loopback listener owner not proven.');
 return {status:'point_in_time_exclusive',pid:actor.pid,uid:serviceUid,gid:serviceGid,dbFiles:observed.dbOwners[0].files,listenerPort:port};
}
export function validatePinnedFixtureHandoffPlan({root,registryBytes,registrySha256,databasePath,candidatePreflightPath,fallbackPreflightPath,expectedTenant,expectedLocation}){
 rootCheck(root);const d=parsePinned(registryBytes,registrySha256);
 if(!keys(d,['schema','environment','tenantId','locationId','databasePath','candidatePreflightPath','fallbackPreflightPath','currentCommit','candidateCommit','fallbackCommit','migration','beforeSchema','afterSchema','fallbackSchema','workerContract'])||d.schema!==1||d.environment!=='disposable-test-only'||!id(d.tenantId)||!id(d.locationId)||d.tenantId!==expectedTenant||d.locationId!==expectedLocation||d.databasePath!==databasePath||d.candidatePreflightPath!==candidatePreflightPath||d.fallbackPreflightPath!==fallbackPreflightPath||![d.currentCommit,d.candidateCommit,d.fallbackCommit].every(commit)||![d.beforeSchema,d.afterSchema,d.fallbackSchema].every(sha)||d.workerContract!=='external-workers-absent-in-disposable-fixture')fail('Exact reviewed fixture registry required.');
 const current=inside(root,databasePath,'file'),candidate=inside(root,candidatePreflightPath,'file'),fallback=inside(root,fallbackPreflightPath,'file');if(new Set([fileId(current),fileId(candidate),fileId(fallback)]).size!==3)fail('Separate preflight databases required.');
 if(!['none','daily-close-owner-audit-guards-v1'].includes(d.migration)||d.migration==='none'&&d.beforeSchema!==d.afterSchema||d.migration!=='none'&&d.beforeSchema===d.afterSchema||d.fallbackSchema!==d.afterSchema)fail('Only exact same schema or fixed reviewed additive migration with compatible fallback allowed.');
 if(schemaFingerprint(current)!==d.beforeSchema||schemaFingerprint(candidate)!==d.afterSchema||schemaFingerprint(fallback)!==d.fallbackSchema)fail('Current/candidate/fallback schema proof mismatch.');
 return {status:'schema_preflight_verified',registrySha256,migration:d.migration,beforeSchema:d.beforeSchema,afterSchema:d.afterSchema,fallbackSchema:d.fallbackSchema,realTestActivation:false};
}

export function inspectFixtureWorkerLeaseProof({root,databasePath,clock=Date.now}){
 rootCheck(root);const p=inside(root,databasePath,'file'),db=new DatabaseSync(p,{readOnly:true});try{
  const tables=['kitchen_fenced_payloads','kitchen_fenced_attempts'],present=tables.filter(t=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
  if(!present.length)return {status:'worker_schema_not_installed_fixture_only',unexpiredClaims:0,expiredUnresolvedClaims:0};
  if(present.length!==tables.length)fail('Fenced worker schema incomplete.');
  const now=clock();if(!Number.isSafeInteger(now)||now<0)fail('Invalid worker proof timestamp.');
  const cols=new Set(db.prepare('PRAGMA table_info(kitchen_fenced_attempts)').all().map(x=>x.name));if(!['claim_id','outbox_id','epoch','attempt_no','claimed_ms','expires_ms','outcome'].every(x=>cols.has(x)))fail('Fenced worker attempt schema incomplete.');
  const invalid=db.prepare("SELECT 1 FROM kitchen_fenced_attempts WHERE typeof(claim_id)<>'text' OR typeof(outbox_id)<>'text' OR typeof(epoch)<>'integer' OR epoch<1 OR typeof(attempt_no)<>'integer' OR attempt_no<1 OR typeof(claimed_ms)<>'integer' OR typeof(expires_ms)<>'integer' OR expires_ms<=claimed_ms OR outcome NOT IN ('claimed','delivered','failed') LIMIT 1").get();if(invalid)fail('Worker claim evidence malformed.');
  const active=db.prepare("SELECT COUNT(*) n FROM kitchen_fenced_attempts WHERE outcome='claimed' AND expires_ms>?").get(now).n,expired=db.prepare("SELECT COUNT(*) n FROM kitchen_fenced_attempts WHERE outcome='claimed' AND expires_ms<=?").get(now).n;
  return {status:active?'unexpired_claims_hold':expired?'expired_claims_require_idempotent_recovery':'no_unresolved_worker_claims',unexpiredClaims:active,expiredUnresolvedClaims:expired};
 }finally{db.close()}
}
