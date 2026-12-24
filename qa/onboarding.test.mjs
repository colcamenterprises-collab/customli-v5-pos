import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { migratePrint, templates, location } from '../print-model.mjs';
import { migrateOnboarding, handleOnboarding, normalizeWebsiteAccount } from '../onboarding.mjs';

function fixture() {
 const db = new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE products(id TEXT PRIMARY KEY, name TEXT, category TEXT, price INTEGER, active INTEGER);
 CREATE TABLE shifts(id TEXT PRIMARY KEY, closed_at TEXT, tenant_id TEXT);
 CREATE TABLE stock_settings(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,model TEXT NOT NULL DEFAULT 'basic',sales_enabled INTEGER NOT NULL DEFAULT 0,cleaning_enabled INTEGER NOT NULL DEFAULT 0,counts_enabled INTEGER NOT NULL DEFAULT 1,requisitions_enabled INTEGER NOT NULL DEFAULT 1,approval_required INTEGER NOT NULL DEFAULT 0,receiving_required INTEGER NOT NULL DEFAULT 1,timezone TEXT NOT NULL DEFAULT 'Asia/Bangkok',updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id));`);
 migratePrint(db);
 migrateOnboarding(db);
 return db;
}
const account=(restaurant='Noodle House',organizationId='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', locationId='bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb')=>({
 snapshot: { organization:{id:organizationId,name:restaurant},
 locations:[{id:locationId,name:restaurant,timezone:'Asia/Bangkok',currency:'THB',address_line1:'99 Example Road',city:'Phuket'}],
 onboarding:{intake_data:{restaurantName:restaurant,locations:'1',screens:['A till at the counter','A screen in the kitchen','A receipt printer'],version:1}}
 }});
const TENANT='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', LOCATION='bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
process.env.PLATFORM_TENANT_ID=TENANT;process.env.PLATFORM_LOCATION_ID=LOCATION;
const owner={id:'v5-owner',role:'Owner',tenantId:TENANT,onboardingLocationId:LOCATION},manager={id:'manager',role:'Manager',tenantId:TENANT,onboardingLocationId:LOCATION};
const seedMarker=(db,t=TENANT,l=LOCATION,model='smart')=>db.prepare('INSERT INTO stock_settings(tenant_id,location_id,model,sales_enabled,counts_enabled,requisitions_enabled,updated_at) VALUES(?,?,?,1,1,1,?)').run(t,l,model,new Date().toISOString());
function call(db,p,method='GET',b=undefined,user=owner) {
 let status=0, result;
 const res={writeHead(n){status=n;},end(str){result=JSON.parse(str);}};
 const send=(r,s,d)=>{r.writeHead(s);r.end(JSON.stringify(d));};
 try{handleOnboarding({db,p,method,b,user,res,send});return{status,result};}
 catch(e){return{status:e.status||500,error:e.message};}
}
const db=fixture();
assert.equal(call(db,'/onboarding').result.readiness.profile,false);
assert.equal(call(db,'/onboarding').result.readiness.menu,false);
assert.equal(call(db,'/onboarding/preview','POST',account()).result.profile.restaurantName,'Noodle House');
assert.equal(call(db,'/onboarding/preview','POST',account()).result.suggestions.printer.connection,'not_verified');
assert.equal(call(db,'/onboarding/apply','POST',account(),manager).status,403);
assert.equal(call(db,'/onboarding/apply','POST',account()).status,200);
const createdMarker=db.prepare('SELECT * FROM stock_settings').get();
assert.equal(createdMarker.tenant_id,TENANT);assert.equal(createdMarker.location_id,LOCATION);assert.equal(createdMarker.model,'disabled');
assert.equal(createdMarker.sales_enabled,0);assert.equal(createdMarker.cleaning_enabled,0);assert.equal(createdMarker.counts_enabled,0);assert.equal(createdMarker.requisitions_enabled,0);
assert.equal(createdMarker.timezone,'Asia/Bangkok');
const print=templates(db,location(db));
assert.equal(print.length,8);
assert(print.every(t=>t.version===2&&t.config.businessName==='Noodle House'&&t.config.address==='99 Example Road, Phuket'));
assert.equal(call(db,'/onboarding/apply','POST',account()).result.changed,false);
assert.equal(db.prepare('SELECT count(*) AS n FROM restaurant_setup_events').get().n,1);
assert.equal(call(db,'/onboarding/apply','POST',account('Different','cccccccc-cccc-4ccc-cccc-cccccccccccc')).status,403);
assert.equal(call(db,'/onboarding').result.profile.restaurantName,'Noodle House');
assert.equal(call(db,'/onboarding/preview','POST', {...account(), snapshot:{...account().snapshot,locations:[{...account().snapshot.locations[0],currency:'USD'}]}}).result.readiness.locale,false);
assert.equal(call(db,'/onboarding/apply','POST', {...account(),snapshot:{...account().snapshot,locations:[{...account().snapshot.locations[0],currency:'USD'}]}}).status,409);
const t=db.prepare("SELECT id FROM receipt_templates WHERE purpose='customer'").get();
const current=templates(db,location(db)).find(x=>x.id===t.id);
db.prepare('INSERT INTO receipt_template_versions VALUES(?,?,?,?,?,?)').run(t.id,3,location(db),JSON.stringify({...current.config,footer:'This is my custom receipt.'}),'owner',new Date().toISOString());
db.prepare('UPDATE receipt_templates SET version=3 WHERE id=?').run(t.id);
assert.equal(call(db,'/onboarding/apply','POST',account('Noodle House (New Name)')).result.changed,true);
assert.equal(templates(db,location(db)).find(x=>x.id===t.id).version,3);
assert.equal(templates(db,location(db)).find(x=>x.id===t.id).config.businessName,'Noodle House');
db.prepare("INSERT INTO products VALUES(?,?,?,?,?)").run(randomUUID(),'Pad Thai','Noodles',15000,1);
assert.equal(call(db,'/onboarding').result.readiness.menu,true);
assert.equal(call(db,'/onboarding').result.readiness.counterSaleReady,false);
db.prepare("INSERT INTO shifts(id,closed_at) VALUES(?,NULL)").run(randomUUID());
assert.equal(call(db,'/onboarding').result.readiness.counterSaleReady,true);
assert.equal(normalizeWebsiteAccount(account()).source,'restaurant-ops-v3-site');
const occupied=fixture();seedMarker(occupied);
occupied.prepare('INSERT INTO products VALUES(?,?,?,?,?)').run(randomUUID(),'Existing Restaurant Item','Food',5000,1);
assert.equal(call(occupied,'/onboarding/preview','POST',account()).result.readiness.migrationRequired,true);
assert.equal(call(occupied,'/onboarding/apply','POST',account()).status,409);
assert.equal(occupied.prepare('SELECT count(*) AS n FROM restaurant_setup').get().n,0);

occupied.close();
const fresh=fixture();
assert.equal(call(fresh,'/onboarding').status,200);
const foreignAccount=account('Other tenant','cccccccc-cccc-4ccc-cccc-cccccccccccc','dddddddd-dddd-4ddd-dddd-dddddddddddd');
assert.equal(call(fresh,'/onboarding/preview','POST',foreignAccount).status,403);
assert.equal(call(fresh,'/onboarding/apply','POST',foreignAccount).status,403);
assert.equal(call(fresh,'/onboarding/apply','POST',account('Other location',TENANT,'dddddddd-dddd-4ddd-dddd-dddddddddddd')).status,403);
assert.equal(call(fresh,'/onboarding/apply','POST',account(),{...owner,onboardingLocationId:undefined}).status,403);
assert.equal(call(fresh,'/onboarding','GET',undefined,{...owner,device:{id:'pos-device'}}).status,403);
assert.equal(fresh.prepare('SELECT count(*) n FROM restaurant_setup').get().n,0);
assert.equal(fresh.prepare('SELECT count(*) n FROM stock_settings').get().n,0);
seedMarker(fresh,TENANT,'dddddddd-dddd-4ddd-dddd-dddddddddddd');
assert.equal(call(fresh,'/onboarding/apply','POST',account()).status,409);assert.equal(fresh.prepare('SELECT count(*) n FROM restaurant_setup').get().n,0);
fresh.exec('DELETE FROM stock_settings');
seedMarker(fresh);const preserved=JSON.stringify(fresh.prepare('SELECT * FROM stock_settings').get());
assert.equal(call(fresh,'/onboarding/apply','POST',account()).status,200);assert.equal(JSON.stringify(fresh.prepare('SELECT * FROM stock_settings').get()),preserved);
seedMarker(fresh,'cccccccc-cccc-4ccc-cccc-cccccccccccc','dddddddd-dddd-4ddd-dddd-dddddddddddd');
assert.equal(call(fresh,'/onboarding').status,409);
fresh.close();
const unproven=fixture();
unproven.prepare('INSERT INTO shifts(id,closed_at) VALUES(?,?)').run('legacy-null','2026-12-20T00:00:00Z');
assert.equal(call(unproven,'/onboarding/preview','POST',account()).status,409);
assert.equal(call(unproven,'/onboarding/apply','POST',account()).status,409);
assert.equal(unproven.prepare('SELECT count(*) n FROM stock_settings').get().n,0);
unproven.close();
const wrongMarker=fixture();
seedMarker(wrongMarker);
wrongMarker.prepare('INSERT INTO shifts(id,closed_at,tenant_id) VALUES(?,?,?)').run('foreign','2026-12-20T00:00:00Z','cccccccc-cccc-4ccc-cccc-cccccccccccc');
assert.equal(call(wrongMarker,'/onboarding/preview','POST',account()).status,409);assert.equal(call(wrongMarker,'/onboarding/apply','POST',account()).status,409);
wrongMarker.close();
const corrupt=fixture();
assert.equal(call(corrupt,'/onboarding/apply','POST',account()).status,200);
corrupt.prepare("UPDATE restaurant_setup SET location_id='foreign' WHERE id='primary'").run();
assert.equal(call(corrupt,'/onboarding').status,409);assert.equal(call(corrupt,'/onboarding/apply','POST',account()).status,409);
corrupt.close();
// Deterministically inject a competing committed marker immediately before
// acquisition of BEGIN IMMEDIATE; the in-transaction recheck must reject it,
// leave the competitor intact and never write a profile/receipt change.
const race=fixture();let injected=false;
const raceProxy={prepare:sql=>race.prepare(sql),exec:sql=>{
 if(sql==='BEGIN IMMEDIATE'&&!injected){injected=true;seedMarker(race,'cccccccc-cccc-4ccc-cccc-cccccccccccc','dddddddd-dddd-4ddd-dddd-dddddddddddd');}
 return race.exec(sql);
}};
assert.equal(call(raceProxy,'/onboarding/apply','POST',account()).status,409);
assert.equal(race.prepare('SELECT count(*) n FROM restaurant_setup').get().n,0);
assert.equal(race.prepare('SELECT count(*) n FROM stock_settings').get().n,1);
assert.equal(race.prepare('SELECT tenant_id FROM stock_settings').get().tenant_id,'cccccccc-cccc-4ccc-cccc-cccccccccccc');
assert(templates(race,location(race)).every(x=>x.version===1));
race.close();
// Force a post-marker failure so the real SQLite transaction proves marker,
// profile, receipt versions and audit all roll back together.
const rollback=fixture();
rollback.exec("CREATE TRIGGER block_onboarding_event BEFORE INSERT ON restaurant_setup_events BEGIN SELECT RAISE(ABORT,'test failure'); END");
assert.equal(call(rollback,'/onboarding/apply','POST',account()).status,500);
assert.equal(rollback.prepare('SELECT count(*) n FROM stock_settings').get().n,0);
assert.equal(rollback.prepare('SELECT count(*) n FROM restaurant_setup').get().n,0);
assert.equal(rollback.prepare('SELECT count(*) n FROM restaurant_setup_events').get().n,0);
assert(templates(rollback,location(rollback)).every(x=>x.version===1));
rollback.close();
db.close();
console.log('PASS website intake normalization, preview, persisted idempotent setup, owner-only access, tenant collision protection, currency guard, receipt versioning, custom receipt preservation and real readiness');
