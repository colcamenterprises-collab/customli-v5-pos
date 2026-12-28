// Optional isolated acceptance against the independently verified central Auth staff-access source.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {assessCommercialCapability as assess} from '../commercial-capability.mjs';
import {accountStaffAccess,permitsStaffRequest} from '../staff-app-access.mjs';
assert(process.env.QA_CENTRAL_STAFF_ACCESS_MODULE,'Provide exact isolated central Auth staff-access source path, no DB path');
const {installStaffAccess}=await import(pathToFileURL(process.env.QA_CENTRAL_STAFF_ACCESS_MODULE).href);
const db=new DatabaseSync(':memory:');
try{
 db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE accounts(id TEXT PRIMARY KEY,status TEXT NOT NULL);
 CREATE TABLE tenants(id TEXT PRIMARY KEY,status TEXT NOT NULL);
 CREATE TABLE memberships(account_id TEXT NOT NULL REFERENCES accounts(id),tenant_id TEXT NOT NULL REFERENCES tenants(id),role TEXT NOT NULL,active INTEGER NOT NULL,PRIMARY KEY(account_id,tenant_id));
 CREATE TABLE app_locations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL REFERENCES tenants(id),active INTEGER NOT NULL);
 INSERT INTO accounts VALUES('owner','active'),('staff','active');
 INSERT INTO tenants VALUES('tenant-a','active'),('tenant-b','active');
 INSERT INTO memberships VALUES('owner','tenant-a','Owner',1),('staff','tenant-a','Staff',1),('staff','tenant-b','Staff',1);
 INSERT INTO app_locations VALUES('a-one','tenant-a',1),('a-two','tenant-a',1),('b-one','tenant-b',1);`);
 const resolve=installStaffAccess(db);
 db.exec("INSERT INTO staff_location_assignments VALUES('tenant-a','staff','a-one'),('tenant-b','staff','b-one'); INSERT INTO staff_permission_overrides VALUES('tenant-a','staff','pos.payment.process',0),('tenant-a','staff','applications.kds',1);");
 const raw=(account)=>({id:account,memberships:db.prepare('SELECT tenant_id tenantId,role FROM memberships WHERE account_id=? AND active=1').all(account),locations:db.prepare('SELECT l.id,l.tenant_id tenantId FROM app_locations l JOIN memberships m ON m.tenant_id=l.tenant_id WHERE m.account_id=? AND l.active=1 AND m.active=1').all(account),staffAccess:db.prepare('SELECT tenant_id tenantId FROM memberships WHERE account_id=? AND active=1').all(account).map(x=>resolve(account,x.tenantId))});
 const scope={tenantId:'tenant-a',locationId:'a-one'},gate=(feature,mode,decision='allow',authority)=>({feature,...scope,mode,decision,...(authority?{entitlementAuthority:authority}:{})});
 const ctx=(feature,mode,identity,nativeGate,extra={})=>({feature,scope,mode,identity,staffAccessRequired:true,nativeGate,...extra});
 const i=raw('staff'),p=accountStaffAccess(i,scope.tenantId,scope.locationId,true);
 assert.equal(p.has('pos.payment.process'),false);assert.equal(p.has('applications.kds'),true);
 const permit=(path,method,body={})=>permitsStaffRequest({permissions:p,mode:'POS',path,method,query:new URLSearchParams(),body});
 assert.equal(permit('/orders','POST',{items:[]}),false);assert.equal(permit('/shift/open','POST'),true);
 assert.equal(assess(ctx('pos.cash_checkout','POS',i,gate('pos.cash_checkout','POS','deny'))).reason,'native_gate_denied');
 assert.equal(assess(ctx('pos.shift_open','POS',i,gate('pos.shift_open','POS'))).status,'allowed_existing');
 assert.equal(assess(ctx('kds.core','KDS',i,gate('kds.core','KDS'))).status,'allowed_existing');
 assert.equal(assess(ctx('cds.core','CDS',i,gate('cds.core','CDS'))).reason,'permission_denied');
 const other={tenantId:'tenant-a',locationId:'a-two'};
 assert(i.locations.some(x=>x.id===other.locationId));assert.equal(accountStaffAccess(i,other.tenantId,other.locationId,true),null);
 assert.equal(assess({feature:'kds.core',scope:other,mode:'KDS',identity:i,staffAccessRequired:true,nativeGate:{feature:'kds.core',...other,mode:'KDS',decision:'allow'}}).reason,'staff_access_scope_unverified');
 const wrong={tenantId:'tenant-b',locationId:'b-one'};assert.equal(resolve('staff','tenant-b').permissions.includes('applications.kds'),false);
 assert.equal(assess({feature:'kds.core',scope:wrong,mode:'KDS',identity:i,staffAccessRequired:true,nativeGate:{feature:'kds.core',...wrong,mode:'KDS',decision:'allow'}}).reason,'permission_denied');
 const owner=raw('owner'),entitlement={source:'legacy_intelligence_operator',...scope,feature:'smart_intelligence',state:'active',operationalEnabled:true,emergencyDisabled:false};assert.equal(assess(ctx('smart_intelligence','Dashboard',owner,gate('smart_intelligence','Dashboard','allow','legacy_intelligence_operator'),{entitlement})).legacyEntitlementPreserved,true);
 // Permission removal is a synthetic update to the disposable fixture only, not a commercial migration.
 db.exec("UPDATE staff_permission_overrides SET allowed=0 WHERE tenant_id='tenant-a' AND account_id='staff' AND permission='applications.kds'");
 assert.equal(assess(ctx('kds.core','KDS',raw('staff'),gate('kds.core','KDS'))).reason,'permission_denied');
 console.log('PASS actual central Auth staff-access resolver + POS permission module over two synthetic tenants, override/revocation, assigned-location intersection, free KDS/shift, denied checkout/CDS/foreign, existing owner Intelligence grant preserved; no commercial or live database writes');
}finally{db.close()}
