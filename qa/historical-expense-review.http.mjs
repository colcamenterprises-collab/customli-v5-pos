import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
import {createHistoricalExpenseReviewHandler} from '../historical-expense-review.mjs';
const data=mkdtempSync(path.join(tmpdir(),'v5-historical-expense-review-http-'));
const loc='qa-location',fixture=await startPlatformAuthFixture({locationId:loc}),tenant=fixture.tenantId,foreign='foreign-tenant',h='a'.repeat(64),when='2026-01-01T00:00:00Z';
const form=(id,day,entries,deletedAt=null)=>({id,shiftDate:day,shift_date:day,submittedAtISO:day+'T23:00:00Z',deletedAt,payload:{expenses:entries,wages:[],totalExpenses:entries.reduce((n,e)=>n+Number(e.cost),0)}});
const one=[{cost:'10.00',item:'Synthetic private description'}],sales=[form('eligible','2026-01-01',Array.from({length:105},(_,i)=>({cost:'10.00',item:'Synthetic private '+i}))),form('null-cash','2026-01-03',one),form('exact-shift','2026-01-04',one),form('business','2026-01-05',one),form('multi-a','2026-01-06',one),form('multi-b','2026-01-06',one),form('zero','2026-01-07',[{cost:'0'}]),form('archived','2026-01-08',one,when)];
const archiveBytes=Buffer.from(JSON.stringify({schemaVersion:1,source:'synthetic',sourceSha256:h,tenantId:tenant,locationId:loc,sales,stock:[]}));
const digest=createHash('sha256').update(archiveBytes).digest('hex'),archivePath=path.join(data,'historical-daily-close-v1.json');writeFileSync(archivePath,archiveBytes,{mode:0o600});
const portServer=http.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
const env={PATH:process.env.PATH,HOME:process.env.HOME,PORT:String(port),V5_DATA_DIR:data,V5_BOOTSTRAP_PASSWORD:'IsolatedHistoryQa123',V5_API_PREFIX:'/v5/api',V5_PRINT_KDS_DB:'',V5_REQUIRE_STAFF_ACCESS:'false',PLATFORM_TENANT_ID:tenant,PLATFORM_LOCATION_ID:loc,PLATFORM_AUTH_INTROSPECT_URL:fixture.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:fixture.secret,V5_HISTORICAL_EXPENSE_REVIEW_SCOPE:tenant+'/'+loc,V5_HISTORICAL_EXPENSE_REVIEW_ARCHIVE_SHA256:digest};
const api=spawn(process.execPath,['server.mjs'],{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe']});let logs='';api.stderr.on('data',chunk=>logs+=chunk.toString());
const base='http://127.0.0.1:'+port+'/v5/api',headers={Authorization:'Bearer '+fixture.token},u='/historical-daily-close/expense-review',dates='?from=2026-01-01&to=2026-01-31';
const request=(suffix='',options={})=>fetch(base+u+dates+suffix,{headers,...options});
const stable=()=>{const db=new DatabaseSync(path.join(data,'pos.sqlite'),{readOnly:true});try{return createHash('sha256').update(JSON.stringify(Object.fromEntries(['orders','shifts','shift_cash_movements','shift_movement_receipts','shift_expense_reviews','business_expenses','expense_audit','expense_bank_batches','expense_bank_transactions','shift_signoffs','stock_counts','stock_movements','shift_reconciliations'].map(t=>[t,db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)?db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all():null])))).digest('hex');}finally{db.close();}};
const pnl=async()=>{const r=await fetch(base+'/reports/profit-loss?from=2026-01-01&to=2026-01-31',{headers});assert.equal(r.status,200);return r.json();};
try{
 let ready=false;for(let i=0;i<100;i++){try{ready=(await fetch(base+'/readyz')).ok;if(ready)break;}catch{}await new Promise(r=>setTimeout(r,50));}assert(ready,'Isolated server not ready: '+logs);
 assert.equal((await fetch(base+u+dates)).status,401);assert.equal((await fetch(base+'/me',{headers})).status,200);
 const db=new DatabaseSync(path.join(data,'pos.sqlite'));
 try{
 const shift=db.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,closing_cash,tenant_id) VALUES(?,?,?,?,?,?)');
 shift.run('null-shift','2026-01-02T22:30:00Z',when,0,0,null);shift.run('exact-shift','2026-01-03T22:30:00Z',when,0,0,tenant);shift.run('foreign-shift','2026-01-01T01:00:00Z',when,0,0,foreign);
 const cash=db.prepare("INSERT INTO shift_cash_movements(id,shift_id,direction,amount,description,place,recorded_by,created_at,tenant_id) VALUES(?,?,'out',1000,'private fixture','fixture','actor',?,?)");
 cash.run('null-native-secret-1','null-shift',when,null);cash.run('null-native-secret-2','null-shift',when,null);cash.run('foreign-native-secret','foreign-shift',when,foreign);
 const expense=db.prepare("INSERT INTO business_expenses(id,receipt_date,supplier,category,description,amount_minor,payment_method,classification,source,created_at,updated_at,created_by,updated_by,tenant_id) VALUES(?,?,'private supplier','Food & Beverage','private description',1000,'Other','business','manual',?,?,'actor','actor',?)");
 expense.run('business-native-secret','2026-01-05',when,when,tenant);expense.run('foreign-business-secret','2026-01-01',when,when,foreign);
 }finally{db.close();}
 const before=stable(),pnlBefore=await pnl(),archiveBefore=readFileSync(archivePath);
 let r=await request('&status=all');assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'private, no-store');const a=await r.json();assert.deepEqual(a.counts,{eligible_archive_projection:105,held:5,zero_evidence:1,archived_evidence:1});assert.equal(a.results,112);assert.equal(a.rows.length,100);assert.equal(a.accountingIncluded,false);assert.equal(a.postingAvailable,false);assert.equal(a.archiveSha256,digest);assert.equal(a.sourceSha256,h);assert.equal(a.evidenceSha256.length,64);
 assert.deepEqual(await(await request('&status=all')).json(),a);
 assert.equal((await request('&page=2&status=all')).status,400);
 const b=await(await request('&status=all&page=2&assessment='+a.assessmentSha256)).json();assert.equal(b.rows.length,12);assert.equal(new Set([...a.rows,...b.rows].map(x=>x.sourceKey)).size,112);assert.equal(b.assessmentSha256,a.assessmentSha256);
 const held=await(await request('&status=held')).json();assert.equal(held.results,5);const nullCash=held.rows.find(x=>x.sourceForm==='null-cash');assert.equal(nullCash.status,'held');assert.equal(nullCash.candidateCounts.legacy_null_cash_amount,2);assert.ok(held.rows.find(x=>x.sourceForm==='exact-shift').reasons.includes('exact_native_shift_date'));assert.ok(held.rows.find(x=>x.sourceForm==='business').reasons.includes('exact_business_amount'));
 assert.equal(JSON.stringify(held).includes('native-secret'),false);assert.equal(JSON.stringify(held).includes('foreign-business-secret'),false);assert.equal(JSON.stringify(held).includes('Synthetic private'),false);assert.ok(held.rows.every(x=>!('evidence' in x)));
 for(const [s,n] of [['eligible_archive_projection',105],['zero_evidence',1],['archived_evidence',1]])assert.equal((await(await request('&status='+s)).json()).results,n);
 assert.equal((await request('&assessment='+'f'.repeat(64))).status,409);assert.equal((await request('&status=all&status=held')).status,400);assert.equal((await request('&tenantId='+foreign)).status,400);
 assert.equal((await request('',{method:'POST',body:'{}'})).status,405);
 fixture.setRole('Manager');fixture.setStaffAccess([{tenantId:tenant,locations:[loc],permissions:['applications.dashboard','operations.closing.financial']}]);assert.equal((await request()).status,403);
 fixture.setRole('Cashier');assert.equal((await request()).status,403);fixture.setRole('Owner');fixture.setLocation('other-location');assert.equal((await request()).status,403);fixture.setLocation(loc);
 assert.equal((await request('',{headers:{...headers,'x-customli-mode':'POS','x-customli-location':loc,'x-customli-installation':'fixture-device-123456'}})).status,403);
 const direct=(scope,config,user)=>{let status;createHistoricalExpenseReviewHandler({dir:data,scope,env:config})(new URL('http://fixture'+u+dates),'GET',{writeHead:x=>status=x,end:()=>{}},user);return status;};const owner={role:'Owner',tenantId:tenant,intelligenceLocationVerified:true};
 assert.equal(direct({tenantId:tenant,locationId:loc},{},owner),404);assert.equal(direct({tenantId:tenant,locationId:loc},env,{...owner,tenantId:foreign}),404);assert.equal(direct({tenantId:tenant,locationId:'wrong'},env,owner),404);
 // Original archive route and P&L unchanged, including raw source form identity.
 assert.equal((await fetch(base+'/historical-daily-close/expenses'+dates,{headers})).status,200);
 assert.equal((await(await fetch(base+'/historical-daily-close/eligible',{headers})).json()).form.sales.id,'eligible');
 assert.deepEqual(await pnl(),pnlBefore);assert.equal(stable(),before);assert.deepEqual(readFileSync(archivePath),archiveBefore);
 writeFileSync(archivePath,Buffer.from('{}'));assert.equal((await request()).status,503);writeFileSync(archivePath,archiveBefore);
 assert.equal(stable(),before);assert.deepEqual(readFileSync(archivePath),archiveBefore);
 console.log('PASS owner-only exact location, staff/device/foreign denied, private candidate counts, 112 rows/5 held/105 eligible/1 zero/1 archived, paginated replay, archive hash fail closed, P&L and native financial tables byte-equivalent');
}finally{await fixture.close();if(api.exitCode===null){api.kill();await new Promise(r=>api.once('exit',r));}rmSync(data,{recursive:true,force:true});}
