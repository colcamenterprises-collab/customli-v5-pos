import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHistoricalCloseHandler,validateHistoricalClose,historicalExpenseRows} from '../historical-daily-close.mjs';
test('Historical cash evidence is immutable and location-scoped; alias, duplicate form and amount conflicts are explicit',()=>{
const dir=mkdtempSync(join(tmpdir(),'historical-expenses-'));try{
const form=(id,date,payload,deletedAt=null,shift_date=date)=>({id,shiftDate:date,shift_date,payload,submittedAtISO:date+'T12:00:00Z',deletedAt});
const a={schemaVersion:1,source:'fixture',tenantId:'t',locationId:'l',sales:[form('a','2026-01-02',{expenses:[{item:'Milk',cost:150.25},{item:'Milk',cost:150.25}],shiftExpenses:[{item:'Milk',cost:150.25}],wages:[{name:'Staff',amount:600}],otherPayments:[{name:'Conflict',cost:50,amount:60}]}),form('b','2026-01-02',{staffWages:[{name:'Staff',amount:'800.00'}]}),form('c','2026-01-01',{expenses:[{item:'Archived',cost:10}]},'2026-01-02')],stock:[]};
writeFileSync(join(dir,'historical-daily-close-v1.json'),JSON.stringify(a),{mode:0o600});
const rows=historicalExpenseRows(validateHistoricalClose(a));assert.equal(rows.length,7);assert.equal(new Set(rows.map(r=>r.source_key)).size,7);assert.equal(rows.filter(r=>r.alias_ambiguous).length,3);assert.equal(rows.filter(r=>r.multiple_active_forms).length,6);assert.equal(rows.find(r=>r.description==='Conflict').amount_minor,null);assert.equal(rows.find(r=>r.description==='Milk').amount_minor,15025);assert.equal(rows.find(r=>r.description==='Milk').source_row_sha256.length,64);assert.equal(rows.filter(r=>r.form_archived).length,1);
const h=createHistoricalCloseHandler({dir,scope:{tenantId:'t',locationId:'l'}}); const owner={role:'Owner',tenantId:'t'};
function call(user=owner,method='GET',path='/historical-daily-close/expenses?from=2026-01-01&to=2026-01-31'){let status,headers,body;h(new URL('http://fixture'+path),method,{writeHead:(x,y)=>{status=x;headers=y},end:x=>{body=JSON.parse(x)}},user);return {status,headers,body}};
const b=call();assert.equal(b.status,200);assert.equal(b.body.results,6);assert.equal(b.headers['Cache-Control'],'private, no-store');assert.equal(call(owner,'GET','/historical-daily-close/expenses?from=2026-01-01&to=2026-01-31&archived=1').body.results,7);assert.equal(call({...owner,role:'Manager'}).status,403);assert.equal(call({...owner,device:true}).status,403);assert.equal(call({...owner,tenantId:'other'}).status,404);assert.equal(call(owner,'POST').status,405);assert.equal(call(owner,'GET','/historical-daily-close/expenses?from=2026-01-31&to=2026-01-01').status,400);assert.equal(call(owner,'GET','/historical-daily-close/a').body.form.sales.id,'a');assert.equal(call(owner,'GET','/historical-daily-close').body.recordCount,3);assert.equal(createHistoricalCloseHandler({dir,scope:{tenantId:'t',locationId:'wrong'}})(new URL('http://fixture/historical-daily-close/expenses?from=2026-01-01&to=2026-01-31'),'GET',{writeHead:status=>assert.equal(status,404),end:()=>{}},owner),undefined);
}finally{rmSync(dir,{recursive:true,force:true})}});

test('Exact decimal evidence preserves zero, negative amount and unsafe precision without rounding',()=>{
 const values=['0.00',null,'-12.34','0.001','90071992547409.91','90071992547409.92'];
 const forms={schemaVersion:1,source:'fixture',tenantId:'t',locationId:'l',sales:[{id:'precision',shiftDate:'2026-01-01',shift_date:'2026-01-01',submittedAtISO:'2026-01-01T12:00:00Z',deletedAt:null,payload:{expenses:values.map((amount,i)=>({item:String(i),amount})),shiftExpenses:[]}}],stock:[]};
 const rows=historicalExpenseRows(validateHistoricalClose(forms));
 assert.deepEqual(rows.map(row=>row.amount_minor),[0,null,-1234,null,Number.MAX_SAFE_INTEGER,null]);
 assert.equal(rows.some(row=>row.alias_ambiguous),false);
});
