// P0-14 fixed stock schema expansion contract. Source only, no active admission or installed registry.
// Only the protected held-state metadata transaction calls the approval and fixed primitive.
// Never call from a route. The root-owned registry is not installed by this source.
import {readFileSync, openSync, closeSync, fstatSync, constants, realpathSync, statSync, lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {schemaFingerprintConnection} from '../schema-fingerprint.mjs';
import {migrateDailyFormVisibility} from '../daily-form-visibility.mjs';
import {migrateNativePurchasingShortlistAudit} from '../native-purchasing-shortlist.mjs';
export const STOCK_EXPAND_V1=Object.freeze({
 id:'stock-expand-v1',
 before:'5fb0520718daaa5dd1874c0bf1c0d9bb67fba4b68c26331b2615e5be6718a2d0',
 after:'3654e6e3b1769e6297349250d147ca41e5eeeffe7ea68d6b70c9b6a9b1490128',
 old:'fcdd06d32dda4a024f506099240503794f526f1c',
 candidate:'b662aa67d97dfe45d04d8d7ed23ad9811230d861',
 fallback:'efe7ac6355f71e700003ecefffec9e05dc8af336'
});
const REGISTRY='/etc/customli-v5-release/stock-expand-v1-approvals.json';
const deny=m=>{throw Error(m)};
const sha=/^[a-f0-9]{64}$/;
const key=/^[a-z0-9_-]{1,128}$/i;
// Deliberately no override, no arbitrary SQL, no caller-chosen path.
function protectedDirectory(dir){
 if(realpathSync(dir)!==dir)deny('Canonical protected directory required');
 for(let p=dir;;p=path.dirname(p)){const st=lstatSync(p);if(!st.isDirectory()||st.uid!==0||((st.mode&0o022)&&!(st.mode&0o1000)))deny('Root-owned protected ancestor required');if(path.dirname(p)===p)break;}
 const st=statSync(dir,{bigint:true});if(st.mode&0o022n)deny('Immediate registry parent writable');return st;
}
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.mode===b.mode&&a.uid===b.uid&&a.nlink===b.nlink;
function readRootFile(file){
 const parent=path.dirname(file),dirBefore=protectedDirectory(parent);
 if(realpathSync(file)!==file)deny('Canonical root evidence file required');
 const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const st=fstatSync(fd,{bigint:true});if(!st.isFile()||st.uid!==0n||st.nlink!==1n||(st.mode&0o022n)||st.size>65536n)deny('Protected regular evidence file required');
  if(!sameFile(st,lstatSync(file,{bigint:true})))deny('Evidence path identity changed');
  const bytes=readFileSync(fd);const after=fstatSync(fd,{bigint:true});
  if(BigInt(bytes.length)!==st.size||!sameFile(st,after)||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs||after.size!==st.size||!sameFile(st,lstatSync(file,{bigint:true}))||!sameFile(dirBefore,protectedDirectory(parent)))deny('Protected evidence changed while reading');
  return bytes;
 }finally{closeSync(fd)}
}
function rootRegistry(){return JSON.parse(readRootFile(REGISTRY))}

const exact=(a,b)=>a===b;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const evidenceDir=path.join(path.dirname(REGISTRY),'stock-expand-v1-evidence');
// Explicit approval is bound to tenant/location, DB identity, held epoch and exact reviewed pair.
// Registry entry is a one-scope permit, not a role or a caller assertion. The actual protected
// supervisor must atomically reserve/consume it and serialize metadata and DB work before calling.
export function validateStockExpandApproval(registry,request,state){
 if(!registry||registry.version!==1||!Array.isArray(registry.approvals))deny('No approved stock expansion scope');
 if(!request||typeof request.scopeKey!=='string'||!/^[a-f0-9]{40}$/.test(request.scopeKey)||typeof request.tenant!=='string'||!key.test(request.tenant)||typeof request.location!=='string'||!key.test(request.location)||typeof request.databaseId!=='string'||!/^\d+:\d+$/.test(request.databaseId)||!Number.isSafeInteger(request.epoch)||request.epoch<1)deny('Exact tenant/location/database/epoch required');
 if(!state||state.phase!=='held'||state.reason!=='tracked writer exited; explicit reserve required'||state.epoch!==request.epoch||state.token!==null||!state.actor||!state.owner)deny('Explicit verified writer exit required');
 if(!exact(request.old,STOCK_EXPAND_V1.old)||!exact(request.candidate,STOCK_EXPAND_V1.candidate)||!exact(request.fallback,STOCK_EXPAND_V1.fallback)||!exact(request.before,STOCK_EXPAND_V1.before)||!exact(request.after,STOCK_EXPAND_V1.after))deny('Unknown schema or runtime pair');
 const entries=registry.approvals.filter(x=>x&&x.tenant===request.tenant&&x.location===request.location&&x.scopeKey===request.scopeKey&&x.databaseId===request.databaseId&&x.epoch===request.epoch);
 if(entries.length!==1)deny('Exactly one reviewed stock expansion approval required');
 const e=entries[0];
 if(e.status!=='approved'||e.old!==request.old||e.candidate!==request.candidate||e.fallback!==request.fallback||e.before!==request.before||e.after!==request.after||!sha.test(e.protectedEvidenceSha256)||!sha.test(e.routeFenceEvidenceSha256)||!sha.test(e.writerExitEvidenceSha256)||!sha.test(e.rollbackEvidenceSha256))deny('Protected exact approval/evidence required');
 if(e.oldConfigurationWritersFenced!==true||e.oldWorkerIngressFenced!==true||e.newFeatureScopesDisabled!==true||e.approvalConsumed!==false)deny('Legacy config and worker fencing plus disabled feature scopes required');
 if(!Number.isFinite(Date.parse(e.expiresAt))||Date.parse(e.expiresAt)<=Date.now())deny('Approval expired');
 return Object.freeze({protectedEvidenceSha256:e.protectedEvidenceSha256,routeFenceEvidenceSha256:e.routeFenceEvidenceSha256,writerExitEvidenceSha256:e.writerExitEvidenceSha256,rollbackEvidenceSha256:e.rollbackEvidenceSha256,approvalSha256:hash(JSON.stringify(e)),plan:STOCK_EXPAND_V1.id});
}
// Default deny currently: registry does not exist in deployed controller. Do not create it in QA.
function currentIdentity(pid){
 if(!Number.isSafeInteger(pid)||pid<1)deny('Invalid writer identity');
 try{const raw=readFileSync('/proc/'+pid+'/stat','utf8'),fields=raw.slice(raw.lastIndexOf(')')+2).split(' ');return {pid,boot:readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),start:fields[19],zombie:fields[0]==='Z'};}catch(e){if(e.code==='ENOENT')return null;throw e}
}
function sameProcess(a,b){return !!a&&!!b&&a.pid===b.pid&&a.boot===b.boot&&a.start===b.start}
// Root collector evidence is content-addressed; no unverified caller-supplied evidence paths.
function protectedEvidence(digest){
 if(!sha.test(digest))deny('Exact evidence digest required');
 const bytes=readRootFile(path.join(evidenceDir,digest+'.json'));if(hash(bytes)!==digest)deny('Protected evidence digest mismatch');return JSON.parse(bytes);
}
export function verifyStockExpandEvidence(kind,e,request,state){
 if(!e||e.version!==1||e.testOnly!==false||e.kind!==kind||e.issuer!=='customli-protected-release-controller-v1'||!e.scope)deny('Wrong evidence type');
 for(const field of ['tenant','location','scopeKey','databaseId','epoch','old','candidate','fallback','before','after'])if(e.scope[field]!==request[field])deny('Evidence scope mismatch');
 const age=Date.now()-Date.parse(e.observedAt);if(!Number.isFinite(age)||age<0||age>300000)deny('Stale evidence');
 if(kind==='protected-package'&&(!Number.isSafeInteger(e.runId)||e.runId<1||!Number.isSafeInteger(e.jobId)||e.jobId<1||e.conclusion!=='success'||e.exactPackageVerified!==true||!sha.test(e.artifactSha256)))deny('Protected actual package verification required');
 if(kind==='route-fence'&&(e.legacyIngressClosed!==true||e.oldConfigurationWritersFenced!==true||e.oldWorkerIngressFenced!==true||e.newFeatureScopesDisabled!==true||!Number.isSafeInteger(e.registryRevision)||e.registryRevision<1))deny('Actual old route and configuration fencing required');
 if(kind==='writer-exit'&&(e.verifiedExited!==true||!sameProcess(e.actor,state.actor)))deny('Actual tracked actor exit proof required');
 if(kind==='rollback'&&(e.actualRuntimeVerified!==true||e.fixedPathVerified!==true||e.preservedHistory!==true||e.noLostOrDuplicateOrders!==true||e.compatibleFallback!==STOCK_EXPAND_V1.fallback||e.legacyConfigWritesDenied!==true))deny('Actual semantic rollback proof required');
 if(!['protected-package','route-fence','writer-exit','rollback'].includes(kind))deny('Unknown evidence type');
 return true;
}
export function readStockExpandApproval(request,state){
 if(!state||!sameProcess(state.owner,currentIdentity(process.pid))||!state.actor)deny('Current supervisor identity and tracked prior actor required');
 const prior=currentIdentity(state.actor.pid);if(sameProcess(state.actor,prior)&&!prior.zombie)deny('Tracked old actor still alive');
 const approved=validateStockExpandApproval(rootRegistry(),request,state);
 for(const [kind,digest] of [['protected-package',approved.protectedEvidenceSha256],['route-fence',approved.routeFenceEvidenceSha256],['writer-exit',approved.writerExitEvidenceSha256],['rollback',approved.rollbackEvidenceSha256]])verifyStockExpandEvidence(kind,protectedEvidence(digest),request,state);
 return approved;
}
// Internal fixed migration primitive for the held durable metadata transaction and QA fixture.
// Never perform while a fenced actor is alive; the source-only primitive has no route or generic
// DDL authorization. Only exact old schema accepted. Exact after schema verified before commit.
// Recovering a prepared metadata intent after business commit is a supervisor operation.
// Verify the dedicated business scope on the actual open SQLite database. NULL legacy rows
// require the exact dedicated DB/route evidence above; foreign non-NULL rows always hold.
export function verifyDedicatedStockScope(db,tenant,location){
 const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x=>x.name);
 if(!tables.includes('orders')||!tables.includes('shifts'))deny('Expected operational database tables missing');
 const printLocations=tables.includes('print_location')?db.prepare('SELECT id FROM print_location').all():[];
 if(printLocations.length>1)deny('Multiple local print locations require dedicated database review');
 const printLocation=printLocations[0]?.id;
 const localPrintTables=new Set(['native_print_owner','native_auto_jobs','native_printers','print_policies','receipt_templates','receipt_template_versions','receipt_customer_selection','receipt_assets','printer_devices','printer_routes','print_batches','print_jobs','print_events','packing_rules','order_packing_snapshots','packing_verifications','print_source_events','print_kds_cursor']);
 for(const name of tables){
  if(!/^[a-zA-Z0-9_]+$/.test(name))deny('Unexpected operational table identifier');
  const columns=db.prepare('PRAGMA table_info("'+name+'")').all().map(x=>x.name);
  if(columns.includes('tenant_id')&&db.prepare('SELECT 1 FROM "'+name+'" WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(tenant))deny('Foreign tenant rows require dedicated database review: '+name);
  if(columns.includes('location_id')&&localPrintTables.has(name)){if(!printLocation&&db.prepare('SELECT 1 FROM "'+name+'" LIMIT 1').get())deny('Unbound local print location rows');if(printLocation&&db.prepare('SELECT 1 FROM "'+name+'" WHERE location_id IS NOT NULL AND location_id<>? LIMIT 1').get(printLocation))deny('Foreign local print location rows: '+name);}
  else if(columns.includes('tenant_id')&&columns.includes('location_id')&&db.prepare('SELECT 1 FROM "'+name+'" WHERE location_id IS NOT NULL AND location_id<>? LIMIT 1').get(location))deny('Foreign location rows require dedicated database review: '+name);
 }
 return true;
}
export function installFixedStockExpansionV1(db){
 const initial=schemaFingerprintConnection(db);
 if(initial!==STOCK_EXPAND_V1.before)deny('Exact stock expansion before-schema required');
 db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
 try{
  if(schemaFingerprintConnection(db)!==STOCK_EXPAND_V1.before)deny('Stock schema changed before expansion');
  db.exec('ALTER TABLE purchasing_categories ADD COLUMN tenant_id TEXT');
  migrateNativePurchasingShortlistAudit(db);
  migrateDailyFormVisibility(db);
  if(schemaFingerprintConnection(db)!==STOCK_EXPAND_V1.after)deny('Unexpected stock expansion after-schema');
  db.exec('COMMIT');
  return Object.freeze({plan:STOCK_EXPAND_V1.id,before:initial,after:STOCK_EXPAND_V1.after});
 }catch(e){db.exec('ROLLBACK');throw e}
}
