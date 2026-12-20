import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHistoricalCloseHandler,validateHistoricalClose} from '../historical-daily-close.mjs';

const archive={schemaVersion:1,source:'Historical forms fixture',tenantId:'t1',locationId:'store-a',sales:[
 {id:'first',shiftDate:'2026-12-19',shift_date:'2026-12-19',submittedAtISO:'2026-12-20T03:11:04',completedBy:'Staff A',deletedAt:null,payload:{rollsEnd:0,meatEnd:null,drinkStock:{Cola:0},cashSales:1200}},
 {id:'second',shiftDate:'2026-12-19T00:00:00.000Z',shift_date:'2026-12-18',submittedAtISO:'2026-12-20T04:11:04',completedBy:'Staff B',deletedAt:null,payload:{rollsEnd:7,meatEnd:0,drinkStock:[],receiptCounts:{}}},
 {id:'archived',shiftDate:'2026-12-19',shift_date:null,submittedAtISO:'2026-12-19T23:59:00',completedBy:'Staff C',deletedAt:'2026-12-20T08:00:00',payload:{}}
],stock:[{id:'stock1',salesId:'first',burgerBuns:1,meatWeightG:0,drinksJson:{Cola:0},deletedAt:null}]};
const owner={role:'Owner',tenantId:'t1'};
const fixture=(t,data=archive,scope={tenantId:'t1',locationId:'store-a'})=>{
 const dir=mkdtempSync(join(tmpdir(),'archive-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 if(data)writeFileSync(join(dir,'historical-daily-close-v1.json'),JSON.stringify(data));
 const fn=createHistoricalCloseHandler({dir,scope});
 return (suffix='',user=owner,method='GET')=>{
  let result;const res={writeHead(status,headers){result={status,headers};},end(raw){result.body=JSON.parse(raw);}};
  fn(new URL('http://localhost/v5/api/historical-daily-close'+suffix),method,res,user);
  return result;
 };
};
test('exact source IDs, same-day forms, archives, and distinct date conventions',t=>{
 const call=fixture(t);
 let x=call('?date=2026-12-19');
 assert.deepEqual([x.status,x.body.results,x.body.archivedCount],[200,2,1]);
 assert.deepEqual(x.body.forms.map(f=>[f.id,f.shiftDate,f.secondaryDate,f.stockRecord]),[['second','2026-12-19','2026-12-18','missing'],['first','2026-12-19','2026-12-19','linked']]);
 assert.deepEqual(call('?date=2026-12-18').body.forms.map(f=>f.id),['second']);
 assert.deepEqual(call('?status=archived').body.forms.map(f=>f.id),['archived']);
 assert.deepEqual(call('?q=Staff%20B').body.forms.map(f=>f.id),['second']);
 assert.equal(call('?date=2026-02-31').status,400);
 assert.equal(call('?page=0').status,400);
});
test('raw source preserves zeros and nulls, holds no inferred shift joins',t=>{
 const call=fixture(t);
 const x=call('/first');
 assert.equal(x.headers['Cache-Control'],'private, no-store');
 assert.deepEqual(x.body.form.sales.payload,{rollsEnd:0,meatEnd:null,drinkStock:{Cola:0},cashSales:1200});
 assert.equal(x.body.form.stock.burgerBuns,1);
 assert.equal(x.body.form.shiftId,undefined);
 assert.equal(call('/archived').body.form.archived,true);
 assert.equal(call('/second').body.form.stock,null);
 assert.equal(call('/missing').status,404);
});
test('archive is owner-only and qualified by trusted tenant and location',t=>{
 const call=fixture(t);
 for(const u of [{role:'Manager',tenantId:'t1'},{role:'Cashier',tenantId:'t1'},{role:'Owner',tenantId:'t1',device:{mode:'POS'}}])assert.equal(call('',u).status,403);
 assert.equal(call('?tenantId=t1&locationId=store-a',{role:'Owner',tenantId:'t2'}).status,404);
 assert.equal(fixture(t,archive,{tenantId:'t1',locationId:'elsewhere'})().status,404);
 assert.equal(fixture(t,null)().status,404);
 assert.equal(call('/first',owner,'POST').status,405);
 assert.equal(call('/first',owner,'DELETE').status,405);
 assert.throws(()=>validateHistoricalClose({...archive,sales:[archive.sales[0],archive.sales[0]]}));
 assert.throws(()=>validateHistoricalClose({...archive,stock:[{...archive.stock[0],salesId:'orphaned'}]}));
});
