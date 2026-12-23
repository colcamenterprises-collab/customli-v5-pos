// Browser integration checks use a fake native bridge; they are not hardware acceptance.
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {chromium} from '@playwright/test';
const root=path.resolve(import.meta.dirname,'../android-dist');
const server=http.createServer((req,res)=>{try{const route=decodeURIComponent(new URL(req.url,'http://localhost').pathname);const file=path.resolve(root,'.'+(route==='/'?'/index.html':route));if(!file.startsWith(root+path.sep))throw Error();const data=readFileSync(file);res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':file.endsWith('.svg')?'image/svg+xml':'application/octet-stream'});res.end(data);}catch{res.writeHead(404);res.end();}});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.CHROMIUM_EXECUTABLE_PATH}:{})});
const closeId='713acfd1-c802-4f81-8980-23cf67af0817';
const lease=new Date(Date.now()+3600000).toISOString();
const device={id:'device-one',tenantId:'tenant-one',locationId:'location-one',name:'Counter',mode:'CDS',posDeviceId:'pos-one',station:'Expo',offlineUntil:lease};
async function scenario({mode='CDS',network=false,status=200,expired=false,stale=false,registered=true,closeAllowed=true}={}){
 const context=await browser.newContext({viewport:{width:1280,height:800}});
 await context.addInitScript(({device,mode,network,status,expired,stale,registered})=>{
  if(window!==window.top)return;
  let record=registered?{token:'secret-account-token',deviceToken:'secret-device-token',device:{...device,mode,offlineUntil:expired?'2020-01-01T00:00:00Z':device.offlineUntil}}:null;
  window.__nativeRecord=()=>record;window.__openings=[];
  window.Capacitor={isNativePlatform:()=>true,Plugins:{ExternalNavigation:{openDashboard:async args=>window.__openings.push(args)},DeviceIdentity:{read:async()=>({installationId:'11111111-1111-4111-8111-111111111111',...(record?{credential:JSON.stringify(record)}:{})}),save:async({credential})=>{record=JSON.parse(credential);},clear:async()=>{record=null;}},CapacitorHttp:{request:async({url,method,data})=>{
   const p=new URL(url).pathname;
   if(p.endsWith('/browser-handoff'))return {status:200,data:{code:'one-time-fixture'}};
   if(p.endsWith('/me')){if(network)throw Error('Offline');return{status,data:status===200?{id:'owner',memberships:[{tenantId:'tenant-one',role:'Owner'}]}:{message:'Session ended'}};}
   if(p.endsWith('/devices/self')){if(network)throw Error('Offline');return{status,data:status===200?{...record.device}:{message:'Device revoked'}};}
   if(p.endsWith('/devices/peers'))return{status:200,data:[]};
   if(p.endsWith('/display/terminals'))return{status:200,data:[{id:'account:owner:pos-installation'}]};
   if(p.endsWith('/locations'))return{status:200,data:[{id:'location-one',tenantId:'tenant-one',name:'Rawai',role:'Owner'}]};
   if(p.endsWith('/devices'))return{status:200,data:[{id:'pos-one',name:'Front counter',mode:'POS',locationId:'location-one',tenantId:'tenant-one'}]};
   if(p.endsWith('/login'))return{status:200,data:{token:'account-session',expiresAt:new Date(Date.now()+3600000).toISOString(),user:{id:'owner'}}};
   if(p.endsWith('/devices/register'))return{status:200,data:{token:'new-device-token',device:{...device,mode:data.mode,posDeviceId:data.posDeviceId}}};
   if(p.endsWith('/display'))return{status:200,data:{items:[{name:'Double Burger',quantity:2,unitPrice:15000}],subtotal:30000,discount:3000,total:27000,state:'recorded',branding:{name:'Smash Brothers Burgers'},stale}};
   return{status:200,data:{...device,mode}};
  }}}};
 },{device,mode,network,status,expired,stale,registered});
 // Reused KDS requests are actual fetch from the local iframe.
 const mockKitchenApi=route=>{const url=route.request().url();return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(url.includes('/api/me')?{id:'device-one',station:'Expo',label:'Expo'}:[])});};
 await context.route('https://customli.io/v5-kds/**',mockKitchenApi);
 await context.route('https://customli.io/v5-kds-test/**',mockKitchenApi);
 let closed=false, closeRequests=0;
 await context.route('https://customli.io/**',async route=>{
  const url=new URL(route.request().url()), p=url.pathname;
  const api=process.env.NATIVE_EXPECT_API||'/v5-test/api';
  if(!p.startsWith(api+'/')) return route.abort();
  const endpoint=p.slice(api.length);
  let data=[];
  if(endpoint==='/me')data={id:'fixture',role:closeAllowed?'Owner':'Cashier',displayName:'Fixture'};
  if(endpoint==='/shift')data={shift:closed?null:{id:closeId,opened_at:'2026-12-15T11:00:00Z'}};
  if(endpoint==='/sales-channels/prices')data={prices:{}};
  if(endpoint==='/food-model/recipes')data={recipes:[]};
  if(endpoint==='/shift/close'&&route.request().method()==='POST'){
   closeRequests++;closed=true;assert.deepEqual(route.request().postDataJSON(),{closingCash:12.34,movements:[]});
   data=closeAllowed?{dailyCloseShiftId:closeId}:{message:'Shift closed'};
  }
  return route.fulfill({status:200,json:data,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,OPTIONS'}});
 });
 const page=await context.newPage();await page.goto(base);return{context,page,count:()=>closeRequests};
}
try{
 for(const allowed of [true,false]){
  const t=await scenario({mode:'POS',closeAllowed:allowed});
  const pos=t.page.frameLocator('iframe[title="Point of sale"]');
  await pos.getByRole('button',{name:'Shift Open',exact:true}).click();
  await pos.getByRole('button',{name:'Close shift',exact:true}).click();
  await pos.getByLabel('Cash counted in register (THB)').fill('12.34');
  await pos.getByRole('button',{name:'Confirm Close Shift',exact:true}).click();
  await pos.getByRole('button',{name:'Shift Closed',exact:true}).waitFor();
  const confirmation=pos.getByRole('dialog',{name:'Shift submitted',exact:true});
  await confirmation.waitFor();
  await pos.locator('.backdrop').click({position:{x:3,y:3}});
  assert(await confirmation.isVisible(),'Shift confirmation must survive outside clicks');
  const launch=confirmation.getByRole('button',{name:'Complete Daily Sales & Stock',exact:true});
  const exit=confirmation.getByRole('button',{name:'Exit to POS',exact:true});
  assert.equal(await exit.count(),1);
  if(allowed){
   await launch.click();
   await t.page.waitForFunction(()=>window.__openings.length===1);
   assert.deepEqual(await t.page.evaluate(()=>window.__openings),[{handoffCode:'one-time-fixture',closeShift:closeId}]);
  }else{
   assert.equal(await launch.count(),0);
   assert.deepEqual(await t.page.evaluate(()=>window.__openings),[]);
  }
  await exit.click();
  await confirmation.waitFor({state:'detached'});
  await pos.getByRole('button',{name:'Shift Closed',exact:true}).waitFor();
  assert.equal(t.count(),1);
  assert.ok(await t.page.evaluate(()=>window.__nativeRecord()));
  await t.context.close();
 }
 console.log('PASS: authorized exact-shift handoff and denied no-offer, one close POST, session retained (native bridge mocked)');
}finally{await browser.close();server.close();}
