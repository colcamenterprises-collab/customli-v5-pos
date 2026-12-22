import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {migratePrint,location,templates,defaults,createDocuments,simplePacking,enqueuePrint} from '../print-model.mjs';
import {printRoute} from '../print-service.mjs';
import {renderDocument,encodeDocument} from '../print-render.mjs';

const fixtureOrder=()=>({id:'legacy-order',receipt_number:'QA-123',created_at:'2026-01-05T12:30:00.000Z',status:'paid',payment_method:'Cash',channel_id:'in-store',mode:'Takeaway',subtotal:31000,tax:0,total:31000,discount_total:500,refund_total:0,received:35000,change_due:4500,items:[{id:'burger',product_id:'p-1',name:'Double Burger / ดับเบิลเบอร์เกอร์',price:12500,quantity:2,modifiers:[{name:'Bacon',priceMinor:1500,quantity:1},{name:'No Tomato',priceMinor:0,quantity:1}],instructions:'Long Thai note / ไม่ใส่มะเขือเทศ ขอบคุณครับ'},{id:'fries',product_id:'p-2',name:'French fries',price:6000,quantity:1,modifiers:[]}]});
const svgHash=s=>createHash('sha256').update(s).digest('hex');
const restoreEnv=(key,before)=>{if(before===undefined)delete process.env[key];else process.env[key]=before;};

test('named customer variants are scoped, immutable, separately selected, and exact preview/native bytes follow the pinned version',async()=>{
 const beforeTenant=process.env.PLATFORM_TENANT_ID,beforeLocation=process.env.PLATFORM_LOCATION_ID;
 process.env.PLATFORM_TENANT_ID='tenant-a';process.env.PLATFORM_LOCATION_ID='platform-a';
 const db=new DatabaseSync(':memory:');
 try{
  migratePrint(db);
  db.exec("ALTER TABLE print_batches ADD COLUMN tenant_id TEXT;CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,tenant_id TEXT,location_id TEXT);CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT);CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,tenant_id TEXT,location_id TEXT)");
  const loc=location(db);assert.notEqual(loc,'platform-a');
  const order={...fixtureOrder(),id:randomUUID()};
  db.prepare('INSERT INTO shifts VALUES(?,?,?)').run('shift-a','tenant-a','platform-a');
  db.prepare('INSERT INTO orders VALUES(?,?,?,?)').run(order.id,'shift-a','tenant-a','platform-a');
  for(const row of order.items)db.prepare('INSERT INTO order_items VALUES(?,?,?,?)').run(row.id,order.id,'tenant-a','platform-a');
  const owner={id:'owner-a',role:'Owner',tenantId:'tenant-a',printLocationVerified:true},manager={...owner,id:'manager-a',role:'Manager'};
  const getOrder=id=>id===order.id?order:null;
  const call=async(p,b,user=owner)=>{
   const res={};
   try{await printRoute({db,p,method:b===undefined?'GET':'POST',b,user,res,send:(res,status,body)=>Object.assign(res,{status,body}),getOrder});}
   catch(e){return {status:e.status||500,body:{message:e.message}};}
   return res;
  };
  const ok=(res,status=200)=>{assert.equal(res.status,status,JSON.stringify(res.body));return res.body;};
  const state=ok(await call('/print/state')),standard=state.activeReceipt;
  assert.equal(state.templates.length,8);assert.equal(state.canManageTemplates,true);
  const otherDefaults=state.templates.filter(t=>t.purpose!=='customer');
  const policy={auto:{customer:true,kitchen:true,cashier:true},manual:{customer:true,kitchen:true,cashier:true},printerAssignments:{customer:null,kitchen:null,cashier:null}};
  ok(await call('/print/policy',policy));
  db.prepare('INSERT INTO native_print_owner VALUES(?,?,?)').run(loc,'native-installation-01',new Date().toISOString());
  const queued=seq=>{const o={...order,id:'queue-'+seq};enqueuePrint(db,o);return db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id=? AND purpose='customer'").get(o.id).snapshot;};
  const oldSnapshot=queued('before');assert.equal(JSON.parse(oldSnapshot).templateVersion,standard.version);
  const updated=ok(await call('/print/templates',{id:standard.id,expectedVersion:standard.version,config:{...standard.config,name:'Standard',businessName:'QA Shop',checkboxes:true,signoff:true}}));assert.equal(updated.version,standard.version+1);assert.equal(updated.config.receiptLayoutVersion,2);
  assert.equal(ok(await call('/print/state')).activeReceipt.version,standard.version,'saving the active ID must not activate its new version');
  const promo=ok(await call('/print/templates',{config:{...updated.config,name:'Weekend Promo',header:'Special offer',footer:'See you again',stylePreset:'promotional'}}));
  assert.notEqual(promo.id,standard.id);assert.equal(promo.version,1);
  let saved=ok(await call('/print/state'));
  assert.equal(saved.activeReceipt.id,standard.id);assert.equal(saved.activeReceipt.version,standard.version);
  assert.deepEqual(saved.templates.filter(t=>t.purpose!=='customer'),otherDefaults);
  assert.deepEqual(saved.policy,policy);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:'weekend promo'}})).status,409);
  assert.equal((await call('/print/templates',{id:standard.id,expectedVersion:standard.version,config:updated.config})).status,409);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:' '}})).status,400);
  assert.equal((await call('/print/templates',{id:promo.id,expectedVersion:1,config:{...promo.config,purpose:'kitchen'}})).status,400);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:'Manager variant'}},manager)).status,403);
  assert.equal(ok(await call('/print/state',undefined,manager)).canManageTemplates,false);
  for(const actor of [{...owner,tenantId:'tenant-b'},{...owner,printLocationVerified:false},{...owner,device:{tenantId:'tenant-a',locationId:'platform-a',mode:'POS'}}])
    assert.equal((await call('/print/templates',{config:{...promo.config,name:'Denied'}},actor)).status,403);
  assert.equal((await call('/print/state',undefined,{...owner,printLocationVerified:false})).status,403);
  assert.equal((await call('/print/receipt-selection',{templateId:promo.id,templateVersion:1,expectedTemplateId:standard.id,expectedTemplateVersion:standard.version},manager)).status,403);
  const fakeId=randomUUID();
  db.prepare('INSERT INTO receipt_templates(id,location_id,purpose,name,version) VALUES(?,?,?,?,?)').run(fakeId,'other-print-location','customer','Foreign receipt',1);
  db.prepare('INSERT INTO receipt_template_versions VALUES(?,?,?,?,?,?)').run(fakeId,1,'other-print-location',JSON.stringify({...promo.config,name:'Foreign receipt'}),'actor',new Date().toISOString());
  assert.equal((await call('/print/receipt-selection',{templateId:fakeId,templateVersion:1,expectedTemplateId:standard.id,expectedTemplateVersion:standard.version})).status,404);
  assert.equal((await call('/print/preview',{templateId:fakeId,templateVersion:1,paperWidth:58})).status,404);
  assert.equal((await call('/print/native-test',{templateId:fakeId,templateVersion:1,paperWidth:58,purpose:'customer'},manager)).status,403);
  assert(!JSON.stringify(ok(await call('/print/state'))).includes(fakeId));
  for(const width of [58,80]){
   const preview=ok(await call('/print/preview',{templateId:promo.id,templateVersion:1,paperWidth:width}));
   assert.equal(preview.templateId,promo.id);assert.equal(preview.templateVersion,1);assert.equal(preview.previews[0].width,width===58?384:576);assert(preview.previews[0].image.startsWith('data:image/png;base64,'));
   const raster=ok(await call('/print/native-receipt',{orderId:order.id,paperWidth:width,purpose:'customer',templateId:promo.id,templateVersion:1}));
   assert.equal(raster.templateId,promo.id);assert.equal(raster.templateVersion,1);assert.equal(raster.printed,false);
   const doc=createDocuments(order,{...promo.config,width},simplePacking(order),{batchId:'NATIVE-DEVICE',templateId:promo.id,templateVersion:1})[0];
   const expected=await encodeDocument(doc,{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'});
   assert.deepEqual(Buffer.from(raster.base64,'base64'),expected,'native output must derive exactly from selected saved config');
  }
  const legacyTest=ok(await call('/print/native-test',{paperWidth:58,purpose:'customer'}));
  assert.equal(legacyTest.templateId,standard.id);assert.equal(legacyTest.templateVersion,standard.version);
  assert.equal((await call('/print/native-test',{paperWidth:58,purpose:'customer',templateId:promo.id})).status,400);
  assert.equal((await call('/print/preview',{templateId:promo.id,templateVersion:1,config:promo.config})).status,400);
  const selected=ok(await call('/print/receipt-selection',{templateId:promo.id,templateVersion:1,expectedTemplateId:standard.id,expectedTemplateVersion:standard.version})).activeReceipt;
  assert.equal(selected.id,promo.id);assert.equal(selected.version,1);
  const firstPromoSnapshot=queued('promo');assert.equal(JSON.parse(firstPromoSnapshot).templateId,promo.id);assert.equal(JSON.parse(firstPromoSnapshot).templateVersion,1);
  const promo2=ok(await call('/print/templates',{id:promo.id,expectedVersion:1,config:{...promo.config,header:'Updated offer'}}));assert.equal(promo2.version,2);
  assert.equal(JSON.parse(queued('still-promo-1')).templateVersion,1);assert.equal(ok(await call('/print/state')).activeReceipt.version,1);
  assert.equal((await call('/print/receipt-selection',{templateId:promo.id,templateVersion:1,expectedTemplateId:promo.id,expectedTemplateVersion:1})).status,409);
  assert.equal(ok(await call('/print/receipt-selection',{templateId:promo.id,templateVersion:2,expectedTemplateId:promo.id,expectedTemplateVersion:1})).activeReceipt.version,2);
  assert.equal(JSON.parse(queued('promo-2')).templateVersion,2);
  assert.equal(db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id='queue-before' AND purpose='customer'").get().snapshot,oldSnapshot);
  assert.equal(db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id='queue-promo' AND purpose='customer'").get().snapshot,firstPromoSnapshot);
  assert.equal(JSON.parse(db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id='queue-promo-2' AND purpose='kitchen'").get().snapshot).templateVersion,otherDefaults.find(t=>t.purpose==='kitchen').version);
  const autoPrinter=ok(await call('/print/devices',{name:'Customer',physicalKey:'synthetic-auto',profile:{}}),201).id;
  const explicitPrinter=ok(await call('/print/devices',{name:'Explicit',physicalKey:'synthetic-explicit',profile:{}}),201).id;
  ok(await call('/print/policy',{...policy,printerAssignments:{...policy.printerAssignments,customer:autoPrinter}}));
  ok(await call('/print/routes',{printerId:explicitPrinter,templateId:standard.id,trigger:'sale.completed'}));
  enqueuePrint(db,{...order,id:'gateway'});
  const jobs=db.prepare("SELECT printer_id,snapshot FROM print_jobs WHERE order_id='gateway' AND purpose='customer'").all();
  assert.equal(jobs.length,2);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===autoPrinter).snapshot).templateId,promo.id);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===autoPrinter).snapshot).templateVersion,2);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===explicitPrinter).snapshot).templateId,standard.id);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===explicitPrinter).snapshot).templateVersion,updated.version);
  const pinnedNative=ok(await call('/print/native-receipt',{orderId:order.id,paperWidth:80,purpose:'customer'}));assert.equal(pinnedNative.templateId,promo.id);assert.equal(pinnedNative.templateVersion,2);
  db.prepare("UPDATE orders SET tenant_id='tenant-b' WHERE id=?").run(order.id);
  assert.equal((await call('/print/native-receipt',{orderId:order.id,paperWidth:80,purpose:'customer',templateId:promo.id,templateVersion:2})).status,404);
  assert.equal((await call('/print/preview',{orderId:order.id,templateId:promo.id,templateVersion:2,paperWidth:80})).status,404);
  // Legacy tenant-only deployments can still read the printer settings and
  // perform normal printing, but cannot manage/override variants.
  delete process.env.PLATFORM_LOCATION_ID;
  assert.equal(ok(await call('/print/state')).canManageTemplates,false);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:'Denied legacy'}})).status,403);
  assert.equal((await call('/print/receipt-selection',{templateId:promo.id,templateVersion:2,expectedTemplateId:promo.id,expectedTemplateVersion:2})).status,403);
  assert.equal((await call('/print/native-test',{templateId:promo.id,templateVersion:2,paperWidth:58,purpose:'customer'})).status,403);
  assert.equal(ok(await call('/print/native-test',{paperWidth:58,purpose:'customer'})).templateId,promo.id);
 }finally{db.close();restoreEnv('PLATFORM_TENANT_ID',beforeTenant);restoreEnv('PLATFORM_LOCATION_ID',beforeLocation);}
});

test('compact customer layout preserves totals, renders one parent checkbox and nested bullets, real Name/Signature lines, 58/80mm, historical layout untouched',async()=>{
 const o=fixtureOrder();
 const baseline={
  'customer:58':'a4077ef236d101e4c8f6a63a551360f8802cd9b90f80e639fa5c6020b072d112',
  'customer:80':'cc007e0f5439d3f1ba7ef176057d06be82ce9e34b694e4ee3bc4bd7357eafaa1',
  'kitchen:58':'8dc01cb13ac68f5bd11cc3aa4aa7bed36fc8cd97808cc17bf977c363a0e4857c',
  'kitchen:80':'d9102e60823426db6e6b49c5a913439a1246b719038590969ffeb442c6c3f134',
  'cashier:58':'741c7c53755e52497a043092ff53e91d74b4b756221d13b6f4ac70d2df1fe3cf',
  'cashier:80':'c31a5bbc4edec84680f68fc820cae2dee66c8d9c6e74cdc30b4bc01ef1d7cfd6'
 };
 for(const purpose of ['customer','kitchen','cashier'])for(const width of [58,80]){
  const t={...defaults(purpose),width,businessName:'QA Restaurant / ร้านอาหาร',header:'Welcome',footer:'Come again',checkboxes:true,signoff:true,checker:true};
  const doc=createDocuments(o,t,simplePacking(o),{batchId:'QA'})[0];
  const legacy=await renderDocument(doc);
  assert.equal(svgHash(legacy.svg),baseline[purpose+':'+width],'old immutable snapshots must retain their exact vector rendering');
  if(purpose!=='customer')continue;
  const modernDoc={...doc,template:{...t,receiptLayoutVersion:2}};
  const modern=await renderDocument(modernDoc);
  assert.equal(modern.width,width===58?384:576);assert(modern.png.subarray(1,4).toString()==='PNG');
  assert(modern.height<legacy.height,'compact layout should reduce paper length on representative receipt');
  assert.equal((modern.svg.match(/stroke-width="1\.6"/g)||[]).length,2,'one checkable box per parent item');
  assert.equal((modern.svg.match(/<circle /g)||[]).length,2,'one nested bullet for each selected modifier');
  assert(modern.svg.includes('Bacon')&&modern.svg.includes('No Tomato'));
  assert(!modern.svg.includes('+ Bacon')&&!modern.svg.includes('+ No Tomato'));
  assert(modern.svg.includes('Note:')&&modern.svg.includes('ไม่ใส่'));
  assert(!modern.svg.includes('Packed by')&&!modern.svg.includes('Time __________')&&!modern.svg.includes('Checked by'));
  assert.equal((modern.svg.match(/>Name<\/text>/g)||[]).length,1);
  assert.equal((modern.svg.match(/>Signature<\/text>/g)||[]).length,1);
  const lines=[...modern.svg.matchAll(/<line x1="(\d+)" x2="(\d+)"[^>]*stroke-width="1\.4"/g)];
  assert.equal(lines.length,2);for(const line of lines)assert(Number(line[2])-Number(line[1])>200,'writing line too short');
  for(const value of ['THB 220.00','THB 30.00','THB 250.00','THB 60.00','THB 310.00','THB 5.00','THB 305.00'])assert(modern.svg.includes(value),'missing correct amount '+value);
  const bytes=await encodeDocument(modernDoc,{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'});
  assert.deepEqual([...bytes.subarray(0,2)],[27,64]);assert(bytes.length>1000);
  const compactNoChecks=await renderDocument({...modernDoc,template:{...modernDoc.template,checkboxes:false,signoff:false,checker:false}});
  assert.equal((compactNoChecks.svg.match(/stroke-width="1\.6"/g)||[]).length,0);assert(!compactNoChecks.svg.includes('>Signature</text>'));
 }
});
