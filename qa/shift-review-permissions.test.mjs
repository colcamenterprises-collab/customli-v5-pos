import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {handleShiftAnalytics} from '../shift-analytics.mjs';
import {permitsStaffRequest} from '../staff-app-access.mjs';
const tenantId='tenant1',locationId='location1',closed='00000000-0000-4000-8000-000000000001',open='00000000-0000-4000-8000-000000000002';
const owner={role:'Owner',tenantId,onboardingLocationId:locationId,id:'owner'};
const manager={...owner,role:'Manager',id:'manager',permissions:new Set(['applications.dashboard','reporting.shifts','operations.closing.financial','reporting.sales','reporting.transactions','reporting.refunds','reporting.items','reporting.profitability'])};
process.env.PLATFORM_TENANT_ID=tenantId;process.env.PLATFORM_LOCATION_ID=locationId;
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec(`
 CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,timezone TEXT);
 INSERT INTO stock_settings VALUES('tenant1','location1','Asia/Bangkok');
 CREATE TABLE restaurant_setup(id TEXT,organization_id TEXT,location_id TEXT,profile_json TEXT);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER,closing_cash INTEGER,expected_cash INTEGER,variance INTEGER,tenant_id TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,created_at TEXT,status TEXT,subtotal INTEGER,discount_total INTEGER,total INTEGER,tax INTEGER,payment_method TEXT,channel_id TEXT,receipt_number INTEGER,mode TEXT,refund_total INTEGER,tenant_id TEXT);
 CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,name TEXT,price INTEGER,quantity INTEGER,tenant_id TEXT);
 CREATE TABLE refunds(id TEXT PRIMARY KEY,order_id TEXT,item_id TEXT,quantity INTEGER,amount INTEGER,payment_method TEXT,created_at TEXT,reason TEXT,tenant_id TEXT);
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,complete INTEGER,per_item_cost_minor INTEGER,total_cost_minor INTEGER,tenant_id TEXT);
 CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY,shift_id TEXT,direction TEXT,amount INTEGER,place TEXT,description TEXT,recorded_by TEXT,created_at TEXT,tenant_id TEXT);
 CREATE TABLE shift_signoffs(shift_id TEXT PRIMARY KEY,labor_cost_minor INTEGER,staff_hours INTEGER,tenant_id TEXT);
 `);
 db.prepare('INSERT INTO restaurant_setup VALUES(?,?,?,?)').run('primary',tenantId,locationId,JSON.stringify({organizationId:tenantId,locationId,currency:'THB',timezone:'Asia/Bangkok'}));
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?,?,?,NULL)').run(closed,'2026-01-01T10:00:00.000Z','2026-01-01T19:00:00.000Z',200,1100,1100,0);
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?,?,?,NULL)').run(open,'2026-01-02T10:00:00.000Z',null,0,null,null,null);
 db.prepare("INSERT INTO orders VALUES('o1',?,'2026-01-01T18:30:00.000Z','paid',1000,100,1000,0,'Cash','in-store',1,'takeaway',0,NULL)").run(closed);
 db.exec("INSERT INTO order_items VALUES('i1','o1','Item',1000,1,NULL);INSERT INTO order_item_cost_snapshots VALUES('i1',1,100,100,NULL)");
 return db;
}
function call(db,user,query='',method='GET',route='/shift-analytics/review'){
 let status,data;const res={writeHead:s=>status=s,end:s=>data=JSON.parse(s)};
 handleShiftAnalytics(new URL('http://localhost/v5-test/api'+route+query),method,res,db,user,{});
 return {status,data};
}
test('new route requires both grants and dashboard; devices, cashier and wrong location denied independently',()=>{const db=fixture();for(const user of [{...manager,permissions:new Set(['applications.dashboard','reporting.shifts'])},{...manager,permissions:new Set(['applications.dashboard','operations.closing.financial'])},{...owner,device:{}},{...owner,role:'Cashier'},{...owner,onboardingLocationId:'other'}])assert.equal(call(db,user).status,403);
 const allowed=permissions=>permitsStaffRequest({permissions:new Set(permissions),path:'/shift-analytics/review',method:'GET',query:new URLSearchParams()});
 assert.equal(allowed(['applications.dashboard','reporting.shifts']),false);assert.equal(allowed(['applications.dashboard','reporting.shifts','operations.closing.financial']),true);
 assert.equal(call(db,manager).status,200);assert.equal(call(db,owner).status,200);assert.equal(call(db,owner,'','POST').status,405);
});
test('list closed only ordered opening date, exact detail returns authorized scope and no write; open absent and unknown denied',()=>{const db=fixture(),before=db.prepare('SELECT total_changes() n').get().n;
 const list=call(db,owner);assert.equal(list.status,200);assert.equal(list.data.basis,'opened_date');assert.deepEqual(list.data.scope,{tenantId,locationId});assert.deepEqual(list.data.shifts.map(x=>x.id),[closed]);
 const detail=call(db,manager,'?shiftId='+closed);assert.equal(detail.status,200);assert.equal(detail.data.shift.id,closed);assert.deepEqual(detail.data.scope,{tenantId,locationId});assert.equal(detail.data.shift.expected_cash,1100);assert.equal(detail.data.shift.variance,0);assert.equal(detail.data.costs_available,true);assert.equal(detail.data.cleared_tickets,undefined);
 assert.equal(call(db,owner,'?shiftId='+open).status,409);assert.equal(call(db,owner,'?shiftId=00000000-0000-4000-8000-000000000099').status,404);assert.equal(call(db,owner,'?shiftId='+closed+'&tenantId=other').status,400);
 assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
});
test('missing sale lines produce incomplete financial cost and mixed scope blocked',()=>{const db=fixture();db.exec('DELETE FROM order_items');const d=call(db,owner,'?shiftId='+closed);assert.equal(d.status,200);assert.equal(d.data.costs_available,false);assert.equal(d.data.cogs_minor,null);db.exec("UPDATE orders SET tenant_id='other'");assert.equal(call(db,owner).status,409)});

test('legacy Manager reporting.shifts alone keeps operational summary without expected actual balance cost or raw sections',()=>{const db=fixture(),user={...manager,permissions:new Set(['applications.dashboard','reporting.shifts'])};
 const list=call(db,user,'','GET','/shift-analytics');assert.equal(list.status,200);assert.equal(list.data.permissions.financial,'restricted');const row=list.data.shifts.find(s=>s.id===closed);assert.equal(row.order_count,1);assert.equal(row.status,'closed');for(const k of ['opening_cash','closing_cash','expected_cash','variance','gross_sales','net_sales','cogs_minor','tenders','money_in','money_out'])assert.equal(Object.hasOwn(row,k),false,k);
 const d=call(db,user,'?shiftId='+closed,'GET','/shift-analytics/detail');assert.equal(d.status,200);assert.equal(d.data.receipts,null);assert.equal(d.data.movements,null);assert.equal(d.data.refunds,null);assert.equal(d.data.items,null);assert.equal(d.data.cogs_minor,null);assert.equal(d.data.permissions.transactions,'restricted');
 assert.equal(call(db,{...manager,permissions:undefined},'','GET','/shift-analytics').status,403);assert.equal(call(db,{...owner,device:{mode:'POS'}},'','GET','/shift-analytics').status,403);
});
test('strict review separate sales transactions refunds items profitability grants independently redact sections',()=>{const db=fixture();for(const [grant,key] of [['reporting.sales','sales'],['reporting.transactions','transactions'],['reporting.refunds','refunds'],['reporting.items','items'],['reporting.profitability','profitability']]){
 const user={...manager,permissions:new Set([...manager.permissions].filter(p=>p!==grant))};const r=call(db,user,'?shiftId='+closed);assert.equal(r.status,200,grant);const d=r.data;assert.equal(d.permissions[key],'restricted');assert.equal(d.shift.expected_cash,1100);
 if(key==='sales'){assert.equal(d.shift.net_sales,undefined);assert.equal(d.shift.tenders,undefined);assert.equal(d.gross_margin_minor,null)}
 if(key==='transactions')assert.equal(d.receipts,null);
 if(key==='refunds'){assert.equal(d.refunds,null);assert.equal(d.shift.refunds,undefined)}
 if(key==='items')assert.equal(d.items,null);
 if(key==='profitability'){assert.equal(d.cogs_minor,null);assert.equal(d.shift.cogs_minor,undefined)}
 }
 const all=call(db,manager,'?shiftId='+closed).data;assert.equal(all.receipts.length,1);assert.equal(all.items.length,1);assert.ok(all.movements);assert.ok(all.refunds);assert.equal(all.cogs_minor,100);
 const ownerDetail=call(db,owner,'?shiftId='+closed).data;assert.equal(ownerDetail.permissions.profitability,'available');assert.equal(ownerDetail.receipts[0].total,1000);assert.ok(ownerDetail.cleared_tickets);
});
test('conflicting preserved close is not falsely balanced; legacy margins requires explicit profitability',()=>{const db=fixture();db.prepare('UPDATE shifts SET expected_cash=999 WHERE id=?').run(closed);const d=call(db,manager,'?shiftId='+closed).data.shift;assert.equal(d.status,'unavailable');assert.equal(d.variance,null);assert.equal(d.expected_cash,null);assert.equal(d.recorded_expected_cash,999);assert.equal(d.balance_status,'review_required');
 const denied={...manager,permissions:new Set(['applications.dashboard','reporting.shifts','operations.closing.financial'])};assert.equal(call(db,denied,'','GET','/shift-analytics/margins').status,403)
});
