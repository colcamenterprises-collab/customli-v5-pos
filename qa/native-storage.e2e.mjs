import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync} from 'node:fs';
import {chromium} from '@playwright/test';
const source=readFileSync(new URL('../native-storage.mjs',import.meta.url),'utf8');
const safety=readFileSync(new URL('../native-payment-safety.mjs',import.meta.url),'utf8');
const server=http.createServer((req,res)=>{res.setHeader('Content-Type',req.url?.endsWith('.mjs')?'text/javascript':'text/html');res.end(req.url==='/storage.mjs'?source:req.url==='/safety.mjs'?safety:'<!doctype html><title>Isolated durability test</title>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
try{
 const page=await browser.newPage();await page.goto(`http://127.0.0.1:${server.address().port}`);
 await page.evaluate(async()=>{sessionStorage.setItem('customli-device-id','one');sessionStorage.setItem('customli-location-id','location');const s=await import('/storage.mjs');await s.cachePut('/products',[{id:'burger'}]);await s.prepareCommand({idempotencyKey:'stable',paymentMethod:'Cash',approval:{managerId:'manager',pin:'123456'},items:[{productId:'burger',quantity:1}]})});
 await page.reload();await page.evaluate(async()=>{await (await import('/storage.mjs')).markCommandAttention('stable','Session ended')});
 const restored=await page.evaluate(async()=>{const s=await import('/storage.mjs');let changed=false,second=false;try{await s.prepareCommand({idempotencyKey:'stable',items:[]})}catch{changed=true}try{await s.prepareCommand({idempotencyKey:'another',items:[]})}catch{second=true}return {pending:await s.pendingCommands(),cache:await s.cacheGet('/products'),changed,second}});
 assert.equal(restored.pending[0].state,'needs_attention');assert.equal(restored.pending.length,2);assert.equal(restored.pending[0].requiresApproval,true);assert.equal(restored.pending[0].body.approval,undefined);assert(!JSON.stringify(restored.pending).includes('123456'));assert.equal(restored.pending[0].body.idempotencyKey,'stable');assert.equal(restored.cache.value[0].id,'burger');assert.equal(restored.changed,true);assert.equal(restored.second,false);
 assert.equal(await page.evaluate(async()=>{sessionStorage.setItem('customli-device-id','two');return (await (await import('/storage.mjs')).pendingCommands()).length}),0);
 await page.evaluate(async()=>{sessionStorage.setItem('customli-device-id','one');await (await import('/storage.mjs')).resolveCommand('stable',{reason:'Manager resolved rejected request'})});await page.reload();assert.equal(await page.evaluate(async()=>(await (await import('/storage.mjs')).pendingCommands()).length),1);
 const closeSafety=await page.evaluate(async()=>{
  const s=await import('/storage.mjs'),payment=await import('/safety.mjs');
  const unresolved=await s.beginShiftClose('night');await s.acknowledgeCommand('another');
  const fence=await s.beginShiftClose('night');
  const fenced=await s.prepareCommand({idempotencyKey:'racing-payment',expectedShiftId:'night'}).then(()=>false,()=>true);
  await s.endShiftClose(fence.token);
  const command=await s.prepareCommand({idempotencyKey:'racing-payment',expectedShiftId:'night'});
  await s.markCommandAttention(command.body.idempotencyKey,'Original shift changed');
  const blockedReview=await s.beginShiftClose('night');
  const noRetry=await s.prepareCommand(command.body).then(()=>false,()=>true);
  await s.resolveCommand(command.body.idempotencyKey,{disposition:'reconciled_separately'});
  const clean=await s.beginShiftClose('night');
  await s.endShiftClose(clean.token);
  sessionStorage.removeItem('customli-device-id');
  const noScope=await s.beginShiftClose('night').then(()=>false,()=>true);
  return {unresolved:unresolved.blocked.length,fenced,noRetry,blockedReview:blockedReview.blocked.length,clean:!!clean.token,noScope, retry:[undefined,401,408,425,429,500,503,400,403,409].map(status=>payment.retryablePaymentError({status})), approval:payment.paymentNeedsManager({requiresApproval:true},{status:503})};
 });
 assert.deepEqual(closeSafety,{unresolved:1,fenced:true,noRetry:true,blockedReview:1,clean:true,noScope:true,retry:[true,true,true,true,true,true,true,false,false,false],approval:true});
 console.log('PASS real IndexedDB: reload durability, stable payment key, changed-command rejection and independent payment queue, device isolation, durable acknowledgement');
}finally{await browser.close();await new Promise(r=>server.close(r))}
