// Compiled Universal shell availability fixture with fake native APIs. No real device or installer.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync} from 'node:fs';
const {chromium}=await import(process.env.QA_PLAYWRIGHT_MODULE||'@playwright/test');
const root=path.resolve(process.env.QA_ANDROID_DIST||'android-dist'),fixture=JSON.parse(readFileSync(process.env.QA_ANDROID_MANIFEST,'utf8'));
const server=http.createServer((req,res)=>{try{const route=decodeURIComponent(new URL(req.url,'http://localhost').pathname);const file=path.resolve(root,'.'+(route==='/'?'/index.html':route));if(!file.startsWith(root+path.sep))throw Error();const bytes=readFileSync(file);res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':file.endsWith('.svg')?'image/svg+xml':'application/octet-stream'});res.end(bytes);}catch{res.writeHead(404);res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 for(const scenario of (process.env.QA_UPDATE_EXPECTED==='0'?['disabled']:['valid','tampered','wrong-environment'])){
  const context=await browser.newContext({viewport:{width:834,height:900}});
  try{
   await context.addInitScript(({fixture,scenario})=>{
    if(window!==window.top)return;
    const device={id:'fixture-device',tenantId:'fixture-tenant',locationId:'fixture-location',name:'Counter',mode:'CDS',posDeviceId:'fixture-pos',offlineUntil:new Date(Date.now()+3600000).toISOString()};
    let record={token:'fixture-account-token',deviceToken:'fixture-device-token',accountId:'fixture-owner',device,expiresAt:new Date(Date.now()+3600000).toISOString()};
    const requests=[];window.__updateRequests=requests;
    window.Capacitor={isNativePlatform:()=>true,Plugins:{
     DeviceIdentity:{read:async()=>({installationId:'fixture-installation',credential:JSON.stringify(record)}),save:async x=>{record=JSON.parse(x.credential)},clear:async()=>{record=null}},
     UpdateIdentity:{read:async()=>scenario==='wrong-environment'?{...fixture.runtime,environment:'production',packageName:'io.customli.v5pos'}:fixture.runtime},
     CapacitorHttp:{request:async input=>{requests.push({url:input.url,headers:input.headers,method:input.method});const p=new URL(input.url).pathname;
      if(p.endsWith('/me'))return {status:200,data:{id:'fixture-owner',memberships:[{tenantId:'fixture-tenant',role:'Owner'}]}};
      if(p.endsWith('/devices/self'))return {status:200,data:device};
      if(p.endsWith('/devices/heartbeat'))return {status:200,data:{}};
      if(p.endsWith('/devices/peers'))return {status:200,data:[]};
      if(p.endsWith('/display'))return {status:200,data:{state:'open',items:[{quantity:1,name:'Fixture Burger',unitPrice:10000}],subtotal:10000,total:10000}};
      if(p.endsWith('/language-policy'))return {status:200,data:{tenantId:'fixture-tenant',locationId:'fixture-location',languagePolicy:{enabledLocales:['en','th'],defaultLocale:'en'}}};
      if(p.endsWith('/staged-update-test.json'))return {status:200,data:scenario==='tampered'?{...fixture.envelope,signature:'A'.repeat(86)}:fixture.envelope};
      return {status:200,data:[]};
     }}
    }};
   },{fixture,scenario});
   const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(base);
   await page.getByText('Fixture Burger',{exact:false}).waitFor();await page.getByRole('button',{name:'Device settings'}).click();
   if(scenario==='valid'){await page.getByText('Update available',{exact:false}).waitFor();assert(await page.getByText('Continue using Customli. Installation requires a safe device handoff and manager confirmation.').isVisible());}
   else{await page.waitForTimeout(500);assert.equal(await page.getByText('Update available',{exact:false}).count(),0);}
   assert(await page.getByText('Fixture Burger',{exact:false}).isVisible());assert.equal(page.url(),base+'/');assert.deepEqual(errors,[]);
   const calls=await page.evaluate(()=>window.__updateRequests);
   const staged=calls.filter(x=>x.url.includes('staged-update-'));
   if(scenario==='disabled')assert.equal(staged.length,0);else{assert.equal(staged.length,1);assert(staged[0].url.endsWith('/staged-update-test.json'));assert(!staged[0].headers.Authorization);assert(!('X-Customli-Installation' in staged[0].headers));}
   assert(!calls.some(x=>x.url.endsWith('.apk')||x.url.includes('latest-release.json')));
   console.log('PASS compiled active CDS '+scenario+': no install/navigation/payment disruption, verified non-blocking availability only');
  }finally{await context.close()}
 }
}finally{await browser.close();await new Promise(r=>server.close(r))}
