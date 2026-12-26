import test from 'node:test';
import assert from 'node:assert/strict';
import {createTicketClearCapture} from '../cleared-ticket-client.mjs';
test('failed capture retains cart; retry reuses reference after a lost acknowledgement',async()=>{
 const calls=[];let fail=true,cart=['burger'];const clear=createTicketClearCapture(async(p,m,b)=>{calls.push(b);if(fail)throw Error('offline');return {recorded:true,id:'saved'}});
 await assert.rejects(clear({items:['burger']},()=>cart=[]),/offline/);assert.deepEqual(cart,['burger']);fail=false;
 await clear({items:['burger']},()=>cart=[]);assert.deepEqual(cart,[]);assert.equal(calls[0].requestId,calls[1].requestId);
});
test('concurrent clears capture once; no reset before acknowledgement; changed draft gets new request',async()=>{
 let release,calls=[],reset=0;const clear=createTicketClearCapture(async(p,m,b)=>{calls.push(b);return new Promise(r=>release=r)});
 const first=clear({items:['burger']},()=>reset++);assert.equal(await clear({items:['burger']},()=>reset++),false);assert.equal(reset,0);release({recorded:true,id:'one'});await first;assert.equal(reset,1);assert.equal(calls.length,1);
 const second=clear({items:['fries']},()=>reset++);release({recorded:true,id:'two'});await second;assert.notEqual(calls[0].requestId,calls[1].requestId);
});
test('unexpected success body does not clear ticket',async()=>{
 let reset=false;const clear=createTicketClearCapture(async()=>({ok:true}));await assert.rejects(clear({items:['burger']},()=>reset=true),/not confirmed/);assert.equal(reset,false);
});
