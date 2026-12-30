// P0-14 fixed stock schema expansion contract. Source only, no active admission or installed registry.
// This module is NOT a supervisor. A future protected held-state metadata transaction must
// call it after old-route, old-writer and worker exit proof. Never call it directly from a route.
import {readFileSync, openSync, closeSync, fstatSync, constants, realpathSync, statSync} from 'node:fs';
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
function rootRegistry(){
 if(realpathSync(REGISTRY)!==REGISTRY)deny('Canonical root approval file required');
 const parent=statSync('/etc/customli-v5-release');
 if(parent.uid!==0||(parent.mode&0o022))deny('Protected registry parent required');
 const fd=openSync(REGISTRY,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const s=fstatSync(fd);if(!s.isFile()||s.uid!==0||s.nlink!==1||(s.mode&0o022)||s.size>65536)deny('Protected root approval registry required');return JSON.parse(readFileSync(fd,'utf8'));}finally{closeSync(fd)}
}
const exact=(a,b)=>a===b;
// Explicit approval is bound to tenant/location, DB identity, held epoch and exact reviewed pair.
// Registry entry is a one-scope permit, not a role or a caller assertion. The actual protected
// supervisor must atomically reserve/consume it and serialize metadata and DB work before calling.
export function validateStockExpandApproval(registry,request,state){
 if(!registry||registry.version!==1||!Array.isArray(registry.approvals))deny('No approved stock expansion scope');
 if(!request||typeof request.tenant!=='string'||!key.test(request.tenant)||typeof request.location!=='string'||!key.test(request.location)||typeof request.databaseId!=='string'||!/^\d+:\d+$/.test(request.databaseId)||!Number.isSafeInteger(request.epoch)||request.epoch<1)deny('Exact tenant/location/database/epoch required');
 if(!state||state.phase!=='held'||state.reason!=='tracked writer exited; explicit reserve required'||state.epoch!==request.epoch||state.token!==null||!state.actor||!state.owner)deny('Explicit verified writer exit required');
 if(!exact(request.old,STOCK_EXPAND_V1.old)||!exact(request.candidate,STOCK_EXPAND_V1.candidate)||!exact(request.fallback,STOCK_EXPAND_V1.fallback)||!exact(request.before,STOCK_EXPAND_V1.before)||!exact(request.after,STOCK_EXPAND_V1.after))deny('Unknown schema or runtime pair');
 const entries=registry.approvals.filter(x=>x&&x.tenant===request.tenant&&x.location===request.location&&x.databaseId===request.databaseId&&x.epoch===request.epoch);
 if(entries.length!==1)deny('Exactly one reviewed stock expansion approval required');
 const e=entries[0];
 if(e.status!=='approved'||e.old!==request.old||e.candidate!==request.candidate||e.fallback!==request.fallback||e.before!==request.before||e.after!==request.after||!sha.test(e.protectedEvidenceSha256)||!sha.test(e.routeFenceEvidenceSha256)||!sha.test(e.writerExitEvidenceSha256)||!sha.test(e.rollbackEvidenceSha256))deny('Protected exact approval/evidence required');
 if(e.oldConfigurationWritersFenced!==true||e.oldWorkerIngressFenced!==true||e.newFeatureScopesDisabled!==true||e.approvalConsumed!==false)deny('Legacy config and worker fencing plus disabled feature scopes required');
 if(!Number.isFinite(Date.parse(e.expiresAt))||Date.parse(e.expiresAt)<=Date.now())deny('Approval expired');
 return Object.freeze({protectedEvidenceSha256:e.protectedEvidenceSha256,routeFenceEvidenceSha256:e.routeFenceEvidenceSha256,writerExitEvidenceSha256:e.writerExitEvidenceSha256,rollbackEvidenceSha256:e.rollbackEvidenceSha256,plan:STOCK_EXPAND_V1.id});
}
// Default deny currently: registry does not exist in deployed controller. Do not create it in QA.
function currentIdentity(pid){
 if(!Number.isSafeInteger(pid)||pid<1)deny('Invalid writer identity');
 try{const raw=readFileSync('/proc/'+pid+'/stat','utf8'),fields=raw.slice(raw.lastIndexOf(')')+2).split(' ');return {pid,boot:readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),start:fields[19],zombie:fields[0]==='Z'};}catch(e){if(e.code==='ENOENT')return null;throw e}
}
function sameProcess(a,b){return !!a&&!!b&&a.pid===b.pid&&a.boot===b.boot&&a.start===b.start}
export function readStockExpandApproval(request,state){
 if(!state||!sameProcess(state.owner,currentIdentity(process.pid))||!state.actor)deny('Current supervisor identity and tracked prior actor required');
 const prior=currentIdentity(state.actor.pid);if(sameProcess(state.actor,prior)&&!prior.zombie)deny('Tracked old actor still alive');
 return validateStockExpandApproval(rootRegistry(),request,state)
}
// Internal fixed migration primitive for the held durable metadata transaction and QA fixture.
// Never perform while a fenced actor is alive; the source-only primitive has no route or generic
// DDL authorization. Only exact old schema accepted. Exact after schema verified before commit.
// Recovering a prepared metadata intent after business commit is a supervisor operation.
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
