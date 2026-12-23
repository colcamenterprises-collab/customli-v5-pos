import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {chromium} from '@playwright/test';

const dist=path.resolve(process.env.SHIFT_QA_DIST||'test-dist');
const native=process.env.SHIFT_QA_NATIVE==='1';
const dashboard=process.env.SHIFT_QA_DASHBOARD||'/v5-dashboard-test/';
assert(existsSync(path.join(dist,'index.html')));
const server=http.createServer((req,res)=>{
 const p=new URL(req.url,'http://127.0.0.1').pathname;
 if(p===dashboard){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Dashboard handoff fixture</title>');return;}
 if(p==='/shell.html'){res.setHeader('Content-Type','text/html');res.end(`<!doctype html><script>window.handoffs=[];window.addEventListener('message',e=>{if(e.source===document.querySelector('iframe')?.contentWindow&&e.origin===location.origin&&e.data?.type==='customli:open-dashboard')window.handoffs.push(e.data)})</script><iframe src="/" style="border:0;width:100vw;height:95vh"></iframe>`);return;}
 const file=path.resolve(dist,'.'+(p==='/'?'/index.html':p));
 if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);res.end();return;}
 res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
async function verify({eligible,choice,width,failOnce=false,refreshFailure=false}){
 const context=await browser.newContext({viewport:{width,height:850}});
 let shift={id:'closed-test-shift-23',opened_at:'2026-12-23T11:00:00Z',opening_cash:0},closeCalls=0,errors=[];
 try{
  await context.addInitScript(()=>{sessionStorage.setItem('customli-platform-session','fixture-staff');sessionStorage.setItem('customli-device-id','fixture-pos');sessionStorage.setItem('customli-location-id','fixture-location');});
  await context.route('**/api/**',route=>{
   const req=route.request(),p=new URL(req.url()).pathname;
   const json=(data,status=200)=>route.fulfill({status,json:data});
   if(p.endsWith('/me'))return json({id:'fixture-staff',tenantId:'tenant-fixture',username:'Staff',role:'Cashier'});
   if(p.endsWith('/shift/close')){
    closeCalls++;assert.equal(req.postDataJSON().closingCash,138.75);assert.deepEqual(req.postDataJSON().movements,[]);
    if(failOnce&&closeCalls===1)return json({message:'Could not close shift. Try again.'},400);
    assert(shift);shift=null;return json({ok:true,message:'Shift closed',...(eligible?{dailyCloseShiftId:'closed-test-shift-23'}:{})});
   }
   if(p.endsWith('/shift')){if(refreshFailure&&!shift)return json({message:'Could not refresh shift'},503);return json({shift})}
   if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
   if(p.endsWith('/food-model/recipes'))return json({recipes:[]});
   if(p.endsWith('/print/policy'))return json({manual:{},automatic:{}});
   return json([]);
  });
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base+(native?'/shell.html':'/'));
  const scope=native?page.frameLocator('iframe'):page;
  await scope.getByRole('button',{name:'Shift Open',exact:true}).click();
  await scope.getByRole('button',{name:'Close shift',exact:true}).click();
  await scope.getByLabel('Cash counted in register (THB)').fill('138.75');
  await scope.getByRole('button',{name:'Confirm Close Shift',exact:true}).click();
  if(failOnce){
   await scope.getByText('Could not close shift. Try again.',{exact:true}).waitFor();
   assert.equal(await scope.getByLabel('Cash counted in register (THB)').inputValue(),'138.75');
   assert.equal(await scope.getByRole('dialog',{name:'Shift submitted'}).count(),0);
   await scope.getByRole('button',{name:'Confirm Close Shift',exact:true}).click();
  }
  const modal=scope.getByRole('dialog',{name:'Shift submitted'});await modal.waitFor();
  const backdrop=scope.locator('.backdrop');
  assert.equal(await backdrop.evaluate(e=>getComputedStyle(e).position),'fixed');
  await backdrop.click({position:{x:3,y:3}});await page.waitForTimeout(350);assert(await modal.isVisible(),'Confirmation must survive backdrop click and refresh');
  assert.equal(await modal.getByRole('button',{name:'Complete Daily Sales & Stock',exact:true}).count(),eligible?1:0);
  assert.equal(await modal.getByRole('button',{name:'Exit to POS',exact:true}).count(),1);
  assert.equal(closeCalls,failOnce?2:1);
  if(choice==='complete'){
   await modal.getByRole('button',{name:'Complete Daily Sales & Stock',exact:true}).click();
   if(native){
    await page.waitForFunction(()=>window.handoffs.length===1);
    assert.deepEqual(await page.evaluate(()=>window.handoffs),[{type:'customli:open-dashboard',closeShift:'closed-test-shift-23'}]);
    assert(await modal.isVisible(),'Native confirmation stays open until handoff changes screen');
   }else{
    await page.waitForURL(base+dashboard+'?closeShift=closed-test-shift-23');
   }
  } else {
   await modal.getByRole('button',{name:'Exit to POS',exact:true}).click();await modal.waitFor({state:'detached'});
   await scope.getByRole('button',{name:'Shift Closed',exact:true}).waitFor();
   assert.equal(await scope.getByRole('button',{name:'Complete Daily Sales & Stock',exact:true}).count(),0);assert.equal(closeCalls,failOnce?2:1);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS',native?'native':'web',eligible?'eligible':'ineligible',choice,width,failOnce?'retry':'',refreshFailure?'refresh error':'');
 }finally{await context.close();}
}
try{
 await verify({eligible:true,choice:'exit',width:834});
 await verify({eligible:true,choice:'complete',width:390});
 await verify({eligible:false,choice:'exit',width:834});
 await verify({eligible:true,choice:'exit',width:834,failOnce:true});
 await verify({eligible:true,choice:'exit',width:390,refreshFailure:true});
}finally{await browser.close();await new Promise(resolve=>server.close(resolve))}
