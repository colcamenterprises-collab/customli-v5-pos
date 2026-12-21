import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,rmSync,renameSync,symlinkSync,chmodSync,truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {createGrabSettlementReader} from '../grab-settlement-source.mjs';
const scope={tenantId:'t',locationId:'l',currency:'THB'}, range={...scope,postingFrom:'2026-12-20',postingTo:'2026-12-23'};
const order={...scope,id:'order',type:'order',reference:'long-id',referenceKind:'stable',serviceDate:'2026-12-19',grossMinor:1000,merchantDiscountMinor:0,refundMinor:0,partnerCreditMinor:0,feesMinor:100,feeTaxMinor:7,netMinor:893};
const posting={...scope,id:'paid',type:'payout',postedDate:'2026-12-23',amountMinor:893};
const env={...scope,schemaVersion:1,provider:'grab',rows:[order,posting,{...posting,id:'later',postedDate:'2026-12-24'}]};
function setup(t){const dir=mkdtempSync(join(tmpdir(),'grab-reader-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'grab-settlement-v1.json');
 return {dir,file,load:createGrabSettlementReader({dir,scope}),write(data){writeFileSync(file+'.new',JSON.stringify(data),{mode:0o600});renameSync(file+'.new',file);}};}
test('no file, wrong scopes and invalid Bangkok posting range',t=>{
 const s=setup(t);assert.equal(s.load(range).status,'not_configured');s.write(env);
 assert.equal(s.load({...range,tenantId:'another'}).status,'not_configured');
 assert.equal(s.load({...range,locationId:'another'}).status,'not_configured');
 assert.equal(s.load({...range,currency:'USD'}).status,'not_configured');
 assert.throws(()=>s.load({...range,postingTo:'2026-02-30'}),TypeError);
});
test('validates complete candidate before serving, applies payout window and retains earlier order evidence',t=>{
 const s=setup(t);s.write(env);assert.deepEqual(s.load(range).financeRows.map(x=>x.id),['order','paid']);
 assert.equal(s.load({...range,postingTo:'2026-12-22'}).financeRows.length,1);
 s.write({...env,rows:[order,{...posting,locationId:'other'}]});
 assert.deepEqual(s.load(range),{status:'unavailable',financeRows:[]});
 s.write({...env,rows:[{...order,netMinor:892}]});assert.equal(s.load(range).status,'unavailable');
 s.write({...env,rows:[order,order]});assert.equal(s.load(range).status,'unavailable');
});
test('file security and size gates enforce a restricted regular file',t=>{
 const s=setup(t);s.write(env);chmodSync(s.file,0o644);assert.equal(s.load(range).status,'unavailable');
 chmodSync(s.file,0o600);truncateSync(s.file,9*1024*1024);assert.equal(s.load(range).status,'unavailable');
 s.write(env);renameSync(s.file,s.file+'.hidden');symlinkSync(s.file+'.hidden',s.file);
 assert.equal(s.load(range).status,'unavailable');
});
