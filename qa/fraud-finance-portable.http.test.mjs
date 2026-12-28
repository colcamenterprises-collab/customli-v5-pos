// Public source-gate fixture, disposable synthetic data only. Reuse the
// repository platform auth contract fixture; no actual Auth, bank or POS data.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const root=resolve(fileURLToPath(new URL('..',import.meta.url))),locationId=randomUUID(),data=mkdtempSync(join(tmpdir(),'customli-v5-fraud-finance-'));
const identity=await startPlatformAuthFixture({locationId}),tenantId=identity.tenantId;
const grants=['applications.pos','pos.order.create','pos.payment.process','pos.shift.open','pos.shift.close','pos.cash.manage','pos.payment.change','pos.discount.apply','pos.refund.process'];
const setRole=(role,permissions=grants)=>{identity.setRole(role);identity.setStaffAccess([{tenantId,locations:[locationId],permissions}]);};
const device={'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'POS'};
const children=[],dbs=[];
const key=()=>randomUUID();
async function reserve(){const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p}
async function runtime({enabled,subdir}){
 const port=await reserve(),dir=join(data,subdir),base='http://127.0.0.1:'+port+'/v5-test/api';
 // Explicit isolated environment rather than inheriting a live config.
 const env={PATH:process.env.PATH,HOME:data,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:tenantId,PLATFORM_LOCATION_ID:locationId,V5_REQUIRE_STAFF_ACCESS:'true',V5_FRAUD_FINANCE_SCOPE:enabled?tenantId+'/'+locationId:'',V5_FRAUD_FINANCE_CURRENCY:enabled?'THB':'',V5_FRAUD_DEDICATED_SCOPE:enabled?tenantId+'/'+locationId:'',V5_DRAWER_CONTROL_ENABLED:'0'};
 const child=spawn(process.execPath,['server.mjs'],{cwd:root,env,stdio:['ignore','pipe','pipe']});children.push(child);let logs='';child.stdout.on('data',v=>logs+=v);child.stderr.on('data',v=>logs+=v);
 const end=Date.now()+30000;let ready=false;while(Date.now()<end){if(child.exitCode!==null)break;try{if((await fetch(base+'/readyz')).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,50))}
 assert.ok(ready,'isolated POS readiness: '+logs);
 const db=new DatabaseSync(join(dir,'pos.sqlite'));dbs.push(db);
 const call=async(path,method='GET',body,headers=device)=>{const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+identity.token,...headers,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()}};
 return {call,db};
}
const eq=(r,n,label)=>{assert.equal(r.status,n,label+' '+JSON.stringify(r.body));return r.body};
try{
 setRole('Owner');const {call,db}=await runtime({enabled:true,subdir:'active'});
 assert.equal(eq(await call('/shift'),200,'active feature').fraudFinanceEnabled,true);
 const p=eq(await call('/fraud-finance/policy'),200,'owner policy');assert.equal(p.staffCashMovements,false);assert.equal(p.refundsEnabled,false);
 setRole('Staff');
 eq(await call('/shift/open','POST',{requestId:key(),openingCash:100}),403,'staff initial float denied');
 setRole('Owner');
 const open={requestId:key(),openingCash:100,reason:'Initial fixture float'};
 const s=eq(await call('/shift/open','POST',open),201,'owner establishes float').shift;
 assert.equal(s.tenant_id,tenantId);assert.equal(eq(await call('/shift/open','POST',open),200,'opening replay').shift.id,s.id);
 setRole('Staff');
 const movement={requestId:key(),shiftId:s.id,direction:'in',amountMinor:1000,reason:'Fixture cash-in',place:'Fixture till'};
 eq(await call('/shift/cash-movements','POST',movement),403,'staff movement initially disabled');
 setRole('Owner');
 const settings={...p,requestId:key(),staffCashMovements:true,approvalThresholdMinor:2000};
 eq(await call('/fraud-finance/policy','PATCH',settings),200,'owner grant and threshold');
 eq(await call('/fraud-finance/policy','PATCH',settings),409,'policy CAS conflict');
 setRole('Staff',grants.filter(g=>g!=='pos.cash.manage'));
 eq(await call('/shift/cash-movements','POST',movement),403,'no explicit grant');
 setRole('Staff');
 eq(await call('/shift/cash-movements','POST',{...movement,requestId:key(),amountMinor:0}),400,'zero amount cannot authorize');
 eq(await call('/shift/cash-movements','POST',{...movement,requestId:key(),amountMinor:2001}),403,'threshold');
 eq(await call('/shift/cash-movements','POST',{...movement,requestId:key(),direction:'out'}),400,'receipt required');
 const m=eq(await call('/shift/cash-movements','POST',movement),201,'committed cash movement');
 assert.equal(m.drawerAuthorization,null,'no simulated physical authorization');
 assert.equal(eq(await call('/shift/cash-movements','POST',movement),200,'identical retry').id,m.id);
 eq(await call('/shift/cash-movements','POST',{...movement,amountMinor:1100}),409,'modified retry denied');
 const product=db.prepare('SELECT id,price FROM products LIMIT 1').get();
 const order={idempotencyKey:key(),expectedShiftId:s.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'Cash',received:product.price/100,mode:'Takeaway',channelId:'in-store'};
 const sale=eq(await call('/orders','POST',order),201,'actual POS cash checkout');
 assert.equal(eq(await call('/orders','POST',order),200,'cash order retry').id,sale.id);
 const qr=eq(await call('/orders','POST',{...order,idempotencyKey:key(),paymentMethod:'QR',received:undefined}),201,'actual POS QR checkout');
 const correction={requestId:key(),orderId:sale.id,expectedPaymentMethod:'Cash',paymentMethod:'QR',reason:'Fixture verified label correction'};
 eq(await call('/payment-corrections','POST',correction),403,'staff cannot correct despite older grant');
 setRole('Owner');
 const changed=eq(await call('/payment-corrections','POST',correction),200,'owner correction');
 assert.equal(changed.total,sale.total);assert.equal(changed.payment_method,'QR');
 assert.equal(eq(await call('/payment-corrections','POST',correction),200,'owner correction retry').id,sale.id);
 eq(await call('/refunds','POST',{orderId:sale.id}),403,'refund restricted');
 eq(await call('/approvals','POST',{kind:'refund',orderId:sale.id}),403,'legacy approval bypass restricted');
 const original=db.prepare('SELECT * FROM fraud_payment_corrections WHERE order_id=?').get(sale.id);
 assert.equal(original.original_staff_id,identity.accountId);assert.equal(original.original_created_at,sale.created_at);assert.equal(original.amount_minor,sale.total);
 assert.throws(()=>db.prepare('DELETE FROM fraud_payment_corrections WHERE id=?').run(original.id),/Immutable/);
 assert.throws(()=>db.prepare('UPDATE shift_cash_movements SET amount=9 WHERE id=?').run(m.id),/Immutable/);
 setRole('Staff');const denoms=Object.fromEntries([100000,50000,10000,5000,2000,1000,500,200,100,50,25].map(d=>[d,0]));denoms[10000]=1;denoms[1000]=1;
 const close={requestId:key(),shiftId:s.id,closingCash:110,denominations:denoms,cashBankedMinor:10000,cashRetainedMinor:1000,movements:[]};
 eq(await call('/shift/close','POST',{...close,denominations:{...denoms,1000:2}}),400,'denomination mismatch');
 eq(await call('/shift/close','POST',{...close,movements:[{direction:'in',amount:10,description:'Duplicate',place:'Till'}]}),409,'legacy movement cannot duplicate');
 const closed=eq(await call('/shift/close','POST',close),200,'blind actual POS close');assert.equal('expectedCash' in closed,false);assert.equal('variance' in closed,false);
 const record=db.prepare('SELECT * FROM fraud_shift_cash_counts WHERE shift_id=?').get(s.id);assert.equal(record.expected_minor,11000);assert.equal(record.variance_minor,0);
 eq(await call('/shift/close','POST',close),200,'lost closure reply safe replay');
 eq(await call('/shift/open','POST',{requestId:key(),openingCash:15}),403,'prior retained cash not manipulable');
 const next=eq(await call('/shift/open','POST',{requestId:key(),openingCash:10}),201,'next retained cash opening').shift;
 eq(await call('/shift/close','POST',close),200,'old close replay not new shift');
 assert.equal(db.prepare('SELECT closed_at FROM shifts WHERE id=?').get(next.id).closed_at,null);
 assert.equal(db.prepare('SELECT count(*) n FROM orders').get().n,2);assert.ok(qr.id);assert.equal(db.prepare('SELECT count(*) n FROM payment_corrections').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM shift_cash_movements').get().n,1);
 assert.equal(db.prepare("SELECT count(*) n FROM fraud_audit_events WHERE event_type='payment.corrected'").get().n,1);
 // Actual POS Grab checkout + restricted normalized statement source + owner exception/evidence route.
 setRole('Owner');const grab=eq(await call('/sales-channels','POST',{name:'GrabFood',kind:'partner'}),201,'fixture Grab channel');
 eq(await call('/sales-channels/prices','POST',{entries:[{channelId:grab.id,productId:product.id,priceMinor:product.price}]}),200,'fixture partner pricing');
 const partner={idempotencyKey:key(),expectedShiftId:next.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'Partner',channelId:grab.id,partnerReference:'GF-778',partnerTicketTotalMinor:product.price};
 const placed=eq(await call('/orders','POST',partner),201,'real partner checkout');
 assert.equal(eq(await call('/orders','POST',partner),200,'same-key partner replay').id,placed.id);
 eq(await call('/orders','POST',{...partner,idempotencyKey:key()}),409,'duplicate exact partner ref denied');
 const openDate=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Asia/Bangkok'}).format(new Date(next.opened_at));
 const from=new Date(openDate+'T00:00:00+07:00').toISOString(),to=new Date(Date.parse(from)+86400000).toISOString(),query=new URLSearchParams({from,to});
 const financeScope={tenantId,locationId,currency:'THB'},file=join(data,'active','grab-settlement-v1.json'),financeRow={...financeScope,id:'fixture-provider-778',type:'order',reference:'GF778',referenceKind:'stable',serviceDate:openDate,grossMinor:product.price,merchantDiscountMinor:100,refundMinor:0,partnerCreditMinor:0,feesMinor:100,feeTaxMinor:7,netMinor:product.price-207};
 const providerEnvelope={...financeScope,schemaVersion:1,provider:'grab',rows:[financeRow,{...financeRow,id:'fixture-provider-missing',reference:'GF-999'}]};
 const orderRows=()=>db.prepare('SELECT * FROM orders ORDER BY id').all(),beforeProvider=orderRows();
 let report=eq(await call('/anti-theft/exceptions?'+query,'GET',undefined,{}),200,'no provider');
 assert(!report.exceptions.some(r=>r.type==='grab_amount_mismatch'||r.type==='grab_statement_order_unmatched'));
 writeFileSync(file,JSON.stringify(providerEnvelope),{mode:0o600});
 report=eq(await call('/anti-theft/exceptions?'+query,'GET',undefined,{}),200,'actual normalized provider fixture');
 const diff=report.exceptions.find(r=>r.type==='grab_amount_mismatch'&&r.evidence.id===placed.id),unmatched=report.exceptions.find(r=>r.type==='grab_statement_order_unmatched'&&r.evidence.id==='fixture-provider-missing');
 assert(diff);assert(unmatched);assert.equal(unmatched.financialExposureMinor,null);
 const evidence=eq(await call('/anti-theft/exceptions/'+diff.id+'/evidence?'+query,'GET',undefined,{}),200,'paired owner evidence').record.record.grabSettlement;
 assert.equal(evidence.statementStatus,'reconciled');assert.equal(evidence.matchBasis,'short_reference_operational_date_and_gross');assert.equal(evidence.feesMinor,100);assert.equal(evidence.feeTaxMinor,7);assert.equal(evidence.preFeeDifferenceMinor,-100);assert.equal(evidence.netDifferenceMinor,-207);assert.equal(evidence.bankSettlementStatus,'unverified');
 setRole('Staff');eq(await call('/anti-theft/exceptions?'+query,'GET',undefined,{}),403,'staff cannot access provider evidence');setRole('Owner');
 assert.deepEqual(orderRows(),beforeProvider);
 writeFileSync(file,JSON.stringify({...providerEnvelope,rows:[financeRow,financeRow]}),{mode:0o600});
 report=eq(await call('/anti-theft/exceptions?'+query,'GET',undefined,{}),200,'duplicate provider snapshot denied');
 assert(!report.exceptions.some(r=>r.type==='grab_amount_mismatch'||r.type==='grab_statement_order_unmatched'));
 assert.deepEqual(orderRows(),beforeProvider);
 console.log('PASS actual Grab checkout, exact partner duplicate guard, restricted normalized statement, scoped owner fee evidence, partial unmatched no exposure, invalid provider unavailable, staff denied and orders unchanged.');
 // Separate fresh SQLite for exact default-off backward-compatibility.
 const off=await runtime({enabled:false,subdir:'off'});const plain=(path,method='GET',body)=>off.call(path,method,body,{});
 assert.equal(eq(await plain('/shift'),200,'default-off shift').fraudFinanceEnabled,false);
 const old=eq(await plain('/shift/open','POST',{openingCash:0}),201,'legacy opening').shift;
 const op=off.db.prepare('SELECT id,price FROM products LIMIT 1').get();
 eq(await plain('/orders','POST',{idempotencyKey:key(),items:[{productId:op.id,quantity:1}],paymentMethod:'Cash',received:op.price/100,channelId:'in-store'}),201,'legacy no-device cash sale');
 eq(await plain('/shift/close','POST',{closingCash:op.price/100+5,movements:[{direction:'in',amount:5,description:'Fixture legacy cash in',place:'Till'}]}),200,'legacy closing movement');
 assert.equal(off.db.prepare('SELECT variance FROM shifts WHERE id=?').get(old.id).variance,0);assert.equal(off.db.prepare('SELECT count(*) n FROM fraud_audit_events').get().n,0);
 console.log('PASS portable actual POS HTTP, repo synthetic Auth role switching: scoped owner policy/open/correction, explicit staff grants, immediate movement/zero/threshold/receipt/retry, cash/QR and append-only audit, blind close/current-shift replay, retained cash continuity, disabled legacy compatibility. Physical hardware not simulated or claimed.');
}finally{
 for(const child of children.reverse())if(child.exitCode===null&&child.signalCode===null){const done=once(child,'exit');child.kill();await done;}
 for(const db of dbs)db.close();await identity.close();rmSync(data,{recursive:true,force:true});
}
