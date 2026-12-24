import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {resolveIntelligencePeriod} from '../intelligence-data.mjs';
const db=new DatabaseSync(':memory:');
const T='A',L='X';
process.env.PLATFORM_TENANT_ID=T;
process.env.PLATFORM_LOCATION_ID=L;
db.exec(`
 CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,timezone TEXT,model TEXT,sales_enabled INTEGER,counts_enabled INTEGER,requisitions_enabled INTEGER);
 CREATE TABLE restaurant_setup(organization_id TEXT,location_id TEXT,profile_json TEXT);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,tenant_id TEXT);
 CREATE TABLE orders(id TEXT,tenant_id TEXT);
 CREATE TABLE stock_counts(id TEXT,tenant_id TEXT,location_id TEXT);
 INSERT INTO restaurant_setup VALUES('A','X','{"currency":"THB","timezone":"Asia/Bangkok"}');
`);
const input={db,tenantId:T,locationId:L,period:'latest-shift',now:new Date('2026-12-21T12:00Z')};
const denied=(predicate)=>assert.throws(()=>resolveIntelligencePeriod(input),predicate);
denied(e=>e.status===409); // matching profile without explicit dedicated marker is not proof
db.exec("INSERT INTO stock_settings VALUES('A','X','Asia/Bangkok','disabled',0,0,0)");
assert.equal(resolveIntelligencePeriod(input).empty,true);
db.exec("INSERT INTO shifts VALUES('legacy','2026-12-20T10:00:00Z','2026-12-20T20:00:00Z',NULL)");
assert.equal(resolveIntelligencePeriod(input).shiftId,'legacy'); // verified singleton marker, no foreign ownership
db.exec("INSERT INTO stock_settings VALUES('A','Y','Asia/Bangkok','disabled',0,0,0)");
denied(e=>e.status===409);db.exec("DELETE FROM stock_settings WHERE location_id='Y'");
db.exec("INSERT INTO stock_settings VALUES('B','Z','Asia/Bangkok','disabled',0,0,0)");
denied(e=>e.status===409);db.exec("DELETE FROM stock_settings WHERE tenant_id='B'");
db.exec("INSERT INTO orders VALUES('unrelated','B')");
denied(e=>e.status===409);db.exec("DELETE FROM orders");
db.exec("INSERT INTO stock_counts VALUES('foreign-location','A','Y')");
denied(e=>e.status===409);db.exec("DELETE FROM stock_counts");
db.exec("UPDATE restaurant_setup SET location_id='Y'");
denied(e=>e.status===409);db.exec("UPDATE restaurant_setup SET location_id='X'");
db.exec("UPDATE restaurant_setup SET profile_json='{\"currency\":\"SGD\",\"timezone\":\"Asia/Singapore\"}'");
denied(e=>e.status===422);db.exec("UPDATE restaurant_setup SET profile_json='{\"currency\":\"THB\",\"timezone\":\"Asia/Bangkok\"}'");
assert.throws(()=>resolveIntelligencePeriod({...input,tenantId:'B',locationId:'Z'}),e=>e.status===403);
db.exec("DELETE FROM stock_settings");
denied(e=>e.status===409);
db.close();
console.log('PASS new tenant missing marker, exact disabled marker, scoped legacy NULL, multi-tenant/location, foreign records and unsupported locale fail closed');
