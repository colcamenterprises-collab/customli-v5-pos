import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {collectFraudFinanceExceptions,readFraudFinanceEvidence} from '../fraud-finance-reconcile.mjs';
const db=new DatabaseSync(':memory:');
db.exec(`CREATE TABLE shifts(id TEXT,tenant_id TEXT,opened_at TEXT,closed_at TEXT);
CREATE TABLE orders(id TEXT,tenant_id TEXT,shift_id TEXT,created_at TEXT,channel_id TEXT,partner_reference TEXT,payment_method TEXT,status TEXT,total INTEGER,discount_total INTEGER,refund_total INTEGER);
CREATE TABLE sales_channels(id TEXT,name TEXT);
CREATE TABLE fraud_sale_attribution(order_id TEXT,tenant_id TEXT,location_id TEXT,staff_id TEXT,device_id TEXT,shift_id TEXT);
CREATE TABLE fraud_shift_openings(shift_id TEXT,tenant_id TEXT,location_id TEXT);
CREATE TABLE fraud_finance_policy(tenant_id TEXT,location_id TEXT,approval_threshold_minor INTEGER);
CREATE TABLE fraud_audit_events(id TEXT,tenant_id TEXT,location_id TEXT,actor_id TEXT,device_id TEXT,shift_id TEXT,event_type TEXT,server_timestamp TEXT,revised_json TEXT,original_json TEXT,sequence INTEGER);
INSERT INTO shifts VALUES('s','t','2026-12-25T10:00:00.000Z','2026-12-25T20:00:00.000Z'),('other','other','2026-12-25T10:00:00.000Z','2026-12-25T20:00:00.000Z');
INSERT INTO sales_channels VALUES('grab','GrabFood'),('direct','In-store');
INSERT INTO fraud_shift_openings VALUES('s','t','l');INSERT INTO fraud_finance_policy VALUES('t','l',1000);`);
const ts='2026-12-25T12:00:00.000Z',scope={tenantId:'t',locationId:'l',currency:'THB'},range={from:'2026-12-24T17:00:00.000Z',to:'2026-12-25T17:00:00.000Z'},base={db,...scope,...range};
for(const [id,c,ref,method,total,discount] of [['g1','grab','GF-450','Cash',10000,500],['g2','grab','Gf450','Partner',10000,0],['g3','grab','GF-151','Partner',11000,1000],['q1','direct',null,'QR',1000,0],['q2','direct',null,'QR',2000,0],['q3','direct',null,'QR',3000,0],['q4','direct',null,'QR',4000,0]]){
 db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,'t','s',ts,c,ref,method,'paid',total,discount,0);
 db.prepare('INSERT INTO fraud_sale_attribution VALUES(?,?,?,?,?,?)').run(id,'t','l','staff','device','s');
}
db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('foreign','other','other',ts,'grab','SECRET','Partner','paid',1234,0,0);
for(let i=1;i<=2;i++)db.prepare('INSERT INTO fraud_audit_events VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('cash'+i,'t','l','staff','device','s','cash.movement',ts,JSON.stringify({direction:'out',amountMinor:600}),JSON.stringify(null),i);
let r=collectFraudFinanceExceptions(base);
assert.ok(r.exceptions.some(e=>e.type==='cash_movement_repeated_above_review_limit'));
assert.ok(r.exceptions.some(e=>e.type==='grab_possible_duplicate'));
assert.equal(r.sources.find(s=>s.id==='qr_bank').status,'unavailable');
assert.equal(r.exceptions.some(e=>e.type==='qr_sale_missing_bank_deposit'),false);
const statement=(id,reference,referenceKind='stable',gross=11000,discount=0)=>({...scope,type:'order',id,reference,referenceKind,serviceDate:'2026-12-25',grossMinor:gross,merchantDiscountMinor:discount,refundMinor:0,partnerCreditMinor:0,feesMinor:1000,feeTaxMinor:0,netMinor:gross-discount-1000});
const settlementReader=()=>({status:'ready',financeRows:[statement('f1','GF-151','stable',11000,0),statement('f2','GF-450','short',10000,0),statement('f3','GF-999','stable',2200,0),{...statement('foreign','SECRET'),tenantId:'other'}]});
const bankReader=()=>({...scope,status:'ready',sourceKind:'bank_deposit_feed',completeShiftIds:['s'],deposits:[
 {...scope,id:'deposit1',sourceKind:'bank_deposit',amountMinor:900,postedAt:ts,orderId:'q1'},
 {...scope,id:'deposit2',sourceKind:'bank_deposit',amountMinor:4000,postedAt:ts,orderId:'q4'},
 {...scope,id:'deposit3',sourceKind:'bank_deposit',amountMinor:4000,postedAt:ts,orderId:'q4'},
 {...scope,id:'deposit-other',sourceKind:'bank_deposit',amountMinor:300,postedAt:ts}
]});
r=collectFraudFinanceExceptions({...base,settlementReader,bankReader});
const types=r.exceptions.map(e=>e.type);
for(const t of ['grab_amount_mismatch','grab_statement_order_unmatched','grab_pos_unmatched_statement','qr_amount_mismatch','qr_sale_missing_bank_deposit','qr_multiple_bank_deposit_refs','qr_bank_deposit_unmatched'])assert.ok(types.includes(t),t);
assert.ok(!r.exceptions.some(e=>JSON.stringify(e).includes('SECRET')));
assert.equal(r.exceptions.filter(e=>e.type==='qr_sale_missing_bank_deposit').length,2);
const noCoverage=collectFraudFinanceExceptions({...base,bankReader:()=>({...bankReader(),completeShiftIds:[]})});
assert.ok(!noCoverage.exceptions.some(e=>e.type==='qr_sale_missing_bank_deposit'));
const screenshot=collectFraudFinanceExceptions({...base,bankReader:()=>({...bankReader(),deposits:[{...bankReader().deposits[0],sourceKind:'screenshot'}]})});
assert.equal(screenshot.sources.find(s=>s.id==='qr_bank').status,'unavailable');
const duplicated=collectFraudFinanceExceptions({...base,bankReader:()=>({...bankReader(),deposits:[bankReader().deposits[0],bankReader().deposits[0]]})});
assert.equal(duplicated.sources.find(s=>s.id==='qr_bank').status,'unavailable');
const specific=collectFraudFinanceExceptions({...base,shiftId:'s',settlementReader});
assert.ok(!specific.exceptions.some(e=>e.type==='grab_statement_order_unmatched'));
const first=collectFraudFinanceExceptions({...base,settlementReader,bankReader});const again=collectFraudFinanceExceptions({...base,settlementReader,bankReader});assert.deepEqual(first,again);
console.log('PASS read-only reconciliation: exact scope/date, cash splitting review, Grab alias duplicate, statement mismatch/unmatched with no completeness claim, QR independent explicit refs, wrong amount/missing/duplicate/unmatched deposits, incomplete/screenshot/duplicate-bank-ID deny, deterministic exception IDs, no cross-tenant leakage.');

db.exec('ALTER TABLE orders ADD COLUMN receipt_number INTEGER; ALTER TABLE fraud_audit_events ADD COLUMN reason TEXT; ALTER TABLE fraud_audit_events ADD COLUMN authorized_by TEXT');
const owner={role:'Owner',tenantId:'t',printLocationVerified:true};
const ev={...base,user:owner,settlementReader,bankReader};
assert.equal(readFraudFinanceEvidence({...ev,kind:'pos_order',id:'q1'}).record.amountMinor,1000);
assert.equal(readFraudFinanceEvidence({...ev,kind:'pos_order',id:'foreign'}),null);
assert.equal(readFraudFinanceEvidence({...ev,kind:'fraud_audit',id:'cash1'}).record.type,'cash.movement');
assert.equal(readFraudFinanceEvidence({...ev,kind:'grab_statement',id:'f3'}).record.grossMinor,2200);
assert.equal(readFraudFinanceEvidence({...ev,kind:'bank_deposit',id:'deposit-other'}).record.amountMinor,300);
assert.throws(()=>readFraudFinanceEvidence({...ev,user:{...owner,role:'Cashier'},kind:'pos_order',id:'q1'}),/owner/i);
console.log('PASS direct scoped owner evidence: audited event and POS order, Grab normalized statement, independent bank deposit; cross-tenant and staff denied.');

// Additional adversarial provider/attribution cases. Synthetic records only;
// ensure source evidence, even when partial, is not a confirmed financial loss.
const beforeNew=db.prepare('SELECT * FROM orders ORDER BY id').all();
const paired=readFraudFinanceEvidence({...ev,kind:'pos_order',id:'g3'}).record.grabSettlement;
assert.equal(paired.statementStatus,'reconciled');assert.equal(paired.matchBasis,'short_reference_operational_date_and_gross');assert.equal(paired.statementId,'f1');assert.equal(paired.feesMinor,1000);assert.equal(paired.providerNetMinor,10000);assert.equal(paired.preFeeDifferenceMinor,1000);assert.equal(paired.netDifferenceMinor,0);assert.equal(paired.bankSettlementStatus,'unverified');assert.equal(paired.statementCoverage,'unverified');
const unmatchedAmount=collectFraudFinanceExceptions({...base,settlementReader}).exceptions.find(e=>e.type==='grab_statement_order_unmatched'&&e.evidence.id==='f3');assert(unmatchedAmount);assert(!Object.hasOwn(unmatchedAmount,'financialExposureMinor'));
const missingSource=readFraudFinanceEvidence({...ev,settlementReader:null,kind:'pos_order',id:'g3'}).record.grabSettlement;assert.equal(missingSource.statementStatus,'unavailable');assert(!Object.hasOwn(missingSource,'feesMinor'));
assert.deepEqual(db.prepare('SELECT * FROM orders ORDER BY id').all(),beforeNew);
console.log('PASS matched owner evidence shows documented fees/net/pre-fee difference; partial unmatched exposure omitted; absent provider not zero.');
const addOrder=(id,shift,reference,location='l',method='Partner',created=ts,total=11000,discount=1000)=>{
 db.prepare('INSERT INTO orders(id,tenant_id,shift_id,created_at,channel_id,partner_reference,payment_method,status,total,discount_total,refund_total,receipt_number) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'t',shift,created,'grab',reference,method,'paid',total,discount,0,99);
 if(location!==null)db.prepare('INSERT INTO fraud_sale_attribution VALUES(?,?,?,?,?,?)').run(id,'t',location,'staff','device',shift);
};
// A same-tenant different location and an unattributed legacy row cannot
// create a duplicate or invalidate a legitimate matched reference.
addOrder('other-location','s','GF151','other-loc','Cash');addOrder('legacy','s','GF151',null,'Cash');
const scopeSafe=collectFraudFinanceExceptions({...base,settlementReader});
assert(scopeSafe.exceptions.some(e=>e.type==='grab_amount_mismatch'&&e.evidence.id==='g3'));assert(!scopeSafe.exceptions.some(e=>['other-location','legacy'].includes(e.evidence.id)));
assert.equal(readFraudFinanceEvidence({...ev,kind:'pos_order',id:'other-location'}),null);assert.equal(readFraudFinanceEvidence({...ev,kind:'pos_order',id:'legacy'}),null);
addOrder('no-reference','s',null,'l','Cash');const localOnly=collectFraudFinanceExceptions(base);assert(localOnly.exceptions.some(e=>e.type==='grab_pos_reference_missing'&&e.evidence.id==='no-reference'));assert(!localOnly.exceptions.some(e=>e.type==='grab_statement_order_unmatched'));
console.log('PASS exact location attribution excludes foreign-location and legacy receipts; local missing reference review only.');
// Same short code across sibling shifts on the same opening date is ambiguous
// even on a shift-specific report; provider labeling GF as stable cannot bypass day/gross matching.
db.prepare('INSERT INTO shifts VALUES(?,?,?,?)').run('sibling','t','2026-12-25T15:00:00.000Z','2026-12-25T21:00:00.000Z');addOrder('sibling-pos','sibling','gf151','l','Partner','2026-12-25T18:30:00.000Z');
const scopedShift=collectFraudFinanceExceptions({...base,shiftId:'s',settlementReader});
assert(scopedShift.exceptions.some(e=>e.type==='grab_possible_duplicate'&&e.evidence.id==='g3'));assert(!scopedShift.exceptions.some(e=>e.type==='grab_amount_mismatch'&&e.evidence.id==='g3'));assert(!scopedShift.exceptions.some(e=>e.evidence.id==='sibling-pos'));
assert.equal(readFraudFinanceEvidence({...ev,kind:'pos_order',id:'g3'}).record.grabSettlement.statementStatus,'unreconciled');
addOrder('overnight','s','GF-777','l','Partner','2026-12-25T18:30:00.000Z',6500,0);
const overnightSource=()=>({status:'ready',financeRows:[statement('overnight-provider','GF777','stable',6500,0)]});
const overnightEvidence=readFraudFinanceEvidence({...ev,settlementReader:overnightSource,kind:'pos_order',id:'overnight'}).record.grabSettlement;assert.equal(overnightEvidence.statementStatus,'reconciled');assert.equal(overnightEvidence.statementServiceDate,'2026-12-25');
const mismatchSource=()=>({status:'ready',financeRows:[statement('wrong-gross','GF777','stable',6600,0)]});
const mismatch=collectFraudFinanceExceptions({...base,settlementReader:mismatchSource});
assert(!mismatch.exceptions.some(e=>e.type==='grab_amount_mismatch'&&e.evidence.id==='overnight'));
assert(mismatch.exceptions.some(e=>e.type==='grab_statement_order_unmatched'&&e.evidence.id==='wrong-gross'&&!Object.hasOwn(e,'financialExposureMinor')));
console.log('PASS sibling shift ambiguity; Bangkok opening-date after midnight; conservative short reference gross mismatch, no confirmed loss.');
// Long manually entered external references may be exact matches, not proof
// of imported identity. Explicitly report statement service day disagreement.
db.prepare('INSERT INTO shifts VALUES(?,?,?,?)').run('nextday','t','2026-12-26T10:00:00.000Z','2026-12-26T20:00:00.000Z');addOrder('long-reference','nextday','long-id-123','l','Cash','2026-12-26T12:00:00.000Z',5000,0);
const twoDays={...base,to:'2026-12-26T17:00:00.000Z'},longSource=()=>({status:'ready',financeRows:[statement('long-provider','long-id-123','stable',5000,0)]});
const longReview=collectFraudFinanceExceptions({...twoDays,settlementReader:longSource});
assert(longReview.exceptions.some(e=>e.type==='grab_service_date_review'&&e.evidence.id==='long-reference'));assert(longReview.exceptions.some(e=>e.type==='grab_payment_classification'&&e.evidence.id==='long-reference'));
const longEvidence=readFraudFinanceEvidence({...ev,...twoDays,settlementReader:longSource,kind:'pos_order',id:'long-reference'}).record.grabSettlement;assert.equal(longEvidence.matchBasis,'exact_reference_review');assert.equal(longEvidence.bankSettlementStatus,'unverified');
for(const financeRows of [[statement('bad','GF777'),statement('bad','GF777')],[{...statement('bad','GF777'),currency:'USD'}],[{...statement('bad','GF777'),netMinor:1}]]){
 const bad=collectFraudFinanceExceptions({...base,settlementReader:()=>({status:'ready',financeRows})});assert.equal(bad.sources.find(x=>x.id==='grab_statement').status,'unavailable');assert(!bad.exceptions.some(e=>['grab_amount_mismatch','grab_statement_order_unmatched'].includes(e.type)));
}
console.log('PASS exact reference date/payment review, malformed or duplicate provider evidence fail closed, payout link remains unverified.');
