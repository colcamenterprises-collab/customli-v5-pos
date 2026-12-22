import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {buildProfitLoss} from '../profit-loss.mjs';
import {migrateExpenses,handleExpenses} from '../expenses.mjs';
const tenantId='restaurant-A',locationId='location-A';
const november={from:'2026-10-31T17:00:00.000Z',to:'2026-11-30T17:00:00.000Z',shiftBasis:true};
const december={from:november.to,to:'2026-12-31T17:00:00.000Z',shiftBasis:true};
const combined={...november,to:december.to};
const opts=(db,filter)=>({db,user:{role:'Owner',tenantId},tenantId,locationId,filter});
const report=(db,filter)=>buildProfitLoss(opts(db,filter));
const issue=(r,code)=>r.issues.find(x=>x.code===code)?.count??0;
const fixture=()=>{
 const db=new DatabaseSync(':memory:');
 db.exec(`
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,tenant_id TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,created_at TEXT,status TEXT,subtotal INT,discount_total INT,tax INT,payment_method TEXT,channel_id TEXT,tenant_id TEXT,partner_reference TEXT,total INT);
 CREATE TABLE shift_signoffs(shift_id TEXT PRIMARY KEY,labor_cost_minor INT,tenant_id TEXT);
 CREATE TABLE refunds(order_id TEXT,amount INT,payment_method TEXT,created_at TEXT,tenant_id TEXT);
 CREATE TABLE sales_channels(id TEXT,name TEXT,kind TEXT,tenant_id TEXT);
 CREATE TABLE order_items(id TEXT,order_id TEXT,quantity INT,tenant_id TEXT);
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT,complete INT,per_item_cost_minor INT,tenant_id TEXT);
 CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY,shift_id TEXT,amount INT,description TEXT,place TEXT,direction TEXT,created_at TEXT,tenant_id TEXT);
 CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT);
 INSERT INTO stock_settings VALUES('restaurant-A','location-A');
 `);
 migrateExpenses(db);return db;
};
function shift(db,id,opened,closed,t=tenantId){
 db.prepare('INSERT INTO shifts(id,opened_at,closed_at,tenant_id) VALUES(?,?,?,?)').run(id,opened,closed,t);
 db.prepare('INSERT INTO shift_signoffs VALUES(?,0,?)').run(id,t);
}
function movement(db,id,shiftId,amount,created,classification='business',t=tenantId,direction='out'){
 db.prepare('INSERT INTO shift_cash_movements(id,shift_id,amount,description,place,direction,created_at,tenant_id) VALUES(?,?,?,?,?,?,?,?)').run(id,shiftId,amount,'Power bill','Utility supplier',direction,created,t);
 if(classification)db.prepare('INSERT INTO shift_expense_reviews VALUES(?,?,?,?,?)').run(id,classification,'Utilities','owner','2026-12-22T00:00:00Z');
}
function expense(db,id,date,amount,classification='business',t=tenantId,category='Utilities'){
 db.prepare(`INSERT INTO business_expenses(id,receipt_date,supplier,category,description,amount_minor,payment_method,classification,source,bank_transaction_id,created_at,updated_at,created_by,updated_by,tenant_id)
 VALUES(?,?,?,?,?,?,'Cash outside register',?,'manual',NULL,'2026-12-22T00:00:00Z','2026-12-22T00:00:00Z','owner','owner',?)`)
 .run(id,date,'Utility supplier',category,'Power bill',amount,classification,t);
}
function assertKnownAdditive(a,b,total){
 for(const k of ['shift_expense_minor','business_expense_minor','personal_minor','excluded_minor'])
   assert.equal(a.costs[k]+b.costs[k],total.costs[k],k+' must add across months');
 assert.equal(a.result.known_profit_minor+b.result.known_profit_minor,total.result.known_profit_minor);
}
test('month-boundary candidate is reviewed independent of period, never double deducted or exact duplicate',()=>{
 const db=fixture();
 // Shift starts Nov 30 locally, till movement entered after local midnight on Dec 1.
 // Historical checkout rows are NULL-tenant; exact singleton location marker is present.
 shift(db,'nov','2026-11-30T16:30:00.000Z','2026-11-30T20:00:00.000Z',null);
 movement(db,'till','nov',50000,'2026-11-30T18:30:00.000Z','business',null);
 expense(db,'external','2026-12-01',50000);
 const n=report(db,november),d=report(db,december),all=report(db,combined),exact=report(db,{shiftId:'nov'});
 assert.equal(n.status,'complete');assert.equal(n.result.profit_minor,-50000);assert.equal(n.costs.shift_expense_minor,50000);
 assert.equal(d.status,'provisional');assert.equal(d.result.profit_minor,null);assert.equal(d.result.known_profit_minor,0);
 assert.equal(d.costs.shift_expense_minor,0,'outside-window till movement must not be deducted');
 assert.equal(d.cash.recorded_drawer_outflows_minor,0,'outside-window till movement must not appear as drawer outflow');
 assert.equal(d.costs.business_expense_minor,0);assert.equal(d.costs.excluded_minor,50000);
 assert.equal(issue(d,'possible_expense_overlap'),1);
 assert.equal(d.expenses.find(x=>x.source==='business').treatment,'review','same amount is not an exact duplicate');
 assert.equal(all.status,'provisional');assert.equal(all.result.known_profit_minor,-50000);assert.equal(issue(all,'possible_expense_overlap'),1);
 assertKnownAdditive(n,d,all);
 assert.equal(exact.result.profit_minor,-50000);assert.equal(exact.costs.business_expense_minor,0);assert.equal(issue(exact,'possible_expense_overlap'),0);
 assert.equal(exact.scope.business_expenses_allocated,false);
 // Transaction-time reports still allocate movement on timestamp, while
 // overlap evidence always uses shift opening date; same known total.
 const nt=report(db,{...november,shiftBasis:false}),dt=report(db,{...december,shiftBasis:false}),at=report(db,{...combined,shiftBasis:false});
 assertKnownAdditive(nt,dt,at);assert.equal(dt.result.known_profit_minor,-50000);assert.equal(issue(dt,'possible_expense_overlap'),1);
 // Reads must never mutate or unlink records.
 assert.equal(db.prepare('SELECT count(*) n FROM business_expenses').get().n,1);
 assert.equal(db.prepare("SELECT classification FROM shift_expense_reviews WHERE movement_id='till'").get().classification,'business');
 db.close();
});
test('inclusive ±3 Bangkok days across years; outside bound and personal/transfer/unreviewed never flagged',()=>{
 const db=fixture();
 shift(db,'jan','2027-01-03T00:01:00.000Z','2027-01-03T10:00:00.000Z');
 shift(db,'nov','2026-11-30T16:30:00.000Z','2026-11-30T20:00:00.000Z');
 movement(db,'future','jan',11000,'2027-01-03T01:00:00Z');
 movement(db,'past','nov',12000,'2026-11-30T18:30:00Z');
 movement(db,'past-another','nov',12000,'2026-11-30T18:40:00Z');
 movement(db,'personal','nov',13000,'2026-11-30T18:30:00Z','personal');
 movement(db,'transfer','nov',14000,'2026-11-30T18:30:00Z','transfer');
 movement(db,'unreviewed','nov',15000,'2026-11-30T18:30:00Z',null);
 movement(db,'inbound','nov',16000,'2026-11-30T18:30:00Z','business',tenantId,'in');
 expense(db,'future-bound','2026-12-31',11000);
 expense(db,'outside-future','2026-12-30',11000);
 expense(db,'past-bound','2026-12-03',12000);
 expense(db,'outside-past','2026-12-04',12000);
 expense(db,'personal-match','2026-12-01',13000);
 expense(db,'transfer-match','2026-12-01',14000);
 expense(db,'unreviewed-match','2026-12-01',15000);
 expense(db,'inbound-match','2026-12-01',16000);
 expense(db,'personal-external','2026-12-01',12000,'personal');
 const r=report(db,december);
 assert.equal(issue(r,'possible_expense_overlap'),2,'one candidate flag per external record, not per matching movement');
 assert.equal(r.costs.excluded_minor,23000);
 assert.equal(r.costs.business_expense_minor,81000);
 assert.equal(r.costs.personal_minor,12000);
 assert.equal(r.costs.shift_expense_minor,0);
 assert.equal(r.result.known_profit_minor,-81000);
 db.close();
});
test('foreign tenant and explicit foreign location candidates cannot affect selected expense; no unverified NULL scope',()=>{
 const db=fixture();
 shift(db,'foreign','2026-11-30T16:30:00.000Z','2026-11-30T20:00:00.000Z','restaurant-B');
 movement(db,'foreign-m','foreign',50000,'2026-11-30T18:30:00Z','business','restaurant-B');
 shift(db,'null','2026-11-30T16:30:00.000Z','2026-11-30T20:00:00.000Z',null);
 movement(db,'legacy-unverified','null',50000,'2026-11-30T18:30:00Z','business',null);
 // A same-tenant movement linked to a foreign shift must also be excluded.
 movement(db,'wrong-parent','foreign',50000,'2026-11-30T18:30:00Z');
 expense(db,'own','2026-12-01',50000);
 let r=report(db,december);
 assert.equal(issue(r,'possible_expense_overlap'),0);
 assert.equal(r.costs.business_expense_minor,50000);assert.equal(issue(r,'legacy_scope_unverified'),1);
 db.exec("ALTER TABLE shifts ADD COLUMN location_id TEXT; ALTER TABLE shift_cash_movements ADD COLUMN location_id TEXT; ALTER TABLE business_expenses ADD COLUMN location_id TEXT");
 shift(db,'loc','2026-11-30T16:30:00.000Z','2026-11-30T20:00:00.000Z');
 movement(db,'foreign-location','loc',50000,'2026-11-30T18:30:00Z');
 shift(db,'local-parent','2026-11-30T16:30:00.000Z','2026-11-30T20:00:00.000Z');
 movement(db,'wrong-child-location','local-parent',50000,'2026-11-30T18:30:00Z');
 movement(db,'wrong-parent-location','loc',50000,'2026-11-30T18:30:00Z');
 expense(db,'foreign-location-expense','2026-12-01',90000);
 expense(db,'foreign-tenant-expense','2026-12-01',80000,'business','restaurant-B');
 db.exec("UPDATE shifts SET location_id='location-B' WHERE id='loc'; UPDATE shifts SET location_id='location-A' WHERE id='local-parent'; UPDATE shift_cash_movements SET location_id='location-B' WHERE id IN ('foreign-location','wrong-child-location'); UPDATE shift_cash_movements SET location_id='location-A' WHERE id='wrong-parent-location'; UPDATE business_expenses SET location_id='location-A' WHERE id IN ('own','foreign-tenant-expense'); UPDATE business_expenses SET location_id='location-B' WHERE id='foreign-location-expense'");
 r=report(db,december);
 assert.equal(issue(r,'possible_expense_overlap'),0);assert.equal(r.costs.business_expense_minor,50000);
 assert.equal(report(db,combined).costs.shift_expense_minor,0,'no foreign location or unverified legacy movement added to total');
 db.close();
});
test('approved linked bank expense counted once; raw review/duplicate bank statements not deducted',()=>{
 const db=fixture(),bankBatch=randomUUID(),approved=randomUUID(),duplicate=randomUUID(),raw=randomUUID();
 db.prepare('INSERT INTO expense_bank_batches VALUES(?,?,?,?)').run(bankBatch,'test.csv','2026-12-22T00:00:00Z','owner');
 const bank=(id,amount)=>db.prepare(`INSERT INTO expense_bank_transactions(id,batch_id,posted_date,description,amount_minor,direction,reference,occurrence_index,fingerprint)
 VALUES(?,?,'2026-12-01','Electricity',?,'outflow',?,1,?)`).run(id,bankBatch,amount,id,id);
 bank(approved,22000);bank(duplicate,22000);bank(raw,33000);
 const review=(id,b)=>{
   let result;
   const p='/expenses/bank-review/'+id;
   handleExpenses({db,p,url:new URL('https://test'+p),method:'PATCH',user:{id:'owner',role:'Owner',tenantId},b,res:{},send:(res,status,value)=>{result={status,value}}});
   return result;
 };
 const a=review(approved,{classification:'business',category:'Utilities',supplier:'Electricity',purpose:'Power bill'});
 assert(a.value.expenseId);
 const d=review(duplicate,{classification:'duplicate'});assert.equal(d.value.expenseId,null);
 assert.equal(db.prepare('SELECT count(*) n FROM business_expenses').get().n,1);
 assert.equal(db.prepare('SELECT bank_transaction_id FROM business_expenses').get().bank_transaction_id,approved);
 assert.equal(db.prepare('SELECT expense_id FROM expense_bank_transactions WHERE id=?').get(approved).expense_id,a.value.expenseId);
 let r=report(db,december);assert.equal(r.costs.business_expense_minor,22000);assert.equal(r.result.profit_minor,-22000);
 assert.equal(issue(r,'possible_expense_overlap'),0);
 // Exact bank linkage proves statement ownership, not equivalence to a till
 // outflow with same amount. Such overlap remains a REVIEW, not deletion.
 shift(db,'nov','2026-11-30T16:30:00.000Z','2026-11-30T20:00:00.000Z');
 movement(db,'till','nov',22000,'2026-11-30T18:30:00Z');
 r=report(db,december);assert.equal(issue(r,'possible_expense_overlap'),1);assert.equal(r.costs.excluded_minor,22000);assert.equal(r.result.profit_minor,null);
 assert.equal(db.prepare('SELECT count(*) n FROM business_expenses').get().n,1);
 db.close();
});
