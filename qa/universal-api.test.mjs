import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomBytes,scryptSync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
const dir=mkdtempSync(tmpdir()+'/customli-universal-'),tokens=Object.fromEntries(['pos','pos2','cds','kds','wrongTenant','wrongLocation','account','accountOtherTenant','accountNoLocation'].map(k=>[k,randomBytes(32).toString('base64url')]));let revoked=false;
let staffPermissions;
const auth=http.createServer(async(req,res)=>{let raw='';for await(const c of req)raw+=c;const b=JSON.parse(raw),kind=Object.keys(tokens).find(k=>tokens[k]===b.token);res.setHeader('Content-Type','application/json');if(!kind||revoked){res.statusCode=401;return res.end('{}')}if(kind.startsWith('account')){
 const tenantId=kind==='accountOtherTenant'?'other':'tenant';
 return res.end(JSON.stringify({id:'account-owner',memberships:[{tenantId,role:staffPermissions?'Manager':'Owner'}],locations:kind==='accountNoLocation'?[]:[{id:'restaurant',tenantId}],...(staffPermissions?{staffAccess:[{tenantId,locations:staffPermissions.locations,permissions:staffPermissions.permissions}]}:{})}));
 }res.end(JSON.stringify({id:'owner',email:'owner@test.test',displayName:'QA',memberships:[{tenantId:kind==='wrongTenant'?'other':'tenant',role:'Owner'}],device:{id:kind,tenantId:kind==='wrongTenant'?'other':'tenant',locationId:kind==='wrongLocation'?'other':'restaurant',mode:kind==='cds'?'CDS':kind==='kds'?'KDS':'POS',posDeviceId:kind==='cds'?'pos':null}}))});await new Promise(r=>auth.listen(0,'127.0.0.1',r));
const reserve=http.createServer();await new Promise(r=>reserve.listen(0,'127.0.0.1',r));const port=reserve.address().port;await new Promise(r=>reserve.close(r));
const api=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_DEMO_SEED:'1',V5_API_PREFIX:'/v5/api',V5_PRINT_KDS_DB:'',PLATFORM_AUTH_INTROSPECT_URL:`http://127.0.0.1:${auth.address().port}/api/auth/introspect`,PLATFORM_AUTH_SERVICE_SECRET:'isolated-test',PLATFORM_TENANT_ID:'tenant',PLATFORM_LOCATION_ID:'restaurant'},stdio:['ignore','pipe','pipe']});let log='';api.stderr.on('data',c=>log+=c);
async function call(path,method='GET',body,kind='pos',location,installation,mode,posDevice){const r=await fetch(`http://127.0.0.1:${port}/v5/api`+path,{method,headers:{Authorization:'Bearer '+tokens[kind],'Content-Type':'application/json',...(location?{'X-Customli-Location':location}:{}),...(installation?{'X-Customli-Installation':installation,'X-Customli-Mode':mode||'POS',...(posDevice?{'X-Customli-Pos-Device':posDevice}:{})}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
const ok=(r,status=200)=>{assert.equal(r.status,status,JSON.stringify(r.data));return r.data};
try{
 for(let i=0;i<100;i++){try{if((await call('/me')).status===200)break}catch{}if(api.exitCode!==null)throw Error(log);await new Promise(r=>setTimeout(r,30))}
 assert.equal((await call('/login','POST',{username:'manager',password:'invalid'})).status,410,'Legacy POS password login must never activate');
 assert.equal((await call('/me','GET',null,'wrongTenant')).status,401);assert.equal((await call('/me','GET',null,'wrongLocation')).status,401);
 ok(await call('/me','GET',null,'account','restaurant'));
 ok(await call('/me','GET',null,'account','restaurant','1234567890123456','POS'));
 ok(await call('/print/native-printer','POST',{name:'Counter receipt printer',width:80},'account','restaurant','1234567890123456','POS'));
 assert.equal(ok(await call('/print/state','GET',null,'account','restaurant')).nativePrinters[0].name,'Counter receipt printer');
 assert.equal((await call('/print/native-printer','POST',{name:'Other printer',width:80},'account','restaurant','2222222222222222','CDS')).status,403);
 const terminalId='account:account-owner:1234567890123456';
 assert.equal(ok(await call('/display/terminals','GET',null,'account','restaurant','2222222222222222','CDS'))[0].id,terminalId);
 assert.equal((await call('/display','GET',null,'account','restaurant','2222222222222222','CDS',terminalId)).status,200);
 assert.equal((await call('/display','GET',null,'account','restaurant','2222222222222222','CDS','account:other:3333333333333333')).status,401);

 assert.equal((await call('/me','GET',null,'account','other','1234567890123456','POS')).status,401);
 assert.equal((await call('/me','GET',null,'account','other')).status,401);
 assert.equal((await call('/me','GET',null,'accountOtherTenant','restaurant')).status,401);
 assert.equal((await call('/me','GET',null,'accountNoLocation','restaurant')).status,401);
 for(const route of ['/products','/reports','/shift','/users'])assert.equal((await call(route,'GET',null,'cds')).status,403);
 assert.equal((await call('/me','GET',null,'kds')).status,403);
 staffPermissions={locations:['restaurant'],permissions:['applications.pos','pos.order.create','pos.payment.process']};
 assert.equal((await call('/products','GET',null,'account','restaurant')).status,200);
 assert.equal((await call('/reports?type=overview','GET',null,'account','restaurant')).status,403);
 staffPermissions.permissions=['applications.dashboard','reporting.sales'];
 assert.equal((await call('/reports?type=overview','GET',null,'account','restaurant')).status,200,'Manager with saved Dashboard and sales grants can load Overview');
 assert.equal((await call('/reports?type=refunds','GET',null,'account','restaurant')).status,403,'Manager sales grant cannot load Refunds without its grant');
 assert.equal((await call('/display/terminals','GET',null,'account','restaurant','2222222222222222','CDS')).status,403);
 assert.equal((await call('/orders','POST',{discountId:'override'},'account','restaurant')).status,403);
 staffPermissions.permissions=['applications.cds'];
 assert.equal((await call('/display','GET',null,'account','restaurant','2222222222222222','CDS',terminalId)).status,200);
 assert.equal((await call('/products','GET',null,'account','restaurant','2222222222222222','CDS')).status,403);
 assert.equal((await call('/products','GET',null,'account','restaurant')).status,403);
 staffPermissions.locations=[];
 assert.equal((await call('/display','GET',null,'account','restaurant','2222222222222222','CDS',terminalId)).status,403);
 staffPermissions=undefined;
 const originalShift=ok(await call('/shift/open','POST',{openingCash:0}),201).shift;
 const products=ok(await call('/products')),product=products[0];
 const policy=ok(await call('/print/policy'));
 ok(await call('/print/policy','POST',{...policy,auto:{customer:true,kitchen:true,cashier:false}}));
 const autoHeaders=['account','restaurant','1234567890123456','POS'];
 ok(await call('/print/native-jobs','POST',{action:'claim',paperWidth:80},...autoHeaders));

 ok(await call('/display','POST',{revision:1,items:[{productId:product.id,quantity:2}]}));
 let display=ok(await call('/display','GET',null,'cds'));assert.equal(display.total,product.price*2);assert.equal(display.items[0].name,product.name);assert.equal(display.state,'order');assert(!JSON.stringify(display).includes('owner@test'));
 assert.equal((await call('/display','POST',{revision:2,items:[]},'cds')).status,403);
 assert.equal((await call('/display?posDeviceId=pos2','GET',null,'cds')).status,403);
 assert.equal((await call('/display','POST',{revision:1,items:[]})).status,409);assert.equal(ok(await call('/display','GET',null,'cds')).state,'order','Delayed display snapshot cannot overwrite newer state');
 let first;
 for(let i=0;i<30;i++){
  const body={idempotencyKey:'universal-'+i,expectedShiftId:originalShift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'Cash',received:1000};
  if(i===0){
   // Inject a durable outbox failure after sale and costing writes. The whole
   // checkout transaction must roll back, allowing a later same-key retry.
   const fault=new DatabaseSync(dir+'/pos.sqlite');
   fault.exec("CREATE TRIGGER qa_fail_kitchen_outbox BEFORE INSERT ON kitchen_outbox BEGIN SELECT RAISE(ABORT,'synthetic outbox failure'); END;");
   assert.equal((await call('/orders','POST',body)).status,500);
   for(const table of ['orders','order_items','order_request_hashes','order_request_canonical_hashes','device_order_links','order_packing_snapshots','kitchen_outbox']){
    assert.equal(fault.prepare('SELECT COUNT(*) n FROM '+table).get().n,0,'Partial checkout row in '+table);
   }
   assert.equal(fault.prepare("SELECT value FROM sequence WHERE name='receipt'").get().value,0);
   fault.exec('DROP TRIGGER qa_fail_kitchen_outbox');
   fault.close();
  }
  const sale=ok(await call('/orders','POST',body),201);if(!first)first=sale;
  assert.equal(ok(await call('/orders','POST',body)).id,sale.id);
  if(i===0||i===1){
   const reordered={paymentMethod:body.paymentMethod,received:body.received,items:body.items.map(x=>({quantity:x.quantity,productId:x.productId})),expectedTotalMinor:body.expectedTotalMinor,expectedShiftId:body.expectedShiftId,idempotencyKey:body.idempotencyKey};
   if(i===0){
    const recovered=await call('/orders','POST',reordered);
    assert.equal(recovered.status,200,'A semantically identical committed retry must recover its original receipt, not force a second payment: '+JSON.stringify(recovered.data));
    assert.equal(recovered.data.id,sale.id);
    const simultaneous=await Promise.all(Array.from({length:6},()=>call('/orders','POST',reordered)));
    for(const replay of simultaneous)assert.equal(ok(replay).id,sale.id);
    assert.equal((await call('/orders','POST',reordered,'pos2')).status,403,'Canonical retry remains device-bound');
    assert.equal((await call('/orders','POST',{...reordered,items:[{productId:product.id,quantity:2}]})).status,409,'A real nested payment change must fail');
   }else{
    // Simulate a pre-migration raw-only request. Do not guess its canonical
    // contents or modify the original digest. The original payload still works.
    const legacy=new DatabaseSync(dir+'/pos.sqlite');
    legacy.prepare('DELETE FROM order_request_canonical_hashes WHERE idempotency_key=?').run(body.idempotencyKey);
    legacy.close();
    assert.equal(ok(await call('/orders','POST',body)).id,sale.id);
    assert.equal((await call('/orders','POST',reordered)).status,409);
   }
  }
  assert.equal((await call('/orders','POST',{...body,received:1001})).status,409);
  if(i===0)assert.equal((await call('/orders','POST',body,'pos2')).status,403);
 }
 const claimed=ok(await call('/print/native-jobs','POST',{action:'claim',paperWidth:80},...autoHeaders)).job;
 assert.ok(claimed&&claimed.base64);
 assert.equal(ok(await call('/print/native-jobs','POST',{action:'claim',paperWidth:80},...autoHeaders)).job,null);
 assert.equal((await call('/print/native-jobs','POST',{action:'complete',id:claimed.id,lease:'wrong',status:'sent'},...autoHeaders)).status,409);
 ok(await call('/print/native-jobs','POST',{action:'complete',id:claimed.id,lease:claimed.lease,status:'sent'},...autoHeaders));
 ok(await call('/print/native-jobs','POST',{action:'complete',id:claimed.id,lease:claimed.lease,status:'sent'},...autoHeaders));
 assert.notEqual(ok(await call('/print/native-jobs','POST',{action:'claim',paperWidth:80},...autoHeaders)).job.id,claimed.id);
 ok(await call('/display','POST',{revision:2,orderId:first.id}));display=ok(await call('/display','GET',null,'cds'));assert.equal(display.state,'recorded');assert.equal(display.total,first.total-first.discount_total);
 assert.equal((await call('/display','POST',{revision:3,orderId:first.id},'pos2')).status,404);
 ok(await call('/shift/close','POST',{closingCash:0}));ok(await call('/shift/open','POST',{openingCash:0}),201);const staleBody={idempotencyKey:'stale-shift',expectedShiftId:originalShift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'Cash',received:1000};assert.equal((await call('/orders','POST',staleBody)).status,409,'Queued sale cannot move to a different shift');assert.equal(ok(await call('/display/revision')).revision,2);
 const setup=new DatabaseSync(dir+'/pos.sqlite');const salt='isolated-pin-salt';setup.prepare('INSERT INTO manager_pins(user_id,salt,pin_hash,failed_attempts) VALUES(?,?,?,0)').run('owner',salt,scryptSync('123456',salt,64).toString('hex'));setup.close();ok(await call('/orders/resolve-pending','POST',{idempotencyKey:staleBody.idempotencyKey,command:staleBody,reason:'Isolated rejected request test',approval:{managerId:'owner',pin:'123456'}}));assert.equal((await call('/orders','POST',staleBody)).status,409,'Resolved command is tombstoned against late replay');
 const db=new DatabaseSync(dir+'/pos.sqlite',{readOnly:true});assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n,30);assert.equal(db.prepare("SELECT value FROM sequence WHERE name='receipt'").get().value,30);assert.equal(db.prepare('SELECT COUNT(*) n FROM kitchen_outbox').get().n,30);assert.equal(db.prepare('SELECT COUNT(*) n FROM order_request_hashes').get().n,30);assert.equal(db.prepare('SELECT COUNT(*) n FROM order_request_canonical_hashes').get().n,29);assert.equal(db.prepare('SELECT COUNT(DISTINCT order_id) n FROM kitchen_outbox').get().n,30);assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');db.close();
 revoked=true;assert.equal((await call('/me','GET',null,'account','restaurant')).status,401);assert.equal((await call('/display','GET',null,'cds')).status,401);
 console.log('PASS universal API: 30 orders, canonical/legacy/concurrent/mutated retry protection, scoped CDS, tenant/location/mode enforcement, revocation and integrity');
}finally{api.kill();await new Promise(r=>api.once('exit',r));await new Promise(r=>auth.close(r));rmSync(dir,{recursive:true,force:true})}
