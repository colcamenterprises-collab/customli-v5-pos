import assert from 'node:assert/strict';import {chromium} from '@playwright/test';
// Exercise actual launcher source with a local authenticated fake bridge and a
// same-origin child that observes the printer command. No actual printer.
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
try{for(const entry of ['menu','native-launch']){
 const page=await browser.newPage({viewport:{width:834,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>{
  if(window!==window.top)return;
  const device={id:'device-test',installationId:'installation-test',tenantId:'tenant-test',locationId:'location-test',mode:'POS',name:'Counter'};
  let record={token:'account-fixture',accountId:'owner-fixture',deviceToken:'device-fixture',expiresAt:new Date(Date.now()+3600000).toISOString(),device};window.__launchAction=null;window.__writes=[];
  window.Capacitor={isNativePlatform:()=>true,Plugins:{DeviceIdentity:{read:async()=>({installationId:device.installationId,credential:JSON.stringify(record)}),save:async({credential})=>{record=JSON.parse(credential)},clear:async()=>{record=null},consumeLaunchAction:async()=>{const a=window.__launchAction;window.__launchAction=null;return a}},CapacitorHttp:{request:async({url,method})=>{
   const p=new URL(url,location.origin).pathname;if(method!=='GET')window.__writes.push(p);
   if(p.endsWith('/auth/me'))return {status:200,data:{id:'owner-fixture',memberships:[{tenantId:device.tenantId,role:'Owner'}]}};
   if(p.endsWith('/me'))return {status:200,data:{id:'owner-fixture',tenantId:device.tenantId,languagePolicy:{defaultLocale:'th',enabledLocales:['en','th']}}};
   return {status:200,data:[]};
  }}}};
 });
 await page.route('**/pos/index.html',route=>route.fulfill({status:200,contentType:'text/html',body:`<!doctype html><body><p id="commands">0</p><script>let commands=0;addEventListener('message',e=>{if(e.source===parent&&e.origin===location.origin&&e.data?.type==='customli:printer-setup')document.querySelector('#commands').textContent=++commands});parent.postMessage({type:'customli:printer-ready'},location.origin);</script></body>`}));
 await page.goto((process.env.LOCALE_QA_BASE||'http://127.0.0.1:4173')+'/universal.html');
 const pos=page.locator('iframe[data-customli-mode="POS"]');await pos.waitFor();
 await page.waitForFunction(()=>document.querySelector('iframe[data-customli-mode="POS"]')?.title==='จุดขาย');
 const frame=page.frameLocator('iframe[data-customli-mode="POS"]');await frame.locator('#commands').waitFor();
 if(entry==='menu'){
  await page.getByRole('button',{name:'การตั้งค่าอุปกรณ์'}).click();
  await page.getByRole('button',{name:'ตั้งค่าเครื่องพิมพ์'}).click();
 }else await page.evaluate(()=>{window.__launchAction={action:'printers'};window.dispatchEvent(new Event('customli:launch'))});
 await frame.locator('#commands').filter({hasNotText:/^0$/}).waitFor();
 assert(Number(await frame.locator('#commands').textContent())>=1);
 assert.equal(await pos.getAttribute('title'),'จุดขาย');
 assert.deepEqual(await page.evaluate(()=>window.__writes),[]);assert.deepEqual(errors,[]);
 console.log('PASS Thai POS printer setup entry point',entry);await page.close();
}}finally{await browser.close()}
