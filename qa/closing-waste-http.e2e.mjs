import assert from 'node:assert/strict';
import net from 'node:net';
import {spawn} from 'node:child_process';import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const runtime=process.env.QA_NEW_RUNTIME,oldRuntime=process.env.QA_OLD_RUNTIME;assert(runtime&&oldRuntime);
const root=mkdtempSync(path.join(tmpdir(),'v5-wastage-finalization-')),locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId}),tenantId=identity.tenantId,children=[],dbs=[];
const grants=['applications.pos','applications.dashboard','pos.order.create','pos.payment.process','pos.shift.open','pos.shift.close','operations.stock.waste','operations.stock.count','operations.stock.configure','operations.closing.reconcile','operations.closing.checklist'];
const setRole=(role,permissions=grants)=>{identity.setRole(role);identity.setStaffAccess([{tenantId,locations:[locationId],permissions}]);};
const installation=randomUUID(),device={'X-Customli-Location':locationId,'X-Customli-Installation':installation,'X-Customli-Mode':'POS'};
const baseEnv={PATH:process.env.PATH,HOME:root,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:tenantId,PLATFORM_LOCATION_ID:locationId,V5_REQUIRE_STAFF_ACCESS:'true',V5_FRAUD_FINANCE_SCOPE:tenantId+'/'+locationId,V5_FRAUD_FINANCE_CURRENCY:'THB',V5_DRAWER_CONTROL_ENABLED:'0'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function start(rt,enabled,dir){
 const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const p=probe.address().port;await new Promise(r=>probe.close(r));
 const x={api:'http://127.0.0.1:'+p+'/v5-test/api',dir,log:''};x.child=spawn(process.execPath,['server.mjs'],{cwd:rt,env:{...baseEnv,PORT:String(p),V5_DATA_DIR:dir,V5_SHIFT_CLOSE_WASTE_SCOPE:enabled?tenantId+'/'+locationId:''},stdio:['ignore','pipe','pipe']});children.push(x);x.child.stdout.on('data',d=>x.log+=d);x.child.stderr.on('data',d=>x.log+=d);
 for(let i=0;i<300;i++){if(x.child.exitCode!==null||x.child.signalCode!==null)throw Error(x.log);try{if((await fetch(x.api+'/readyz',{signal:AbortSignal.timeout(1000)})).ok)return x}catch{}await sleep(40)}throw Error('Runtime readiness '+x.log);
}
async function stop(x){if(x.child.exitCode===null&&x.child.signalCode===null){const e=once(x.child,'exit');x.child.kill('SIGTERM');await e}}
async function call(x,route,method='GET',body,headers=device){const r=await fetch(x.api+route,{method,headers:{Authorization:'Bearer '+identity.token,...headers,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
const ok=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r));return r.data};
const counts=(db,shift)=>({moves:db.prepare('SELECT * FROM stock_movements WHERE shift_id=? ORDER BY id').all(shift),audit:db.prepare("SELECT * FROM stock_audit WHERE entity='shift_waste_closure' AND entity_id=? ORDER BY id").all(shift),close:db.prepare('SELECT * FROM stock_shift_waste_closures WHERE shift_id=?').all(shift),cash:db.prepare('SELECT * FROM fraud_shift_cash_counts WHERE shift_id=?').all(shift),orders:db.prepare('SELECT * FROM orders WHERE shift_id=? ORDER BY id').all(shift),shift:db.prepare('SELECT * FROM shifts WHERE id=?').get(shift)});
const dir=path.join(root,'active');
try{
 setRole('Owner');const a=await start(runtime,true,dir),db=new DatabaseSync(path.join(dir,'pos.sqlite'));dbs.push(db);
 const initial=ok(await call(a,'/shift/open','POST',{requestId:randomUUID(),openingCash:100,reason:'Fixture initial cash'}),201).shift;
 // Fixture clock-independent overnight shift opening, while actual close occurs now.
 const closingDate=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Asia/Bangkok'}).format(new Date());
 const openedAt=new Date(Date.parse(closingDate+'T00:00:00+07:00')-3*3600000).toISOString();
 const openingDate=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Asia/Bangkok'}).format(new Date(openedAt));assert.notEqual(openingDate,closingDate);
 db.prepare('UPDATE shifts SET opened_at=? WHERE id=?').run(openedAt,initial.id);
 const insert=db.prepare("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,each_quantity,each_unit,tenant_id) VALUES(?,?,?,?,?,?,?,?,?,?)");
 insert.run('fixture-fries','Fixture Fries','g',1,'kg',10000,new Date().toISOString(),1,'each',tenantId);
 insert.run('fixture-bun','Fixture Bun','each',12,'each',10000,new Date().toISOString(),1,'each',tenantId);
 insert.run('foreign-stock','Foreign ingredient','g',1,'kg',10000,new Date().toISOString(),1,'each','other-tenant');
 ok(await call(a,'/stock-control/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}),200);
 ok(await call(a,'/stock-control/items/fixture-fries','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'g',tolerance:50}),200);
 ok(await call(a,'/stock-control/items/fixture-bun','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'each',tolerance:5}),200);
 const p=ok(await call(a,'/products'),200)[0],saleCommand={idempotencyKey:randomUUID(),expectedShiftId:initial.id,expectedTotalMinor:p.price,items:[{productId:p.id,quantity:1}],paymentMethod:'QR',channelId:'in-store'};
 setRole('Staff');const sale=ok(await call(a,'/orders','POST',saleCommand),201);
 assert.equal(ok(await call(a,'/orders','POST',saleCommand),200).id,sale.id);
 assert.equal(ok(await call(a,'/shift'),200).shiftCloseWasteEnabled,true);
 const projectionPath='/shift/closing-waste?shiftId='+initial.id;
 const first=ok(await call(a,projectionPath),200);assert.equal(first.shiftId,initial.id);assert.deepEqual(first.items.map(x=>x.itemId).sort(),['fixture-bun','fixture-fries']);assert(!JSON.stringify(first).includes('pack_cost'));assert(!JSON.stringify(first).includes('expected'));
 const originalWaste=ok(await call(a,'/stock-control/movements','POST',{kind:'waste',itemId:'fixture-fries',quantity:100,unit:'g',reason:'Spilt during prep',shiftId:initial.id,idempotencyKey:randomUUID()}),201);
 const latest=ok(await call(a,projectionPath),200);assert.equal(latest.recorded.length,1);assert.equal(latest.recorded[0].quantityBase,100);assert.notEqual(first.fingerprint,latest.fingerprint);
 const denoms=Object.fromEntries([100000,50000,10000,5000,2000,1000,500,200,100,50,25].map(d=>[d,0]));denoms[10000]=1;
 const close={requestId:randomUUID(),shiftId:initial.id,closingCash:100,denominations:denoms,cashBankedMinor:0,cashRetainedMinor:10000,movements:[]};
 const none={fingerprint:latest.fingerprint,decision:'none',entries:[]},additional={fingerprint:latest.fingerprint,decision:'additional',entries:[{itemId:'fixture-fries',quantity:50,unit:'g',reason:'Forgotten burnt portion'},{itemId:'fixture-bun',quantity:2,unit:'each',reason:'Damaged'}]};
 const before=counts(db,initial.id);
 assert.equal((await call(a,'/shift/close','POST',close)).status,400);
 assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:{...none,fingerprint:first.fingerprint}})).status,409);
 assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:{...none,decision:'additional',entries:[{itemId:'fixture-fries',quantity:100,unit:'g',reason:' SPILT DURING PREP '}]}})).status,409);
 assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:{...none,decision:'additional',entries:[{itemId:'fixture-fries',quantity:50.0000001,unit:'g',reason:'Excess precision'}]}})).status,400);
 assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:{...none,decision:'additional',entries:[{itemId:'fixture-bun',quantity:0.5,unit:'each',reason:'Fractional bun'}]}})).status,400);
 assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:{...none,decision:'additional',entries:[{itemId:'foreign-stock',quantity:1,unit:'g',reason:'Foreign'}]}})).status,404);
 setRole('Staff',grants.filter(x=>x!=='operations.stock.waste'));assert.equal((await call(a,projectionPath)).status,403);assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:additional})).status,403);setRole('Staff');
 assert.deepEqual(counts(db,initial.id),before);
 // Force downstream cash/shift transaction failure AFTER waste insertion; all
 // movement, closure and cash evidence must rollback, allowing identical retry.
 db.exec("CREATE TRIGGER fixture_fail_close BEFORE UPDATE OF closed_at ON shifts WHEN NEW.closed_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
 assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:additional})).status,500);db.exec('DROP TRIGGER fixture_fail_close');
 assert.deepEqual(counts(db,initial.id),before);
 const committed=ok(await call(a,'/shift/close','POST',{...close,closingWaste:additional}),200);assert.equal(committed.dailyCloseShiftId,initial.id);assert(!Object.hasOwn(committed,'expectedCash'));assert(!Object.hasOwn(committed,'variance'));
 const after=counts(db,initial.id);assert.equal(after.moves.length,3);assert.equal(after.moves.filter(r=>r.item_id==='fixture-fries').reduce((n,r)=>n+r.quantity_base,0),150);assert.equal(after.moves.filter(r=>r.item_id==='fixture-bun').reduce((n,r)=>n+r.quantity_base,0),2);assert.equal(after.close.length,1);assert.equal(after.audit.length,1);assert.equal(after.cash.length,1);assert.equal(after.cash[0].variance_minor,0);assert.equal(after.shift.opened_at,openedAt);assert.equal(after.orders.length,1);assert.equal(after.orders[0].id,sale.id);assert.equal(JSON.parse(after.close[0].previous_entries_json).length,1);
 const replay=ok(await call(a,'/shift/close','POST',{...close,closingWaste:additional}),200);assert.equal(replay.dailyCloseShiftId,initial.id);assert.equal((await call(a,'/shift/close','POST',{...close,closingWaste:none})).status,409);assert.deepEqual(counts(db,initial.id),after);
 console.log('PASS actual POS HTTP last-chance blind projection, exact scope/permissions, explicit decision, stale/duplicate/precision/unit denial, downstream transaction rollback and exact retry, actual cash/stock/sales/operational date preserved');
 // Actual blind nightly stock count: submit physical values only, never expected/variance to staff.
 const count=ok(await call(a,'/stock-control/counts','POST',{shiftId:initial.id,idempotencyKey:randomUUID()}),201);
 const detail=ok(await call(a,'/stock-control/counts/'+count.id+'?shiftId='+initial.id),200);assert(!JSON.stringify(detail).includes('expected_base'));assert(!JSON.stringify(detail).includes('variance'));
 const saved=ok(await call(a,'/stock-control/counts/'+count.id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'fixture-fries',quantity:850},{itemId:'fixture-bun',quantity:10}]}),200);
 const submitted=ok(await call(a,'/stock-control/counts/'+count.id+'/submit','POST',{expectedRevision:saved.revision??saved.count?.revision??1}),200);
 assert(!JSON.stringify(submitted).includes('expected_base'));assert(!JSON.stringify(submitted).includes('variance'));
 const ledger=db.prepare('SELECT item_id,quantity_base FROM stock_count_entries WHERE count_id=? ORDER BY item_id').all(count.id);assert.deepEqual(ledger.map(r=>({...r})),[{item_id:'fixture-bun',quantity_base:10},{item_id:'fixture-fries',quantity_base:850}]);assert.deepEqual(counts(db,initial.id),after);
 const next=ok(await call(a,'/shift/open','POST',{requestId:randomUUID(),openingCash:100}),201).shift;assert.equal(ok(await call(a,'/shift/close','POST',{...close,closingWaste:additional}),200).dailyCloseShiftId,initial.id);assert.equal(db.prepare('SELECT closed_at FROM shifts WHERE id=?').get(next.id).closed_at,null);
 // Old compatible exact prior runtime with waste scope off, finance scope retained.
 await stop(a);db.close();dbs.splice(dbs.indexOf(db),1);const b=await start(oldRuntime,false,dir),oldDb=new DatabaseSync(path.join(dir,'pos.sqlite'));dbs.push(oldDb);
 assert.equal(ok(await call(b,'/shift'),200).shiftCloseWasteEnabled,false);
 assert.equal(ok(await call(b,'/shift/close','POST',{...close,closingWaste:additional}),200).dailyCloseShiftId,initial.id);assert.equal((await call(b,'/shift/close','POST',{...close,closingWaste:none})).status,409);assert.equal(oldDb.prepare('SELECT closed_at FROM shifts WHERE id=?').get(next.id).closed_at,null);assert.deepEqual(counts(oldDb,initial.id),after);assert.deepEqual(oldDb.prepare('SELECT item_id,quantity_base FROM stock_count_entries WHERE count_id=? ORDER BY item_id').all(count.id),ledger);
 console.log('PASS blind physical count without expected/variance or ledger duplication; previous compatible runtime with wastage off retains evidence and exact close replay, new shift remains untouched');
 await stop(b);oldDb.close();dbs.splice(dbs.indexOf(oldDb),1);const resumed=await start(runtime,true,dir),finalDb=new DatabaseSync(path.join(dir,'pos.sqlite'));dbs.push(finalDb);
 const currentView=ok(await call(resumed,'/shift/closing-waste?shiftId='+next.id),200);assert.deepEqual(currentView.recorded,[]);
 const noWaste={...close,requestId:randomUUID(),shiftId:next.id,closingWaste:{fingerprint:currentView.fingerprint,decision:'none',entries:[]}};
 assert.equal(ok(await call(resumed,'/shift/close','POST',noWaste),200).dailyCloseShiftId,next.id);const noneState=counts(finalDb,next.id);assert.equal(noneState.moves.length,0);assert.equal(noneState.close.length,1);assert.equal(noneState.close[0].decision,'none');assert.equal(noneState.cash[0].variance_minor,0);assert.equal(ok(await call(resumed,'/shift/close','POST',noWaste),200).dailyCloseShiftId,next.id);assert.deepEqual(counts(finalDb,next.id),noneState);assert.deepEqual(counts(finalDb,initial.id),after);
 console.log('PASS restored candidate explicit no additional wastage: close records confirmation only, no stock movements, exact retry and prior shift preserved');
}finally{await Promise.all(children.map(stop));for(const d of dbs)d.close();await identity.close();rmSync(root,{recursive:true,force:true})}
