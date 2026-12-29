import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateShiftReconciliation,handleShiftReconciliation} from '../shift-reconciliation.mjs';
import {installDailyCloseOwnerAuditGuards} from '../daily-close-owner.mjs';
import {migrateSalesChannels} from '../sales-channels.mjs';
import {permitsStaffRequest} from '../staff-app-access.mjs';

function fixture({guard=true}={}){const db=new DatabaseSync(':memory:');db.exec(`CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,sales_enabled INTEGER,timezone TEXT); INSERT INTO stock_settings VALUES('t','l',1,'Asia/Bangkok');
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opening_cash INTEGER NOT NULL,closing_cash INTEGER,opened_at TEXT,closed_at TEXT);
 CREATE TABLE products(id TEXT PRIMARY KEY,price INTEGER NOT NULL);
 CREATE TABLE order_items(id TEXT PRIMARY KEY);
 CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT NOT NULL,channel_id TEXT,payment_method TEXT NOT NULL,total INTEGER NOT NULL,discount_total INTEGER NOT NULL,status TEXT NOT NULL);
 CREATE TABLE refunds(id TEXT PRIMARY KEY,order_id TEXT NOT NULL,payment_method TEXT NOT NULL,amount INTEGER NOT NULL);
 CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY,shift_id TEXT NOT NULL,direction TEXT NOT NULL,amount INTEGER NOT NULL);
 INSERT INTO shifts VALUES('night',10000,12000,'2026-12-05T17:00:00+07:00','2026-12-06T03:00:00+07:00');
 INSERT INTO orders VALUES('cash','night','direct','Cash',10000,1000,'paid'),('partner','night','delivery','Partner',20000,0,'refunded');
 INSERT INTO refunds VALUES('refund','partner','Partner',2000);
 INSERT INTO shift_cash_movements VALUES('expense','night','out',1000);`);migrateSalesChannels(db);migrateShiftReconciliation(db);if(guard)installDailyCloseOwnerAuditGuards(db);
 db.exec("UPDATE sales_channels SET id='direct',name='Direct' WHERE id='in-store'; INSERT INTO sales_channels(id,name,kind,active,is_default,created_at,updated_at) VALUES('delivery','Delivery','partner',1,0,'now','now'),('disabled','Disabled','partner',0,0,'now','now');");return db}
const staff={id:'staff',role:'Cashier',tenantId:'t',device:{locationId:'l'},permissions:new Set(['operations.closing.reconcile'])};
const owner={id:'owner',role:'Owner',tenantId:'t',onboardingLocationId:'l',permissions:new Set(['operations.closing.reconcile','operations.closing.financial'])};
function call(db,user,path,method='GET',body={}){let result;const prevT=process.env.PLATFORM_TENANT_ID,prevL=process.env.PLATFORM_LOCATION_ID;if(!user.device){process.env.PLATFORM_TENANT_ID='t';process.env.PLATFORM_LOCATION_ID='l'}try{handleShiftReconciliation(new URL('https://example.test/v5/api/shift-reconciliation'+path),method,{writeHead(status){result={status}},end(raw){result.body=JSON.parse(raw)}},db,user,body);return result}finally{if(prevT===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=prevT;if(prevL===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=prevL}}
const payload={channels:{direct:{count:1,minor:9000},delivery:{count:1,minor:18000}},methods:{Cash:{count:1,minor:9000},Partner:{count:1,minor:18000}},cashMinor:17000,bankMinor:1000,bankReference:'deposit-123'};

test('staff draft and submission remain blind; owner sees separate channel and tender totals',()=>{const db=fixture();
 const start=call(db,staff,'/night');assert.equal(start.status,200);assert.deepEqual(start.body.available.channels.map(x=>x.id),['direct','delivery']);assert.equal(JSON.stringify(start.body).includes('expectedCash'),false);
 assert.equal(call(db,staff,'/night','PUT',payload).status,200);
 const blind=call(db,staff,'/night');assert.equal(JSON.stringify(blind.body).includes('expectedCash'),false);
 assert.equal(call(db,staff,'/night/report').status,403);
 assert.equal(call(db,staff,'/night/submit','POST',payload).status,200);
 assert.equal(call(db,staff,'/night','PUT',payload).status,409);
 const result=call(db,owner,'/night/report');assert.equal(result.status,200);
 assert.equal(result.body.system.expectedCashBeforeBankingMinor,18000);
 assert.equal(result.body.cashDifferenceMinor,0);
 assert.equal(result.body.system.channels.delivery.minor,18000);
 assert.equal(result.body.system.methods.Partner.minor,18000);
 assert.equal(result.body.system.methods.Cash.minor,9000);
 assert.equal(result.body.paymentDifference.Cash.minor,0);
 assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
});
test('tenant and location isolate reconciliation, and submitted values are immutable',()=>{const db=fixture();call(db,staff,'/night/submit','POST',payload);
 assert.equal(call(db,owner,'').body.reconciliations.length,1);
 assert.equal(call(db,staff,'').status,403);
 const otherTenant={...owner,tenantId:'other'},otherLocation={...owner,device:{locationId:'other'}};
 assert.equal(call(db,otherTenant,'').status,403);
 assert.equal(call(db,otherLocation,'').status,403);
 assert.equal(call(db,otherTenant,'/night/report').status,403);
 assert.equal(call(db,otherLocation,'/night/report').status,403);
 assert.equal(call(db,staff,'/night/submit','POST',{...payload,cashMinor:1}).status,200);
 assert.equal(call(db,owner,'/night/report').body.staff.cashMinor,17000);
});
test('API gateway denies blind staff access to expected figures',()=>{
 const permissions=new Set(['applications.pos','operations.closing.reconcile']);
 const request=path=>permitsStaffRequest({permissions,mode:'POS',path,method:'GET',query:new URLSearchParams(),body:{}});
 assert.equal(request('/shift-reconciliation/night'),true);
 assert.equal(request('/shift-reconciliation/night/report'),false);
 assert.equal(request('/stock-control/variance/anything'),false);
 const kitchen=new Set(['applications.kds','operations.closing.checklist']);
 assert.equal(permitsStaffRequest({permissions:kitchen,mode:'KDS',path:'/stock-control/shift/s1',method:'GET',query:new URLSearchParams()}),true);
 assert.equal(permitsStaffRequest({permissions:kitchen,mode:'KDS',path:'/stock-control/variance/s1',method:'GET',query:new URLSearchParams()}),false);
 const countOnly=new Set(['applications.pos','operations.stock.count']);
 assert.equal(permitsStaffRequest({permissions:countOnly,mode:'POS',path:'/stock-control/items',method:'GET',query:new URLSearchParams()}),true);
 assert.equal(permitsStaffRequest({permissions:countOnly,mode:'POS',path:'/stock-control/variance/anything',method:'GET',query:new URLSearchParams()}),false);
 const approver=new Set(['applications.dashboard','operations.stock.approve']);
 assert.equal(permitsStaffRequest({permissions:approver,mode:'DASHBOARD',path:'/stock-control/requisitions/example/approve',method:'POST',query:new URLSearchParams()}),true);
});

test('location configuration disables blind sales submissions at the API',()=>{
 const db=fixture();db.exec("UPDATE stock_settings SET sales_enabled=0 WHERE tenant_id='t' AND location_id='l'");
 assert.equal(call(db,staff,'/night','PUT',payload).status,409);
 assert.equal(call(db,staff,'/night','GET').status,200);
 db.exec("INSERT INTO stock_settings VALUES('t','two',1,'Asia/Bangkok')");
 assert.equal(call(db,{...staff,device:{locationId:'two'}},'/night','PUT',payload).status,200);
});

test('a rejected staff edit leaves the good draft intact and does not submit it',()=>{
 const db=fixture();
 assert.equal(call(db,staff,'/night','PUT',payload).status,200);
 const prior=call(db,staff,'/night').body.reconciliation;
 const bad={...payload,channels:{...payload.channels,disabled:{count:1,minor:1}}};
 assert.equal(call(db,staff,'/night/submit','POST',bad).status,400);
 assert.equal(call(db,staff,'/night','PUT',{...payload,cashMinor:-1}).status,400);
 assert.deepEqual(call(db,staff,'/night').body.reconciliation,prior);
 assert.equal(call(db,staff,'/night/submit','POST',payload).status,200);
});


test('saved sales channels build a single non-overlapping close and retain the shift start date',()=>{
 const db=fixture();
 db.exec("INSERT INTO sales_channels VALUES('online','Online','direct',1,0,'now','now'),('qrpartner','QR delivery','partner',1,0,'now','now'); INSERT INTO orders(id,shift_id,channel_id,payment_method,total,discount_total,status) VALUES('online-cash','night','online','Cash',2400,0,'paid'),('qrpartner-qr','night','qrpartner','QR',1400,0,'paid'); INSERT INTO refunds VALUES('online-refund','online-cash','Cash',400);");
 const start=call(db,staff,'/night');
 assert.deepEqual(start.body.available.revenueSources.map(r=>r.label),['Cash','QR','Online','Delivery','QR delivery']);
 const receipts={sources:{'payment:Cash':{count:1,minor:9000},'payment:QR':{count:0,minor:0},'channel:delivery':{count:1,minor:18000},'channel:online':{count:1,minor:2000},'channel:qrpartner':{count:1,minor:1400}},cashMinor:20000};
 const draft=call(db,staff,'/night','PUT',receipts);
 assert.equal(draft.status,200);
 assert.equal(call(db,staff,'/night','PUT',payload).status,409);
 assert.equal(call(db,staff,'/night/report').status,403);
 assert.equal(call(db,staff,'/night/submit','POST',receipts).status,200);
 const list=call(db,owner,'');
 assert.equal(list.body.reconciliations[0].opened_at,'2026-12-05T17:00:00+07:00');
 assert.equal(list.body.reconciliations[0].closed_at,'2026-12-06T03:00:00+07:00');
 const report=call(db,owner,'/night/report');
 assert.deepEqual(report.body.system.sources,{'payment:Cash':{count:1,minor:9000},'channel:delivery':{count:1,minor:18000},'channel:online':{count:1,minor:2000},'channel:qrpartner':{count:1,minor:1400}});
 assert.equal(Object.values(report.body.system.sources).reduce((sum,r)=>sum+r.count,0),4);
 assert.ok(Object.values(report.body.sourceDifference).every(r=>r.minor===0&&r.receipts===0));
 assert.equal(report.body.staff.sources['channel:online'].label,'Online');
 assert.equal(report.body.staff.cashMinor,12000,'Use the captured POS count, never a Dashboard override');
 assert.equal(report.body.cashDifferenceMinor,-8000);
 assert.ok(!Object.hasOwn(call(db,staff,'/night').body.reconciliation.payload,'cashMinor'));
 assert.equal(call(db,{...staff,permissions:new Set([...staff.permissions,'operations.closing.financial'])},'/night/report').status,403);
 db.exec("UPDATE sales_channels SET name='Web store',active=0 WHERE id='online'");
 assert.equal(call(db,owner,'/night/report').body.staff.sources['channel:online'].label,'Online');
});

test('legacy drafts with entries are not overwritten by the new submission format',()=>{
 const db=fixture();
 assert.equal(call(db,staff,'/night','PUT',payload).status,200);
 assert.equal(call(db,staff,'/night','PUT',{sources:{},cashMinor:0}).status,409);
 assert.equal(call(db,staff,'/night').body.reconciliation.payload.bankMinor,1000);
});

test('cash banked is independent from POS closing cash and remains blind',()=>{
 const db=fixture();
 db.exec("UPDATE shifts SET closed_at='2026-11-21T01:00:00Z' WHERE id='night'");
 const available=call(db,staff,'/night').body.available;
 const sources=Object.fromEntries(available.revenueSources.map(row=>[row.id,{count:0,minor:0}]));
 const entry={formVersion:2,sources};
 assert.equal(call(db,staff,'/night/submit','POST',entry).status,409);
 assert.equal(call(db,staff,'/night/submit','POST',{...entry,bankMinor:-1}).status,400);
 assert.equal(call(db,staff,'/night/submit','POST',{...entry,bankMinor:11500,cashMinor:99999}).status,200);
 const blind=call(db,staff,'/night').body.reconciliation.payload;
 assert.equal(blind.bankMinor,11500);assert.ok(!Object.hasOwn(blind,'cashMinor'));
 assert.equal(call(db,staff,'/night/report').status,403);
 const report=call(db,owner,'/night/report').body;
 assert.equal(report.staff.cashMinor,12000);assert.equal(report.staff.bankMinor,11500);
 assert.equal(report.cashDifferenceMinor,12000-report.system.expectedCashBeforeBankingMinor,'Do not double-count the money banked');
});

test('an explicit zero cash banked is accepted',()=>{
 const db=fixture();db.exec("UPDATE shifts SET closed_at='2026-11-21T01:00:00Z' WHERE id='night'");
 const sources=Object.fromEntries(call(db,staff,'/night').body.available.revenueSources.map(row=>[row.id,{count:0,minor:0}]));
 assert.equal(call(db,staff,'/night/submit','POST',{formVersion:2,sources,bankMinor:0}).status,200);
 const saved=call(db,staff,'/night').body.reconciliation.payload;
 assert.equal(saved.bankMinor,0);assert.ok(!Object.hasOwn(saved,'cashMinor'));
});

test('starting float and staff-reported refunds are saved independently and stay blind',()=>{
 const db=fixture();
 db.exec("UPDATE shifts SET opened_at='2026-12-02T17:00:00+07:00',closed_at='2026-12-03T03:00:00+07:00' WHERE id='night'");
 const worker={...staff,displayName:'Closing staff'};
 const available=call(db,worker,'/night').body.available;
 assert.equal(available.openingCashMinor,10000);
 assert.ok(!Object.hasOwn(available,'closingCashMinor'));
 const sources=Object.fromEntries(available.revenueSources.map(r=>[r.id,{count:1,minor:1000}]));
 const draft={formVersion:2,sources,bankMinor:0,reportedRefunds:[{amountMinor:2500,receiptNumber:'QA-010',reason:''}]};
 assert.equal(call(db,worker,'/night','PUT',draft).status,200);
 assert.equal(call(db,worker,'/night/submit','POST',draft).status,400);
 const submitted={...draft,reportedRefunds:[{amountMinor:2500,receiptNumber:'QA-010',reason:'Wrong item'},{amountMinor:100,receiptNumber:'QA-011',reason:'Correction'}]};
 assert.equal(call(db,worker,'/night/submit','POST',submitted).status,200);
 const saved=call(db,worker,'/night').body.reconciliation.payload;
 assert.deepEqual(saved.reportedRefunds,submitted.reportedRefunds);
 assert.equal(saved.completedBy,'Closing staff');
 assert.equal(saved.bankMinor,0);
 assert.ok(!Object.hasOwn(saved,'cashMinor'));
 assert.deepEqual(call(db,owner,'/night/report').body.staff.reportedRefunds,submitted.reportedRefunds);
 assert.equal(db.prepare('SELECT count(*) AS n FROM refunds').get().n,1);
});

test('two shifts on one restaurant date each retain their own form and same-shift retries do not duplicate',()=>{
 const db=fixture();
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?)').run('early',0,700,'2026-12-05T11:00:00+07:00','2026-12-05T14:00:00+07:00');
 db.exec("INSERT INTO orders(id,shift_id,channel_id,payment_method,total,discount_total,status) VALUES('early-cash','early','direct','Cash',9000,0,'paid'),('early-partner','early','delivery','Partner',18000,0,'paid')");
 const first=call(db,staff,'/night/submit','POST',payload);
 const earlyInput={...payload,bankMinor:700};
 const second=call(db,staff,'/early/submit','POST',earlyInput);
 assert.equal(first.status,200);assert.equal(second.status,200);
 assert.notEqual(first.body.reconciliation.id,second.body.reconciliation.id);
 const duplicate=call(db,staff,'/early/submit','POST',{...earlyInput,bankMinor:1});
 assert.equal(duplicate.body.reconciliation.id,second.body.reconciliation.id);
 assert.deepEqual(call(db,owner,'').body.reconciliations.map(r=>r.shift_id),['night','early']);
 assert.equal(call(db,owner,'/early/report').body.staff.bankMinor,700);
 assert.equal(call(db,owner,'/night/report').body.staff.bankMinor,1000);
});

test('owner correction and audited archive affect only the selected form, not the original POS or sibling shift',()=>{
 const db=fixture();
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?)').run('early',0,700,'2026-12-05T11:00:00+07:00','2026-12-05T14:00:00+07:00');
 db.exec("INSERT INTO orders(id,shift_id,channel_id,payment_method,total,discount_total,status) VALUES('early-cash','early','direct','Cash',9000,0,'paid'),('early-partner','early','delivery','Partner',18000,0,'paid')");
 call(db,staff,'/night/submit','POST',payload);call(db,staff,'/early/submit','POST',payload);
 const old=call(db,owner,'/night/report').body;
 const path='/night/manage', body={expectedUpdatedAt:old.updatedAt,reason:'Verified against deposit receipt',bankMinor:800};
 for(const who of [staff,{...owner,role:'Manager'}])assert.equal(call(db,who,path,'PATCH',body).status,403);
 assert.equal(call(db,{...owner,tenantId:'wrong'},path,'PATCH',body).status,403);
 assert.equal(call(db,owner,path,'PATCH',{...body,expectedUpdatedAt:'old'}).status,409);
 assert.equal(call(db,owner,path,'PATCH',body).status,200);
 const edited=call(db,owner,'/night/report').body;
 assert.equal(edited.staff.bankMinor,800);assert.deepEqual(edited.system,old.system);
 assert.equal(call(db,owner,'/early/report').body.staff.bankMinor,1000);
 assert.equal(call(db,owner,path+'/archive','POST',body).status,409);
 assert.equal(call(db,owner,path+'/archive','POST',{...body,expectedUpdatedAt:edited.updatedAt}).status,200);
 assert.equal(call(db,owner,'/night/report').status,404);
 assert.equal(call(db,staff,'/night/submit','POST',payload).status,404);
 assert.deepEqual(call(db,owner,'').body.reconciliations.map(r=>[r.shift_id,r.status]),[['night','archived'],['early','submitted']]);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shifts').get().n,2);
 assert.deepEqual(db.prepare("SELECT action FROM shift_reconciliation_audit WHERE action LIKE 'owner_%' ORDER BY rowid").all().map(r=>r.action),['owner_corrected','owner_archived']);
});

test('generic reconciliation migration and staff use never install owner audit schema',()=>{
 const db=fixture({guard:false});
 const triggerCount=()=>db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'daily_close_owner_audit_%'").get().n;
 assert.equal(triggerCount(),0);
 assert.equal(call(db,staff,'/night','PUT',payload).status,200);
 assert.equal(call(db,staff,'/night/submit','POST',payload).status,200);
 const prior=call(db,owner,'/night/report');assert.equal(prior.status,200);
 assert.equal(call(db,owner,'/night/manage','PATCH',{expectedUpdatedAt:prior.body.updatedAt,reason:'review',bankMinor:500}).status,503);
 assert.equal(call(db,owner,'/night/manage/archive','POST',{expectedUpdatedAt:prior.body.updatedAt,reason:'review'}).status,503);
 assert.equal(triggerCount(),0);assert.deepEqual(call(db,owner,'/night/report'),prior);
 installDailyCloseOwnerAuditGuards(db);assert.equal(triggerCount(),3);
 assert.equal(call(db,owner,'/night/manage','PATCH',{expectedUpdatedAt:prior.body.updatedAt,reason:'review',bankMinor:500}).status,200);
 assert.equal(call(db,owner,'/night/report').body.staff.bankMinor,500);
});
test('direct reconciliation financial report/list require explicit Manager finance and verified nondevice account',()=>{const db=fixture();assert.equal(call(db,staff,'/night/submit','POST',payload).status,200);const denied={...owner,role:'Manager',permissions:undefined};assert.equal(call(db,denied,'/night/report').status,403);assert.equal(call(db,denied,'').status,403);assert.equal(call(db,{...owner,device:{locationId:'l'}},'/night/report').status,403);const full={...owner,role:'Manager',permissions:new Set(['applications.dashboard','operations.closing.financial'])};assert.equal(call(db,full,'/night/report').status,200);assert.equal(call(db,full,'').status,200);db.exec("ALTER TABLE orders ADD COLUMN tenant_id TEXT;UPDATE orders SET tenant_id='wrong'");assert.equal(call(db,full,'/night/report').status,409)});
