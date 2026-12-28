import assert from 'node:assert/strict';
import {retryOrder,isCheckoutTransient,readRetryAfter} from '../checkout-retry.mjs';
const original={idempotencyKey:'saved-123',expectedShiftId:'shift-abc',items:[{productId:'x',quantity:1}],paymentMethod:'QR'};
const failure=(status,retryAfterMs)=>Object.assign(Error('retry fixture'),{status,retryAfterMs});
for(const cases of [[failure(503,1000)],[failure(429,2000)],[new TypeError('fetch failed')],[failure(500),failure(502)]]){
 const attempts=[],waits=[];let n=0;
 const result=await retryOrder(async command=>{attempts.push(command);assert.deepEqual(command,original);if(n<cases.length)throw cases[n++];return{id:'one-receipt'}},original,{wait:async ms=>waits.push(ms)});
 assert.equal(result.id,'one-receipt');assert.equal(attempts.length,cases.length+1);assert(waits.every(ms=>ms>=250));
}
let n=0;await assert.rejects(retryOrder(async()=>{n++;throw failure(429,60000)},original,{wait:async()=>assert.fail('must not ignore Retry-After')}),e=>e.status===429);assert.equal(n,1);
for(const status of [400,401,403,409,422,501]){let count=0;await assert.rejects(retryOrder(async()=>{count++;throw failure(status)},original,{wait:async()=>assert.fail('terminal must not retry')}),e=>e.status===status);assert.equal(count,1)}
let count=0,changed=false;await assert.rejects(retryOrder(async()=>{count++;throw failure(503,1000)},original,{sameContext:()=>!changed,wait:async()=>{changed=true}}),e=>e.status===409);assert.equal(count,1);
let sent=0;await assert.rejects(retryOrder(async()=>sent++,{...original,idempotencyKey:''}),/identity/);assert.equal(sent,0);
let mutable=structuredClone(original);let calls=0;
await retryOrder(async body=>{assert.deepEqual(body,original);if(!calls++){mutable.items[0].quantity=99;body.items[0].quantity=77;throw failure(503)}return{id:'single'}},mutable,{wait:async()=>{}});
assert.equal(readRetryAfter('1'),1000);assert.equal(readRetryAfter('Thu, 01 Jan 1970 00:00:02 GMT',1000),1000);assert.equal(readRetryAfter('bad'),undefined);assert.equal(readRetryAfter(null),undefined);assert(isCheckoutTransient(failure(429)));assert(!isCheckoutTransient(failure(409)));
console.log('PASS bounded exact-key checkout replay 503/429/network/500/502, terminal denial, context switch, immutable payload, Retry-After budget');
