import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const data=mkdtempSync(path.join(tmpdir(),'v5-historical-close-http-'));
const portServer=http.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
const fixture=await startPlatformAuthFixture();
const env={...process.env,PORT:String(port),V5_DATA_DIR:data,V5_BOOTSTRAP_PASSWORD:'IsolatedHistoryQa123',V5_API_PREFIX:'/v5/api',V5_PRINT_KDS_DB:'',V5_REQUIRE_STAFF_ACCESS:'false',PLATFORM_TENANT_ID:fixture.tenantId,PLATFORM_LOCATION_ID:'qa-location',PLATFORM_AUTH_INTROSPECT_URL:fixture.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:fixture.secret};
const api=spawn(process.execPath,['server.mjs'],{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe']});let logs='';
api.stderr.on('data',chunk=>logs+=chunk.toString());
const base='http://127.0.0.1:'+port+'/v5/api', headers={Authorization:'Bearer '+fixture.token};
const clean=()=>{
 const db=new DatabaseSync(path.join(data,'pos.sqlite'),{readOnly:true});
 try{return Object.fromEntries(['orders','shift_cash_movements','stock_counts','stock_movements','shift_reconciliations'].map(t=>[t,db.prepare('SELECT COUNT(*) n FROM '+t).get().n]));}finally{db.close();}
};
try{
 let ready=false;for(let i=0;i<100;i++){try{ready=(await fetch(base+'/readyz')).ok;if(ready)break;}catch{}await new Promise(r=>setTimeout(r,50));}
 assert(ready,'Isolated V5 server did not start: '+logs);
 assert.equal((await fetch(base+'/historical-daily-close')).status,401);
 assert.equal((await fetch(base+'/reports/profit-loss')).status,401);
 const identity=await fetch(base+'/me',{headers});assert.equal(identity.status,200);assert.equal((await identity.json()).role,'Owner');
 assert.equal((await fetch(base+'/historical-daily-close',{headers})).status,404);
 writeFileSync(path.join(data,'historical-daily-close-v1.json'),JSON.stringify({schemaVersion:1,source:'Historical forms fixture',tenantId:fixture.tenantId,locationId:'qa-location',sales:[{id:'legacy-form',shiftDate:'2026-12-19',submittedAtISO:'2026-12-20T03:00:00',payload:{rollsEnd:0,meatEnd:null,expenses:[{item:'Fixture cost',cost:'150.25'}],wages:[{name:'Fixture staff',amount:'600'}]},deletedAt:null}],stock:[]}),{mode:0o600});
 const before=clean();
 const pnl=await fetch(base+'/reports/profit-loss?period=month',{headers});assert.equal(pnl.status,200);assert.equal((await pnl.json()).sales.net_minor,0);
 let response=await fetch(base+'/historical-daily-close',{headers});assert.equal(response.status,200);assert.equal((await response.json()).forms[0].id,'legacy-form');
 response=await fetch(base+'/historical-daily-close/legacy-form',{headers});assert.equal(response.status,200);assert.deepEqual((await response.json()).form.sales.payload,{rollsEnd:0,meatEnd:null,expenses:[{item:'Fixture cost',cost:'150.25'}],wages:[{name:'Fixture staff',amount:'600'}]});
 response=await fetch(base+'/historical-daily-close/expenses?from=2026-12-19&to=2026-12-19',{headers});assert.equal(response.status,200);const history=await response.json();assert.equal(history.results,2);assert.deepEqual(history.rows.map(x=>x.amount_minor).sort((a,b)=>a-b),[15025,60000]);
 fixture.setRole('Manager');fixture.setStaffAccess([{tenantId:fixture.tenantId,locations:['qa-location'],permissions:['applications.dashboard','operations.stock.history','operations.closing.financial']}]);
 assert.equal((await fetch(base+'/historical-daily-close',{headers})).status,403);
 assert.equal((await fetch(base+'/historical-daily-close/expenses?from=2026-12-19&to=2026-12-19',{headers})).status,403);
 assert.equal((await fetch(base+'/reports/profit-loss?period=month',{headers})).status,403);
 fixture.setRole('Owner');
 assert.equal((await fetch(base+'/historical-daily-close/legacy-form',{method:'DELETE',headers})).status,405);
 assert.equal((await fetch(base+'/historical-daily-close/expenses',{method:'POST',headers})).status,405);
 assert.deepEqual(clean(),before);
 console.log('PASS authenticated isolated Dashboard owner API, manager denied with financial/stock grants, native ledgers unchanged');
}finally{await fixture.close();if(api.exitCode===null){api.kill();await new Promise(r=>api.once('exit',r));}rmSync(data,{recursive:true,force:true});}
