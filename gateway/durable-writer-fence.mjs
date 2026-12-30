// Durable, cooperative per-tenant writer admission foundation; not deployed.
// Metadata DB is distinct from business DB. Linux PID + start ticks + boot ID
// identify processes without assuming a reused PID is the original writer.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,statSync,fstatSync,constants,realpathSync,readdirSync,openSync,closeSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import path from 'node:path';
import {schemaFingerprintConnection} from '../schema-fingerprint.mjs';
import {installDailyCloseOwnerAuditGuards} from '../daily-close-owner.mjs';
import {STOCK_EXPAND_V1,readStockExpandApproval,installFixedStockExpansionV1,verifyDedicatedStockScope} from './stock-expand-v1.mjs';
import {verifyFixtureDatabaseAcl,requireFixtureWriterProof,requireFixtureQuiescence} from './protected-test-preflight.mjs';
const boot=()=>readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
export function identity(pid=process.pid){
 if(!Number.isSafeInteger(pid)||pid<1)throw Error('Invalid PID');
 try{const raw=readFileSync('/proc/'+pid+'/stat','utf8'),tail=raw.slice(raw.lastIndexOf(')')+2).split(' ');return {pid,boot:boot(),start:tail[19],zombie:tail[0]==='Z'};}
 catch(e){if(e.code==='ENOENT')return null;throw e;}
}
const same=(a,b)=>!!a&&!!b&&a.pid===b.pid&&a.boot===b.boot&&a.start===b.start;
const live=p=>{const current=p&&identity(p.pid);return same(p,current)&&!current.zombie;};
const fileId=p=>{const s=statSync(p,{bigint:true});if(!s.isFile())throw Error('Expected regular DB file');return String(s.dev)+':'+String(s.ino);};
const exactFile=(root,p)=>{const rp=realpathSync(p);if(!rp.startsWith(root+path.sep)||rp!==path.resolve(p))throw Error('DB must be canonical within the fixed admission root');return rp;};
const owns=(p,dbId)=>{if(!live(p))return false;const dir='/proc/'+p.pid+'/fd';for(const fd of readdirSync(dir)){try{if(fileId(dir+'/'+fd)===dbId)return true}catch(e){if(!['ENOENT','ENOTDIR'].includes(e.code)&&e.message!=='Expected regular DB file')throw e;}}return false;};
const die=m=>{throw Error(m)};
export function schemaFingerprint(file){const d=new DatabaseSync(file,{readOnly:true});try{return schemaFingerprintConnection(d)}finally{d.close()}}
export function openWriterFence({root,metadata,database,tenant}){
 root=realpathSync(root);database=exactFile(root,database);metadata=path.resolve(metadata);
 if(!metadata.startsWith(root+path.sep)||realpathSync(path.dirname(metadata))!==path.dirname(metadata)||metadata!==database+'.writer-fence.sqlite'||!/^[a-z0-9-]{1,40}$/.test(tenant))die('Invalid fixed tenant / metadata path');
 if(statSync(root).mode&0o077)die('Admission root must be private');
 // A metadata symlink or hardlink cannot redirect access to a business DB.
 try{closeSync(openSync(metadata,'wx',0o600));}catch(e){if(e.code!=='EEXIST')throw e;}
 if(exactFile(root,metadata)!==metadata||fileId(metadata)===fileId(database))die('Metadata must be distinct');const metaStat=statSync(metadata);if((metaStat.mode&0o077)||metaStat.uid!==process.getuid()||metaStat.nlink!==1)die('Metadata ownership/permissions not private');
 if(statSync(database).nlink!==1)die('Business DB hardlink aliases not supported');const dbId=fileId(database),me=identity(),d=new DatabaseSync(metadata);
 d.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS writer_fence(tenant TEXT PRIMARY KEY, database_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL) STRICT');
 d.prepare('INSERT OR IGNORE INTO writer_fence VALUES(?,?,?)').run(tenant,dbId,JSON.stringify({epoch:0,phase:'held',owner:null,actor:null,token:null,schema:null,candidate:null,reason:'bootstrap'}));
 const read=()=>{const row=d.prepare('SELECT * FROM writer_fence WHERE tenant=?').get(tenant);if(!row||row.database_id!==dbId||fileId(database)!==dbId)die('Business database identity changed; operator review required');return JSON.parse(row.state)};
 const tx=fn=>{d.exec('BEGIN IMMEDIATE');try{const state=read(),out=fn(state);d.prepare('UPDATE writer_fence SET state=? WHERE tenant=?').run(JSON.stringify(state),tenant);d.exec('COMMIT');return out;}catch(e){d.exec('ROLLBACK');throw e;}};
 const own=s=>{if(!same(s.owner,me))die('Supervisor identity not current');};
 const actor=(s,epoch,token)=>{if(s.epoch!==epoch||s.token!==token||!same(s.actor,me)||!live(s.owner))die('Stale writer/worker generation');};
 const phase=(s,p)=>{if(s.phase!==p)die('Expected '+p+' phase');};
 const snapshot=()=>{const s=read();return {...s,token:undefined};};
 return {
  snapshot,
  // Never auto-resume an uncertain route on supervisor process replacement.
  acquire(){return tx(s=>{if(s.owner&&live(s.owner)&&!same(s.owner,me))die('Another live supervisor owns tenant');if(!same(s.owner,me)){s.owner=me;s.phase='held';s.reason='supervisor acquisition requires explicit review';}return s.epoch;});},
  // Called only after owner intentionally reviews state and proves tracked old writer exited.
  reserve({candidate,expectedSchema}){return tx(s=>{own(s);phase(s,'held');if(s.actor&&live(s.actor))die('Previous writer is still alive');if(s.migration?.state==='prepared'||s.stockExpansion?.state==='prepared')die('Protected migration recovery required');if(s.legacyAdoption&&s.stockExpansion?.state!=='complete')die('Initial legacy adoption requires completed protected stock expansion');if(s.stockExpansion?.state==='complete'&&(![STOCK_EXPAND_V1.candidate,STOCK_EXPAND_V1.fallback].includes(candidate)||expectedSchema!==STOCK_EXPAND_V1.after))die('Stock expansion requires the exact semantic candidate or compatible fallback');if(typeof candidate!=='string'||!/^[0-9a-f]{40}$/.test(candidate)||typeof expectedSchema!=='string'||!/^[0-9a-f]{64}$/.test(expectedSchema))die('Invalid candidate/schema pin');if(schemaFingerprint(database)!==expectedSchema)die('Business schema incompatible');s.epoch++;s.actor=null;s.token=randomUUID();s.candidate=candidate;s.schema=expectedSchema;s.phase='starting';s.reason='intent durable; child must claim before opening database';return {epoch:s.epoch,token:s.token};});},
  // Child calls before DB or workers open. Reservation cannot be reused.
  claim({epoch,token,candidate}){return tx(s=>{phase(s,'starting');if(s.epoch!==epoch||s.token!==token||s.candidate!==candidate||s.actor||!live(s.owner)||schemaFingerprint(database)!==s.schema)die('Invalid or already claimed writer admission');s.actor=me;s.reason='child claimed; awaiting readiness';});},
  openClaimed({epoch,token},fn){return tx(s=>{actor(s,epoch,token);phase(s,'starting');if(schemaFingerprint(database)!==s.schema)die('Business schema incompatible');return fn();});},
  // Ready probes are not business request admission. New traffic requires active.
  canServe({epoch,token},probe=false){try{const s=read();actor(s,epoch,token);return (s.phase==='active'||(probe&&s.phase==='ready'))&&owns(me,dbId)&&schemaFingerprint(database)===s.schema;}catch{return false;}},
  ready({epoch,token}){return tx(s=>{actor(s,epoch,token);phase(s,'starting');if(!owns(me,dbId)||schemaFingerprint(database)!==s.schema)die('Writer does not own pinned DB or schema changed');s.phase='ready';s.reason='child database ownership and schema verified';});},
  activate({epoch}){return tx(s=>{own(s);phase(s,'ready');if(s.epoch!==epoch||!live(s.actor)||!owns(s.actor,dbId)||schemaFingerprint(database)!==s.schema)die('Readiness/ownership no longer valid');s.phase='active';s.reason='route may admit work';});},
  // Routing callers must revalidate authority, not rely on a cached snapshot.
  canAdmit({epoch}){const s=read();return s.phase==='active'&&s.epoch===epoch&&same(s.owner,me)&&live(s.owner)&&live(s.actor)&&owns(s.actor,dbId)&&schemaFingerprint(database)===s.schema;},
  beginDrain({epoch}){return tx(s=>{own(s);phase(s,'active');if(s.epoch!==epoch)die('Stale drain epoch');s.phase='draining';s.reason='new worker admission blocked; drain and stop process';});},
  confirmStopped({epoch}){return tx(s=>{own(s);if(s.legacyAdoption?.state==='recorded')die('Initial legacy adoption requires exclusive exit proof');if(!['draining','held','starting','ready'].includes(s.phase)||s.epoch!==epoch)die('No matching stop intent');if(s.actor&&live(s.actor))die('Writer exit not verified');s.phase='held';s.token=null;s.reason='tracked writer exited; explicit reserve required';});},

  // Initial adoption is deliberately disposable-only. The old POS cannot
  // claim a cooperative fence, so record its actual OS writer before exit.
  // This never signals a process or creates a production approval.
  beginLegacyStockAdoptionV1({tenantId,location,actor:observed,port,expectedCwd}){
   const spec=STOCK_EXPAND_V1;
   if(![tenantId,location].every(x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x))||createHash('sha256').update(JSON.stringify([tenantId,location])).digest('hex').slice(0,40)!==tenant)die('Exact initial tenant/location must match fence');
   const acl=verifyFixtureDatabaseAcl({root,databasePath:path.relative(root,database),serviceUid:process.getuid(),serviceGid:process.getgid()});
   if(acl.inode!==dbId||!observed||!live(observed)||typeof expectedCwd!=='string'||!path.isAbsolute(expectedCwd)||realpathSync(expectedCwd)!==expectedCwd)die('Exact live old actor and canonical runtime required');
   // Fixed retained fcdd entry/marker pins; no arbitrary executable or source.
   const verifyFile=(name,expected)=>{const file=path.join(expectedCwd,name),descriptor=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const st=fstatSync(descriptor,{bigint:true});if(!st.isFile()||st.nlink!==1n||st.uid!==0n||(st.mode&0o022n)||fileId(file)!==String(st.dev)+':'+String(st.ino)||createHash('sha256').update(readFileSync(descriptor)).digest('hex')!==expected)die('Exact retained old source pin required');const after=fstatSync(descriptor,{bigint:true});if(after.ino!==st.ino||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs)die('Old source changed during verification');}finally{closeSync(descriptor);}};
   verifyFile('server.mjs','e27493576f440586671191842e05efea7c7008e88d9a7610c7a7891e17a7462f');
   verifyFile('CUSTOMLI_V5_SOURCE_COMMIT','28f19b4c577e4a39b78927548a28fcb194f6d45b50294648e86c0f3ee1fd9860');
   for(let ancestor=expectedCwd;;ancestor=path.dirname(ancestor)){const st=statSync(ancestor);if(!st.isDirectory()||st.uid!==0||((st.mode&0o022)&&!(st.mode&0o1000))||realpathSync(ancestor)!==ancestor)die('Old runtime ancestor unsafe');if(path.dirname(ancestor)===ancestor)break;}
   const expectedNode=realpathSync(process.execPath),nodeHash=createHash('sha256').update(readFileSync(expectedNode)).digest('hex');
   return tx(s=>{
    own(s);phase(s,'held');
    if(s.epoch!==0||s.actor||s.token!==null||s.candidate||s.legacyAdoption||s.stockExpansion||s.migration)die('Legacy adoption requires fresh never-used fence');
    const business=new DatabaseSync(database,{readOnly:true});
    try{verifyDedicatedStockScope(business,tenantId,location);if(schemaFingerprintConnection(business)!==spec.before)die('Initial old stock schema differs');}finally{business.close();}
    const proof=requireFixtureWriterProof({root,databasePath:path.relative(root,database),port,actor:observed,serviceUid:process.getuid(),serviceGid:process.getgid(),expectedNode,expectedNodeSha256:nodeHash,expectedCwd});
    const current=identity(observed.pid);if(!same(observed,current)||current.zombie||fileId(database)!==dbId)die('Initial old actor or database identity changed');
    s.epoch=1;s.actor=current;s.candidate=spec.old;s.schema=spec.before;s.phase='draining';s.reason='initial legacy writer recorded; explicit exclusive exit proof required';
    s.legacyAdoption={state:'recorded',tenantId,location,actor:s.actor,port,proof,recordedEpoch:1};
    return {epoch:s.epoch,actor:s.actor};
   });
  },
  confirmLegacyStockAdoptionStoppedV1({epoch}){
   return tx(s=>{
    own(s);phase(s,'draining');
    if(!s.legacyAdoption||s.legacyAdoption.state!=='recorded'||epoch!==1||s.epoch!==epoch||!same(s.actor,s.legacyAdoption.actor)||live(s.actor))die('Initial legacy writer must be tracked and actually exited');
    const acl=verifyFixtureDatabaseAcl({root,databasePath:path.relative(root,database),serviceUid:process.getuid(),serviceGid:process.getgid()});
    if(acl.inode!==dbId)die('Initial legacy database identity changed');
    const proof=requireFixtureQuiescence({root,databasePath:path.relative(root,database),port:s.legacyAdoption.port});
    const db=new DatabaseSync(database,{readOnly:true});try{verifyDedicatedStockScope(db,s.legacyAdoption.tenantId,s.legacyAdoption.location);if(schemaFingerprintConnection(db)!==STOCK_EXPAND_V1.before)die('Initial old stock schema changed before exit');}finally{db.close();}
    s.phase='held';s.token=null;s.reason='tracked writer exited; explicit reserve required';s.legacyAdoption={...s.legacyAdoption,state:'exited',exitProof:proof,exitedEpoch:epoch};return {epoch,actor:s.actor};
   });
  },
  // Sole fixed audit-guard migration, never an arbitrary callback/script/path.
  // A crash after business commit and before metadata commit is recoverable only
  // by explicitly reapplying the identical prepared plan while still held.
  installDailyCloseOwnerAuditMigration({expectedBefore,expectedAfter}){
   const migrationId='daily-close-owner-audit-guards-v1';
   if(typeof expectedBefore!=='string'||typeof expectedAfter!=='string'||!(/^[0-9a-f]{64}$/.test(expectedBefore))||!(/^[0-9a-f]{64}$/.test(expectedAfter))||expectedBefore===expectedAfter)die('Exact before and additive after schema pins required');
   const quiescent=s=>{own(s);phase(s,'held');if(!s.actor||live(s.actor)||s.token!==null||s.reason!=='tracked writer exited; explicit reserve required')die('Explicit verified writer exit required for migration');if(s.stockExpansion||s.legacyAdoption)die('Stock expansion intent requires separate reviewed migration contract');};
   tx(s=>{
    quiescent(s);
    if(s.migration&&(s.migration.id!==migrationId||s.migration.before!==expectedBefore||s.migration.after!==expectedAfter))die('Different migration intent already recorded');
    const current=schemaFingerprint(database);
    if(!s.migration){if(current!==expectedBefore)die('Before-schema pin mismatch');s.migration={id:migrationId,before:expectedBefore,after:expectedAfter,state:'prepared',epoch:s.epoch};}
    else if(![expectedBefore,expectedAfter].includes(current))die('Migration recovery schema mismatch');
   });
   return tx(s=>{
    quiescent(s);const current=schemaFingerprint(database);
    if(![expectedBefore,expectedAfter].includes(current))die('Migration schema changed after preparation');
    const business=new DatabaseSync(database,{readOnly:false});
    try{
     business.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON');
     const result=installDailyCloseOwnerAuditGuards(business,{expectedBefore:current,expectedAfter});
     if(schemaFingerprintConnection(business)!==expectedAfter)die('Migration after-schema verification failed');
     s.migration={...s.migration,state:'complete',completedEpoch:s.epoch};
     return {...result,schema:expectedAfter};
    }finally{business.close();}
   });
  },
  // Fixed stock expansion held transaction. No caller-chosen DB, SQL, schema or runtime.
  // Approval scope uses the actual metadata row, DB device/inode and tracked actor.
  // A prepared intent consumes approval durably before any DB change. Any crash or exception
  // leaves the tenant held and requires separate operator recovery; never automatic reapply.
  installStockExpansionV1({tenantId,location}){
   const spec=STOCK_EXPAND_V1;
   if(![tenantId,location].every(x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x))||createHash('sha256').update(JSON.stringify([tenantId,location])).digest('hex').slice(0,40)!==tenant)die('Actual tenant/location must match durable scope key');
   const validatePath=()=>{const ownRoot=statSync(root);if(ownRoot.uid!==process.getuid()||(ownRoot.mode&0o077)||realpathSync(path.dirname(database))!==path.dirname(database))die('Private canonical tenant database root required');for(let parent=path.dirname(root);;parent=path.dirname(parent)){const st=statSync(parent);if(realpathSync(parent)!==parent||st.uid!==0||((st.mode&0o022)&&!(st.mode&0o1000)))die('Root-owned protected database ancestor required');if(path.dirname(parent)===parent)break;}};
   validatePath();
   const matchingFds=()=>new Set(readdirSync('/proc/self/fd').filter(fd=>{try{return fileId('/proc/self/fd/'+fd)===dbId}catch(e){if(!['ENOENT','ENOTDIR'].includes(e.code)&&e.message!=='Expected regular DB file')throw e;return false;}}));
   const withPinnedDb=(readOnly,fn)=>{
    validatePath();const fd=openSync(database,constants.O_RDONLY|constants.O_NOFOLLOW);let business;
    try{const st=fstatSync(fd,{bigint:true});if(!st.isFile()||st.nlink!==1n||String(st.dev)+':'+String(st.ino)!==dbId||fileId(database)!==dbId)die('Pinned database descriptor mismatch');const prior=matchingFds();
     business=new DatabaseSync(database,{readOnly});const main=business.prepare('PRAGMA database_list').all().find(x=>x.name==='main');if(!main||main.file!==database||fileId(main.file)!==dbId||![...matchingFds()].some(fd=>!prior.has(fd)))die('SQLite connection not bound to pinned database descriptor');
     verifyDedicatedStockScope(business,tenantId,location);const result=fn(business);if(fileId(database)!==dbId)die('Pinned database descriptor changed');return result;
    }finally{if(business)business.close();closeSync(fd)}
   };
   const quiescent=s=>{own(s);phase(s,'held');if(!s.actor||live(s.actor)||s.token!==null||s.reason!=='tracked writer exited; explicit reserve required')die('Explicit verified writer exit required for stock migration');if(s.migration?.state==='prepared')die('Prior protected migration recovery required');};
   const request=s=>({tenant:tenantId,location,scopeKey:tenant,databaseId:dbId,epoch:s.epoch,old:spec.old,candidate:spec.candidate,fallback:spec.fallback,before:spec.before,after:spec.after});
   const recorded=tx(s=>{
    quiescent(s);if(s.stockExpansion)die('Stock expansion already consumed or recovery held');
    if(s.candidate!==spec.old||s.schema!==spec.before||schemaFingerprint(database)!==spec.before)die('Exact tracked old stock schema and actor required');
    const scope=request(s),proof=readStockExpandApproval(scope,s);withPinnedDb(true,()=>true);
    s.stockExpansion={state:'prepared',scope,approvalSha256:proof.approvalSha256,evidence:proof,preparedEpoch:s.epoch};
    return s.stockExpansion;
   });
   return tx(s=>{
    quiescent(s);
    if(s.stockExpansion?.state!=='prepared'||s.stockExpansion.approvalSha256!==recorded.approvalSha256||s.epoch!==recorded.preparedEpoch)die('Stock expansion intent changed');
    const scope=request(s),proof=readStockExpandApproval(scope,s);
    if(proof.approvalSha256!==recorded.approvalSha256||JSON.stringify(scope)!==JSON.stringify(recorded.scope)||schemaFingerprint(database)!==spec.before)die('Stock expansion approval or before-schema changed after consumption');
    return withPinnedDb(false,business=>{
     business.exec('PRAGMA foreign_keys=ON');
     const result=installFixedStockExpansionV1(business);
     if(schemaFingerprintConnection(business)!==spec.after||fileId(database)!==dbId)die('Stock expansion after-schema or descriptor changed');
     s.stockExpansion={...s.stockExpansion,state:'complete',completedEpoch:s.epoch};s.schema=spec.after;
     return {...result,approvalSha256:proof.approvalSha256};
    });
   });
  },
  // Synchronous cooperative work admission: metadata transaction serializes
  // with drain intent. No async work, arbitrary retries or cross-process callbacks.
  withWorker({epoch,token},fn){return tx(s=>{phase(s,'active');actor(s,epoch,token);if(!owns(me,dbId)||schemaFingerprint(database)!==s.schema)die('Writer lost DB ownership or schema admission');if(typeof fn!=='function'||fn.constructor.name==='AsyncFunction')die('Only synchronous worker operation');const result=fn();if(result&&typeof result.then==='function')die('Asynchronous worker not supported');return result;});},
  close(){d.close()}
 };
}
