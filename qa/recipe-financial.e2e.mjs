import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const dir=mkdtempSync(tmpdir()+'/customli-recipe-financial-');
const token=randomBytes(32).toString('base64url'),tenantId=randomUUID(),locationId=randomUUID();
const auth=http.createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk;
 const body=JSON.parse(raw);
 res.setHeader('Content-Type','application/json');
 if(body.token!==token){res.statusCode=401;return res.end('{}')}
 return res.end(JSON.stringify({id:'financial-owner',memberships:[{tenantId,role:'Owner'}],locations:[{id:locationId,tenantId}]}));
});
await new Promise(resolve=>auth.listen(0,'127.0.0.1',resolve));
const reserve=http.createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
const api=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_DEMO_SEED:'0',V5_API_PREFIX:'/v5-test/api',V5_PRINT_KDS_DB:'',PLATFORM_AUTH_INTROSPECT_URL:`http://127.0.0.1:${auth.address().port}/api/auth/introspect`,PLATFORM_AUTH_SERVICE_SECRET:'isolated-test',PLATFORM_TENANT_ID:tenantId,PLATFORM_LOCATION_ID:locationId},stdio:['ignore','pipe','pipe']});
const exited=new Promise(resolve=>api.once('exit',(code,signal)=>resolve({code,signal})));
let log='';api.stderr.on('data',chunk=>log+=chunk);
async function call(path,method='GET',body,operational=false){const response=await fetch(`http://127.0.0.1:${port}/v5-test/api${path}`,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',...(operational?{'x-customli-installation':'financial-pos-installation-01','x-customli-mode':'POS','x-customli-location':locationId}:{})},body:body===undefined?undefined:JSON.stringify(body)});return{status:response.status,data:await response.json()}}
const ok=(response,status=200)=>{assert.equal(response.status,status,JSON.stringify(response.data));return response.data};
try{
 for(let i=0;i<100;i++){try{if((await call('/me')).status===200)break}catch{}if(api.exitCode!==null)throw Error(log);await new Promise(resolve=>setTimeout(resolve,30))}
 // Provision a new verified location before creating records; do not fabricate
 // tenant markers or use an operational POS session to read management reports.
 ok(await call('/onboarding/apply','POST',{organization:{id:tenantId,name:'Financial QA'},locations:[{id:locationId,name:'Financial QA',timezone:'Asia/Bangkok',currency:'THB'}]}));
 ok(await call('/categories','POST',{name:'Nigiri Sushi'}),201);
 const opened=ok(await call('/shift/open','POST',{openingCash:0},true),201).shift;
 const recipeBody=cost=>({name:'Financial Acceptance Recipe',status:'Approved',yieldQuantity:1,yieldUnit:'portion',lines:[{manual:true,manualName:'Financial test ingredient',lineType:'ingredient',quantity:1,unitUsed:'each',manualPackQuantity:1,manualPackUnit:'each',manualPackCostMinor:cost}]});
 const recipe=ok(await call('/recipe-costing','POST',recipeBody(800)),201).recipe;
 assert.equal(recipe.cost_per_serve_minor,800,'Recipe costs THB 8.00 per serving');
 const product=ok(await call('/products','POST',{name:'Financial Acceptance Menu Item',category:'Nigiri Sushi',price:100}),201);
 ok(await call('/products/'+product.id,'PATCH',{name:'Financial Acceptance Menu Item',category:'Nigiri Sushi',price:100,recipeId:recipe.id}));
 const first=ok(await call('/orders','POST',{idempotencyKey:'recipe-financial-first',expectedShiftId:opened.id,expectedTotalMinor:100000,items:[{productId:product.id,quantity:10}],paymentMethod:'Cash',received:1000,mode:'Takeaway'},true),201);
 assert.equal((await call('/shift-analytics/detail?shiftId='+opened.id,'GET',undefined,true)).status,403,'Operational POS context cannot read financial shift detail');
 const firstReport=ok(await call('/shift-analytics/detail?shiftId='+opened.id));
 assert.equal(first.items.reduce((sum,line)=>sum+line.quantity,0),10);
 assert.equal(firstReport.shift.gross_sales,100000,'Revenue is THB 1,000.00');
 assert.equal(firstReport.cogs_minor,8000,'COGS is THB 80.00');
 assert.equal(firstReport.gross_margin_minor,92000,'Gross profit is THB 920.00');
 assert.equal(firstReport.gross_margin_minor/firstReport.shift.net_sales*100,92,'Gross margin is 92%');
 ok(await call('/recipe-costing/'+recipe.id,'PATCH',recipeBody(1000)));
 const second=ok(await call('/orders','POST',{idempotencyKey:'recipe-financial-second',expectedShiftId:opened.id,expectedTotalMinor:10000,items:[{productId:product.id,quantity:1}],paymentMethod:'Cash',received:100,mode:'Takeaway'},true),201);
 const updatedReport=ok(await call('/shift-analytics/detail?shiftId='+opened.id));
 assert.equal(updatedReport.cogs_minor,9000,'New sale uses THB 10.00 cost while the original sale remains THB 80.00');
 assert.equal(updatedReport.gross_margin_minor,101000);
 const db=new DatabaseSync(dir+'/pos.sqlite',{readOnly:true});
 assert.equal(db.prepare('SELECT total_cost_minor FROM order_item_cost_snapshots WHERE order_item_id=?').get(first.items[0].id).total_cost_minor,8000,'Original order COGS snapshot is immutable after recipe edit');
 assert.equal(db.prepare('SELECT total_cost_minor FROM order_item_cost_snapshots WHERE order_item_id=?').get(second.items[0].id).total_cost_minor,1000,'Subsequent order snapshots the updated cost');
 db.close();
 const unlinked=ok(await call('/products','POST',{name:'Unlinked Cost Acceptance Item',category:'Nigiri Sushi',price:50}),201);
 ok(await call('/orders','POST',{idempotencyKey:'recipe-financial-unlinked',expectedShiftId:opened.id,expectedTotalMinor:5000,items:[{productId:unlinked.id,quantity:1}],paymentMethod:'Cash',received:50,mode:'Takeaway'},true),201);
 const incomplete=ok(await call('/shift-analytics/detail?shiftId='+opened.id));
 assert.equal(incomplete.costs_available,false,'Unlinked product cost must be marked incomplete');
 assert.equal(incomplete.cogs_minor,null,'Unlinked product must not be treated as zero cost');
 const dateParts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(first.created_at)).map(part=>[part.type,part.value]));
 const date=`${dateParts.year}-${dateParts.month}-${dateParts.day}`;
 const margins=ok(await call(`/shift-analytics/margins?from=${date}&to=${date}`));
 const unlinkedMargin=margins.items.find(item=>item.name==='Unlinked Cost Acceptance Item');
 assert.equal(unlinkedMargin.costs_available,false);
 assert.equal(unlinkedMargin.cogs_minor,null);
 console.log('PASS actual HTTP POS API financial acceptance: 10 x THB 100 sale, THB 8.00 recipe COGS, 92% margin, immutable historical snapshot, updated future cost and unavailable COGS for unlinked item');
}finally{if(api.exitCode===null)api.kill();await exited;await new Promise(resolve=>auth.close(resolve));rmSync(dir,{recursive:true,force:true})}
