
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {migratePartners,handlePartners,beginPartnerScan} from '../partners.mjs';
process.env.PLATFORM_TENANT_ID='tenant1';process.env.PLATFORM_LOCATION_ID='loc1';
const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON;CREATE TABLE orders(id TEXT PRIMARY KEY)');
migratePartners(db);migratePartners(db);
let u={role:'Owner',tenantId:'tenant1',onboardingLocationId:'loc1'};
function call(p,method='GET',b={},user=u){let out;handlePartners({db,p:p.split('?')[0],method,b,user,url:new URL('http://test'+p),res:{},send:(_r,status,body)=>out={status,body}});return out.body}
assert.deepEqual(call('/partners/settings'),{available:false,enabled:false,orderingAvailable:false});
assert.throws(()=>call('/partners/settings','PUT',{enabled:true}),e=>e.status===409);
process.env.V5_PARTNERS_ACTIVATION_SCOPE=JSON.stringify([{tenantId:'tenant1',locationId:'loc1'}]);
assert.throws(()=>call('/partners/settings','PUT',{enabled:true},{...u,onboardingLocationId:'loc2'}),e=>e.status===403);
call('/partners/settings','PUT',{enabled:true});assert.equal(call('/partners/settings').enabled,true);
const v=call('/partners/venues','POST',{name:'Synthetic Hotel',code:'hotel1',address:'42 synthetic avenue',deliveryFeeMinor:100}).venue;
assert.throws(()=>call('/partners/venues','POST',{name:'Duplicate',code:'hotel1'}),e=>e.status===409);
const q=call('/partners/venues/'+v.id+'/qr','POST').code;assert.equal(q.token.length,32);
const s=beginPartnerScan(db,q.token,'a'.repeat(40));assert.equal(s.deliveryFeeMinor,100);
beginPartnerScan(db,q.token,'a'.repeat(40));assert.equal(db.prepare('SELECT count(*) n FROM partner_scan_sessions').get().n,1);
const report=call('/partners/reports?from=2020-01-01T00:00:00Z&to=2099-01-01T00:00:00Z');
assert.deepEqual(report.rows.map(r=>({...r})),[{venueId:v.id,name:v.name,scans:1,orders:0,totalMinor:0}]);
call('/partners/venues/'+v.id,'DELETE');assert.equal(call('/partners/venues/'+v.id+'/qr').codes[0].active,false);
assert.throws(()=>beginPartnerScan(db,q.token,'b'.repeat(40)),e=>e.status===404);
assert.throws(()=>call('/partners/qr/'+q.id,'PATCH',{active:true}),e=>e.status===409);
assert.equal(db.prepare('SELECT count(*) n FROM orders').get().n,0);
console.log('PASS partner CRUD, gating, scan deduplication, reporting, archive and immutability');
