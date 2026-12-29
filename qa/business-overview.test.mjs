import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {buildBusinessOverview,handleBusinessOverview} from '../business-overview.mjs';
const tenantId='tenant1',locationId='location1',clock=()=>Date.parse('2026-01-02T13:00:00Z');
const owner={id:'owner1',role:'Owner',tenantId,onboardingLocationId:locationId,businessLocationCount:1};
const env={V5_MEMBERSHIP_ACTIVATION_SCOPE:JSON.stringify([{tenantId,locationId,country:'TH'}])};
export function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec(`
 CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,timezone TEXT);
 INSERT INTO stock_settings VALUES('tenant1','location1','Asia/Bangkok');
 CREATE TABLE restaurant_setup(id TEXT,organization_id TEXT,location_id TEXT,profile_json TEXT);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER,closing_cash INTEGER,expected_cash INTEGER,variance INTEGER,tenant_id TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,created_at TEXT,status TEXT,subtotal INTEGER,discount_total INTEGER,total INTEGER,tax INTEGER,payment_method TEXT,channel_id TEXT,partner_reference TEXT,receipt_number INTEGER,mode TEXT,refund_total INTEGER,tenant_id TEXT);
 CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,name TEXT,price INTEGER,quantity INTEGER,tenant_id TEXT);
 CREATE TABLE refunds(id TEXT PRIMARY KEY,order_id TEXT,item_id TEXT,quantity INTEGER,amount INTEGER,payment_method TEXT,created_at TEXT,reason TEXT,tenant_id TEXT);
 CREATE TABLE order_delivery_charges(order_id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,currency TEXT,tax_minor INTEGER,charged_minor INTEGER);
 CREATE TABLE order_delivery_charge_refunds(id TEXT PRIMARY KEY,order_id TEXT,tenant_id TEXT,location_id TEXT,amount_minor INTEGER,payment_method TEXT,reason TEXT,requested_by TEXT,approved_by TEXT,created_at TEXT);
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,complete INTEGER,per_item_cost_minor INTEGER,total_cost_minor INTEGER,tenant_id TEXT);
 CREATE TABLE sales_channels(id TEXT PRIMARY KEY,name TEXT,kind TEXT,tenant_id TEXT);
 CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY,shift_id TEXT,direction TEXT,amount INTEGER,place TEXT,description TEXT,recorded_by TEXT,created_at TEXT,tenant_id TEXT);
 CREATE TABLE shift_expense_reviews(movement_id TEXT PRIMARY KEY,classification TEXT,category TEXT);
 CREATE TABLE business_expenses(id TEXT PRIMARY KEY,receipt_date TEXT,amount_minor INTEGER,classification TEXT,category TEXT,description TEXT,tenant_id TEXT);
 CREATE TABLE shift_signoffs(shift_id TEXT PRIMARY KEY,labor_cost_minor INTEGER,staff_hours INTEGER,tenant_id TEXT);
 CREATE TABLE membership_settings(tenant_id TEXT PRIMARY KEY,enabled INTEGER);
 CREATE TABLE membership_members(id TEXT PRIMARY KEY,tenant_id TEXT,active INTEGER,first_name TEXT,mobile TEXT,email TEXT);
 INSERT INTO membership_settings VALUES('tenant1',1);
 INSERT INTO membership_members VALUES('member1','tenant1',1,'SecretName','123','private@example.invalid'),('member2','tenant1',0,'Inactive',NULL,NULL),('other','tenant2',1,'OtherTenant',NULL,NULL);
 INSERT INTO sales_channels VALUES('in-store','In-store','direct',NULL),('grab','Grab','partner',NULL);
 `);
 db.prepare('INSERT INTO restaurant_setup VALUES(?,?,?,?)').run('primary',tenantId,locationId,JSON.stringify({organizationId:tenantId,locationId,currency:'THB',timezone:'Asia/Bangkok'}));
 const ids=['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003'];
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?,?,?,NULL)').run(ids[0],'2025-12-31T10:00:00.000Z','2026-01-01T19:00:00.000Z',0,800,800,0);
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?,?,?,NULL)').run(ids[1],'2026-01-01T10:00:00.000Z','2026-01-01T19:00:00.000Z',200,1100,1100,0);
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?,?,?,NULL)').run(ids[2],'2026-01-02T10:00:00.000Z',null,0,null,null,null);
 const order=(id,shift,at,subtotal,discount,total,payment,channel,receipt)=>db.prepare("INSERT INTO orders VALUES(?,?,?,'paid',?,?,?,0,?,?,NULL,?,'takeaway',0,NULL)").run(id,shift,at,subtotal,discount,total,payment,channel,receipt);
 order('old',ids[0],'2025-12-31T18:30:00.000Z',900,0,900,'Cash','in-store',1);
 order('o1',ids[1],'2026-01-01T18:30:00.000Z',1000,100,1200,'Cash','in-store',2);
 order('o2',ids[1],'2026-01-01T18:35:00.000Z',500,0,500,'Partner','grab',3);
 order('o3',ids[2],'2026-01-02T11:00:00.000Z',800,0,800,'QR','in-store',4);
 const line=(id,o,qty,cost)=>{db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,NULL)').run(id,o,'Item',500,qty);db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,1,?,?,NULL)').run(id,cost,cost*qty)};
 line('i0','old',1,100);line('i1','o1',2,100);line('i2','o2',1,80);line('i3','o3',1,50);
 const refund=(id,o,i,amt,method)=>db.prepare('INSERT INTO refunds VALUES(?,?,?,1,?,?,?,\'reviewed\',NULL)').run(id,o,i,amt,method,'2026-01-02T12:00:00.000Z');
 refund('r0','old','i0',100,'Cash');refund('r1','o1','i1',50,'Cash');refund('r2','o2','i2',200,'Partner');
 db.prepare('INSERT INTO order_delivery_charges VALUES(?,?,?,?,?,?)').run('o1',tenantId,locationId,'THB',0,200);
 db.prepare('INSERT INTO order_delivery_charge_refunds VALUES(?,?,?,?,?,?,?,?,?,?)').run('fr1','o1',tenantId,locationId,100,'Cash','fee refund','staff','owner','2026-01-02T12:01:00.000Z');
 db.prepare("INSERT INTO shift_cash_movements VALUES('m1',?,'out',50,'supplier','expense','staff',?,NULL)").run(ids[1],'2026-01-01T18:00:00.000Z');
 db.exec("INSERT INTO shift_expense_reviews VALUES('m1','business','Cleaning & Hygiene');INSERT INTO business_expenses VALUES('e1','2026-01-01',300,'business','Rent & Property','rent',NULL),('overlap','2026-01-01',50,'business','Cleaning & Hygiene','same amount',NULL),('personal','2026-01-01',100,'personal','Other','personal',NULL),('prior','2025-12-15',700,'business','Rent & Property','rent',NULL)");
 return {db,ids};
}
const build=(db,period='month',more={})=>buildBusinessOverview({db,user:owner,tenantId,locationId,clock,period,env,...more});
test('month/year opening-date grain, midnight and late refund same order day; exact sums, signed channels, prepared COGS',()=>{
 const {db}=fixture();const before=db.prepare('SELECT total_changes() n').get().n;
 for(const p of ['month','year']){const x=build(db,p);assert.equal(x.range.startDate,'2026-01-01');assert.equal(x.range.endDateExclusive,'2026-01-03');assert.equal(x.metrics.grossSales.value,2500);assert.equal(x.metrics.refunds.value,350);assert.equal(x.metrics.netSales.value,2050);assert.equal(x.metrics.totalOrders.value,3);assert.equal(x.metrics.averageOrderValue.value,683);assert.equal(x.metrics.netSales.status,'partial');assert.equal(x.metrics.cogs.value,330);assert.equal(x.trend.value.reduce((n,r)=>n+(r.netSales??0),0),2050);assert.equal(x.channels.value.reduce((n,r)=>n+r.netSales,0),2050);assert.equal(x.channels.value.find(r=>r.id==='grab').netSales,300);assert.equal(x.profitLoss.value.grossProfit,1720);assert.equal(x.profitLoss.value.netProfit,null);assert.ok(Number.isSafeInteger(x.profitLoss.value.knownProfit))}
 assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
});
test('day exact opening-date selection, open shift partial, no previous shift leakage',()=>{const {db}=fixture(),x=build(db,'day');assert.equal(x.metrics.netSales.value,800);assert.equal(x.metrics.refunds.value,0);assert.equal(x.metrics.totalOrders.value,1);assert.equal(x.trend.value[0].date,'2026-01-02T18:00');assert.equal(x.trend.value.length,1);assert.equal(x.metrics.cogs.value,50);assert.equal(x.metrics.averageOrderTime.value,null)});
test('no recorded shift produces unknown not zero; actual empty closed shift gives zero orders and null AOV',()=>{const {db}=fixture();const missing=build(db,'day',{clock:()=>Date.parse('2026-02-01T12:00:00Z')});assert.equal(missing.metrics.netSales.value,null);db.prepare("INSERT INTO shifts VALUES('empty','2026-02-01T10:00:00.000Z','2026-02-01T11:00:00.000Z',0,0,0,0,NULL)").run();const x=build(db,'day',{clock:()=>Date.parse('2026-02-01T12:00:00Z')});assert.equal(x.metrics.netSales.value,0);assert.equal(x.metrics.totalOrders.value,0);assert.equal(x.metrics.averageOrderValue.value,null)});
test('expense classified known subtotal, overlap/personal held, six calendar months/current MTD',()=>{const {db}=fixture(),x=build(db);assert.equal(x.metrics.expenses.value,350);assert.equal(x.metrics.expenses.status,'partial');assert.equal(x.expenses.value.length,6);const jan=x.expenses.value.at(-1),dec=x.expenses.value.at(-2);assert.deepEqual(jan,{month:'2026-01',monthEnd:'2026-01-31',throughDate:'2026-01-02',status:'partial',total:350});assert.equal(dec.total,700);assert.equal(x.expenses.value[0].total,null);assert.equal(x.profitLoss.value.operatingExpenses,350)});
test('last five distinct trading dates, open day partial, exact cash refund counted once, no staff evidence',()=>{const {db,ids}=fixture(),x=build(db);assert.deepEqual(x.shiftBalance.value.map(r=>r.date),['2026-01-02','2026-01-01','2025-12-31']);const [open,day]=x.shiftBalance.value;assert.equal(open.status,'partial');assert.equal(open.variance,null);assert.equal(day.shiftId,ids[1]);assert.equal(day.variance,0);assert.equal(day.status,'balanced');assert.equal(day.openedAt,'2026-01-01T10:00:00.000Z');assert.ok(!JSON.stringify(x.shiftBalance).includes('staff'));assert.deepEqual(x.scope,{tenantId,locationId});db.exec("UPDATE shifts SET expected_cash=999 WHERE id='"+ids[1]+"'");assert.equal(build(db).shiftBalance.value[1].status,'unavailable')});
test('multiple same-day shifts aggregate once without false balance on offsetting differences',()=>{const {db,ids}=fixture();const a='00000000-0000-4000-8000-000000000004',b='00000000-0000-4000-8000-000000000005';db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?,?,?,NULL)').run(a,'2026-01-01T08:00:00.000Z','2026-01-01T09:00:00.000Z',0,100,0,100);db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?,?,?,NULL)').run(b,'2026-01-01T09:00:00.000Z','2026-01-01T10:00:00.000Z',100,0,100,-100);const row=build(db).shiftBalance.value[1];assert.equal(row.shiftId,null);assert.equal(row.shiftCount,3);assert.deepEqual(new Set(row.shiftIds),new Set([a,b,ids[1]]));assert.equal(row.variance,0);assert.equal(row.status,'difference');assert.equal(row.shiftDifferenceCount,2);db.prepare('UPDATE shifts SET closed_at=? WHERE id=?').run('2025-12-31T01:00:00.000Z',a);assert.equal(build(db).shiftBalance.value[1].status,'unavailable')});
test('membership only count, activation and location coverage; no PII in result',()=>{const {db}=fixture(),x=build(db);assert.equal(x.metrics.members.value,1);assert.ok(!JSON.stringify(x).includes('SecretName'));assert.ok(!JSON.stringify(x).includes('private@example.invalid'));assert.equal(build(db,'month',{env:{}}).metrics.members.value,null);const partial=build(db,'month',{user:{...owner,businessLocationCount:2}});assert.equal(partial.coverage.scope,'location');assert.equal(partial.metrics.members.value,null)});
test('missing recipe snapshot or paid order without lines cannot show zero financial COGS',()=>{const {db}=fixture();db.exec("DELETE FROM order_item_cost_snapshots WHERE order_item_id='i1'");assert.equal(build(db).metrics.cogs.value,null);db.exec("DELETE FROM order_items WHERE id='i1'");assert.equal(build(db).metrics.cogs.value,null)});
test('owner-only scope, mixed tenant/location and unverified locale fail closed',()=>{const {db}=fixture();for(const user of [{...owner,role:'Manager'}, {...owner,tenantId:'other'}, {...owner,onboardingLocationId:'other'}, {...owner,device:{}}])assert.throws(()=>build(db,'month',{user}),{status:403});db.exec("UPDATE orders SET tenant_id='tenant2' WHERE id='old'");assert.throws(()=>build(db),{status:409});db.exec("UPDATE orders SET tenant_id=NULL;UPDATE restaurant_setup SET profile_json='{}'");assert.throws(()=>build(db),{status:409})});
test('read-only route exact period and no client tenant/date overrides',()=>{const {db}=fixture();let out;const args={db,user:owner,tenantId,locationId,res:{},send:(r,status,data)=>out={status,data},env};handleBusinessOverview({...args,method:'POST',url:new URL('http://localhost/reports/business-overview?period=day')});assert.equal(out.status,405);handleBusinessOverview({...args,method:'GET',url:new URL('http://localhost/reports/business-overview?period=day&tenantId=t2')});assert.equal(out.status,400);handleBusinessOverview({...args,method:'GET',url:new URL('http://localhost/reports/business-overview?period=year')});assert.equal(out.status,200)});

test('day cohort hourly chart retains late after-midnight original sale and refunds in exact original hour',()=>{const {db}=fixture(),x=build(db,'day',{clock:()=>Date.parse('2026-01-01T13:00:00Z')});assert.equal(x.trendBasis,'order-hour-refunds-original-sale');assert.equal(x.metrics.netSales.value,1250);assert.deepEqual(x.trend.value,[{date:'2026-01-02T01:00',netSales:1250,grossSales:1700,refunds:350,totalOrders:2}]);});
