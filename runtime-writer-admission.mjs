// Optional one-writer runtime admission. Default existing server startup remains unchanged.
// No path or token comes from an HTTP request. Supervisor must already have reserved this
// fixed, private tenant/location database and verified candidate artifact/preflight.
import {constants as sqlite} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {existsSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {openWriterFence} from './gateway/durable-writer-fence.mjs';
export function writerFenceConfig(env){
 const {V5_DATA_DIR:dir,PLATFORM_TENANT_ID:tenant,PLATFORM_LOCATION_ID:location}=env;
 if(!dir||!path.isAbsolute(dir)||realpathSync(dir)!==dir||![tenant,location].every(x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x)))throw Error('Writer fence requires fixed existing canonical tenant/location directory');
 const database=path.join(dir,'pos.sqlite');
 return {root:dir,database,metadata:database+'.writer-fence.sqlite',tenant:createHash('sha256').update(JSON.stringify([tenant,location])).digest('hex').slice(0,40)};
}
export function runtimeWriterAdmission(env=process.env){
 if(env.V5_WRITER_FENCE!=='1')return null;
 if(env.V5_GRACEFUL_DRAIN!=='1'||env.V5_DEMO_SEED==='1'||env.V5_BOOTSTRAP_PASSWORD||env.V5_INTELLIGENCE_AUTO_BRIEFING==='1')throw Error('Fenced startup requires graceful drain and pre-initialized schema; asynchronous intelligence worker is not admitted');
 const config=writerFenceConfig(env);
 if(!existsSync(config.metadata))throw Error('No existing writer reservation');
 const epoch=Number(env.V5_WRITER_EPOCH),token=env.V5_WRITER_TOKEN,candidate=env.V5_WRITER_CANDIDATE;
 if(!Number.isSafeInteger(epoch)||epoch<1||typeof token!=='string'||!(/^[a-f0-9-]{36}$/.test(token))||typeof candidate!=='string'||!(/^[a-f0-9]{40}$/.test(candidate)))throw Error('Writer reservation required');
 const f=openWriterFence(config),credential={epoch,token};
 try{f.claim({...credential,candidate});}catch(e){f.close();throw e;}
 return {
   open(fn){return f.openClaimed(credential,fn);},
   ready(){f.ready(credential);},
   allow(probe=false){return f.canServe(credential,probe);},
   worker(fn){return f.withWorker(credential,fn);}
 };
}

// Fenced runtime requires SQLite authorizer support. This is an independent
// guard against hidden/lazy schema writes; old default mode is unaffected.
export function sealRuntimeSchema(db){
 if(typeof db.setAuthorizer!=='function')throw Error('SQLite schema authorizer unavailable; fenced startup refused');
 const deny=new Set(Object.entries(sqlite).filter(([name])=>/^SQLITE_(CREATE_|DROP_|ALTER_TABLE$|ATTACH$|DETACH$|REINDEX$|ANALYZE$)/.test(name)).map(([,value])=>value));
 const readPragmaWithArg=new Set(['table_info','table_xinfo','index_list','index_info','index_xinfo','foreign_key_list','foreign_key_check','integrity_check','quick_check']);
 db.setAuthorizer((action,arg1,arg2)=>{
  if(deny.has(action))return sqlite.SQLITE_DENY;
  if(action===sqlite.SQLITE_PRAGMA&&(!readPragmaWithArg.has(String(arg1).toLowerCase())&&arg2!==null&&arg2!==undefined))return sqlite.SQLITE_DENY;
  if(action===sqlite.SQLITE_PRAGMA&&['writable_schema','wal_checkpoint','optimize','incremental_vacuum'].includes(String(arg1).toLowerCase()))return sqlite.SQLITE_DENY;
  if(action===sqlite.SQLITE_FUNCTION&&String(arg2).toLowerCase()==='load_extension')return sqlite.SQLITE_DENY;
  return sqlite.SQLITE_OK;
 });
}
