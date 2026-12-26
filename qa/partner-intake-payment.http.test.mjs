import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const dir=mkdtempSync(path.join(tmpdir(),'customli-partner-http-'));
const probe=net.createServer();await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));const port=probe.address().port;await new Promise(ok=>probe.close(ok));
const locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId}),channel=randomUUID(),api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_PARTNERS_ACTIVATION_SCOPE:JSON.stringify([{tenantId:identity.tenantId,locationId}]),V5_PARTNER_INTAKE_SCOPE:JSON.stringify([{tenantId:identity.tenantId,locationId,channelId:channel}]),V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','pipe','pipe']});
let log='';child.stderr.on('data',x=>log+=x);
let auth=identity.token,device={},session='';
async function req(p,method='GET',body){const r=await fetch(api+p,{method,headers:{...(auth?{Authorization:'Bearer '+auth}:{}),...device,...(session?{'X-Partner-Session':session}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
function ok(r,status){assert.equal(r.status,status,JSON.stringify(r));return r.data}
try{
 let ready=false;for(let i=0;i<150;i++){try{await fetch(api+'/health');ready=true;break}catch{await new Promise(r=>setTimeout(r,50))}}assert(ready,'Isolated API did not start: '+log);
 const db=new DatabaseSync(path.join(dir,'pos.sqlite')),product=db.prepare('SELECT * FROM products LIMIT 1').get(),ts=new Date().toISOString(),price=product.price+100;
 db.prepare('UPDATE products SET tenant_id=? WHERE id=?').run(identity.tenantId,product.id);
 db.prepare("INSERT INTO sales_channels(id,name,kind,active,is_default,created_at,updated_at,tenant_id) VALUES(?,?,'direct',1,0,?,?,?)").run(channel,'Fixture Online',ts,ts,identity.tenantId);
 db.prepare('INSERT INTO channel_prices(channel_id,product_id,price_minor,updated_at,tenant_id) VALUES(?,?,?,?,?)').run(channel,product.id,price,ts,identity.tenantId);db.close();
 ok(await req('/partners/settings','PUT',{enabled:true}),200);
 const venue=ok(await req('/partners/venues','POST',{name:'Fixture venue',code:'V',address:'Synthetic venue address',deliveryFeeMinor:0}),201).venue;
 const qr=ok(await req('/partners/venues/'+venue.id+'/qr','POST',{}),201).code;
 auth='';session=ok(await req('/partner-intake/session','POST',{token:qr.token}),201).session;
 const menu=ok(await req('/partner-intake/menu'),200);assert.equal(menu.menu.length,1);assert.equal(menu.menu[0].priceMinor,price);
 const request=ok(await req('/partner-intake/request','POST',{name:'Fixture',phone:'0000000000',consent:true,idempotencyKey:randomUUID(),expectedTotalMinor:price,items:[{productId:product.id,quantity:1}]}),201).requestId;
 auth=identity.token;session='';ok(await req('/partners/intake/hold','POST',{id:request}),200);
 const first={'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'POS'},second={...first,'X-Customli-Installation':randomUUID()};device=first;
 const shift=ok(await req('/shift/open','POST',{openingCash:0}),201).shift;
 const listed=ok(await req('/partners/intake/checkout'),200).requests;assert.equal(listed[0].payable,true);assert.equal(listed[0].items[0].priceMinor,price);
 const command={idempotencyKey:randomUUID(),expectedShiftId:shift.id,expectedTotalMinor:price,channelId:channel,mode:'Delivery',paymentMethod:'Cash',received:1000,partnerIntakeId:request,items:[{productId:product.id,quantity:1}]};
 ok(await req('/orders','POST',command),409);
 ok(await req('/partners/intake/claim','POST',{id:request}),200);device=second;
 ok(await req('/partners/intake/claim','POST',{id:request}),409);ok(await req('/orders','POST',{...command,idempotencyKey:randomUUID()}),409);
 device=first;
 ok(await req('/orders','POST',{...command,expectedTotalMinor:1}),409);
 const sale=ok(await req('/orders','POST',command),201);assert.equal(sale.table_name,'Fixture venue');
 const replay=ok(await req('/orders','POST',command),200);assert.equal(replay.id,sale.id);
 ok(await req('/orders','POST',{...command,idempotencyKey:randomUUID()}),409);
 const proof=new DatabaseSync(path.join(dir,'pos.sqlite'));
 assert.equal(proof.prepare('SELECT count(*) n FROM orders').get().n,1);
 assert.equal(proof.prepare('SELECT tenant_id FROM orders WHERE id=?').get(sale.id).tenant_id,identity.tenantId);
 assert.equal(proof.prepare('SELECT paid_order_id FROM partner_intake_requests WHERE id=?').get(request).paid_order_id,sale.id);
 assert.equal(proof.prepare('SELECT count(*) n FROM partner_order_attribution WHERE order_id=?').get(sale.id).n,1);proof.close();
 console.log('PASS actual authenticated POS zero-fee partner checkout, exclusive claim, atomic attribution, same-key replay and duplicate rejection');
}finally{if(child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}await identity.close();rmSync(dir,{recursive:true,force:true})}
