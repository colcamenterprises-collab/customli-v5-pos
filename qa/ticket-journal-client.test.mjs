import test from 'node:test';import assert from 'node:assert/strict';import {createDurableTicketJournal} from '../ticket-journal-client.mjs';
const setup=(request,storage=new Map(),onCommitted=()=>{})=>createDurableTicketJournal({request,key:'account-a',storage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},onCommitted});
const ticket='ticket-one',s=qty=>({ticketId:ticket,items:[{qty}]}),d=qty=>({ticketId:ticket,cart:[qty],snapshot:s(qty)});
test('offline addition durable; restart restores exactly; destructive changes wait for acknowledgement and retry stable',async()=>{
 const memory=new Map(),calls=[];let offline=true,last;
 const request=async(p,m,b)=>{calls.push(b);if(offline)throw Error('offline');return {recorded:true,id:'saved'}};
 let j=setup(request,memory,x=>last=x);
 await assert.rejects(j.checkpoint(s(2),d(2)),/offline/);assert.deepEqual(last,d(2));assert.equal(j.getPending().length,1);
 j=setup(request,memory,x=>last=x);assert.deepEqual(j.getDraft(),d(2));offline=false;await j.flush();assert.equal(calls[0].requestId,calls[1].requestId);
 offline=true;await assert.rejects(j.transition('checkpoint',s(1),d(1)),/offline/);assert.deepEqual(j.getDraft(),d(2));
 const pending=j.getPending()[0].body;assert.throws(()=>j.checkpoint(s(3),d(3)),/awaiting confirmation/);
 j=setup(request,memory,x=>last=x);assert.deepEqual(j.getDraft(),d(2));offline=false;await j.transition('checkpoint',s(1),d(1));
 assert.equal(calls.at(-1).requestId,pending.requestId);assert.deepEqual(j.getDraft(),d(1));assert.deepEqual(last,d(1));
});
test('Clear All waits for acknowledgement, uses previous revision, then local draft removed',async()=>{
 const calls=[];let release,delay=false,last;
 const j=setup(async(p,m,b)=>{calls.push([p,b]);if(delay)await new Promise(r=>release=r);return {id:'saved',recorded:true}},new Map(),x=>last=x);
 await j.checkpoint(s(3),d(3));delay=true;const pending=j.transition('clear',s(3),null);
 await new Promise(r=>setImmediate(r));assert.deepEqual(j.getDraft(),d(3));assert.equal(calls[1][0],'/cleared-tickets');assert.equal(calls[1][1].previousRequestId,calls[0][1].requestId);
 release();await pending;assert.equal(j.getDraft(),null);assert.equal(last,null);
});
test('different view detects concurrent durable draft revision and cannot overwrite',async()=>{
 const memory=new Map(),req=async()=>({id:'one',recorded:true});const a=setup(req,memory),b=setup(req,memory);await a.checkpoint(s(2),d(2));assert.throws(()=>b.checkpoint(s(3),d(3)),/another POS tab/);
});
test('native payment acknowledgement preserves queued positive evidence and clears payable draft only',async()=>{
 const memory=new Map(),req=async()=>{throw Error('offline')};const j=setup(req,memory);await assert.rejects(j.checkpoint(s(2),d(2)));j.settle(ticket);assert.equal(j.getDraft(),null);assert.equal(j.getPending().length,1);assert.equal(setup(req,memory).getPending().length,1);
});
