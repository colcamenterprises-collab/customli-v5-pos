import assert from 'node:assert/strict';import http from 'node:http';import path from 'node:path';import {readFileSync,existsSync} from 'node:fs';import {chromium} from '@playwright/test';
const root=path.resolve(process.env.NATIVE_DIST||'android-dist');
const server=http.createServer((req,res)=>{const p=new URL(req.url,'http://127.0.0.1').pathname;const file=path.resolve(root,'.'+(p==='/'?'/index.html':p));if(!file.startsWith(root+path.sep)||!existsSync(file)){res.writeHead(404);res.end();return;}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file))});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 const page=await browser.newPage({viewport:{width:834,height:800}}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.addInitScript(()=>{
 const expiresAt=new Date(Date.now()+3600000).toISOString();const device={id:'device-test',installationId:'installation-test',tenantId:'tenant-test',locationId:'location-test',mode:'CDS',posDeviceId:'pos-test',name:'Display'};
 let record={token:'account-fixture',accountId:'fixture-owner',deviceToken:'device-fixture',expiresAt,device};window.policyCalls=[];window.writeCalls=[];
 window.Capacitor={isNativePlatform:()=>true,Plugins:{DeviceIdentity:{read:async()=>({installationId:device.installationId,credential:JSON.stringify(record)}),save:async({credential})=>{record=JSON.parse(credential)},clear:async()=>{record=null}},CapacitorHttp:{request:async({url,method,data})=>{
 const u=new URL(url),p=u.pathname;if(method!=='GET')window.writeCalls.push(p);
 if(p==='/v5-auth-test/api/auth/me')return {status:200,data:{id:'fixture-owner',memberships:[{tenantId:device.tenantId,role:'Owner'}]}};
 if(p==='/v5-test/api/language-policy'){window.policyCalls.push(p);return {status:200,data:{id:'fixture-owner',tenantId:device.tenantId,locationId:device.locationId,languagePolicy:{defaultLocale:'th',enabledLocales:['en','th']}}}}
 if(p==='/v5-test/api/display')return {status:200,data:{branding:{name:'Test Cafe'},state:'recorded',items:[{name:'Special Burger',localizedNames:{th:'เบอร์เกอร์พิเศษ'},quantity:2,unitPrice:8000}],subtotal:16000,discount:1000,deliveryFeeMinor:500,total:15500}};
 return {status:200,data:[]}
 }}}};
 });
 await page.goto(base);await page.getByText('ขอบคุณ บันทึกออเดอร์ของคุณแล้ว',{exact:true}).waitFor();
 assert.equal(await page.getByLabel('ภาษา',{exact:true}).inputValue(),'th');await page.getByText('2 × เบอร์เกอร์พิเศษ',{exact:true}).waitFor();const totalText=new Intl.NumberFormat('en-GB',{style:'currency',currency:'THB'}).format(155);const total=await page.getByText(totalText,{exact:true}).count();assert.equal(total,1);await page.getByText('ค่าจัดส่ง',{exact:true}).waitFor();const feeText=new Intl.NumberFormat('en-GB',{style:'currency',currency:'THB'}).format(5);assert.equal(await page.getByText(feeText,{exact:true}).count(),1);
 await page.getByLabel('ภาษา',{exact:true}).selectOption('en');await page.getByText('Thank you. Your order has been recorded.',{exact:true}).waitFor();
 await page.getByText('2 × Special Burger',{exact:true}).waitFor();await page.getByText('Delivery fee',{exact:true}).waitFor();assert.equal(await page.getByText(feeText,{exact:true}).count(),1);assert.equal(await page.getByText(totalText,{exact:true}).count(),total);
 await page.reload();await page.getByText('Thank you. Your order has been recorded.',{exact:true}).waitFor();assert.equal(await page.getByLabel('Language',{exact:true}).inputValue(),'en');
 assert.deepEqual(await page.evaluate(()=>window.writeCalls),[]);assert.deepEqual(errors,[]);assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
 console.log('PASS universal native CDS simulated bridge: tenant default, device preference persistence, localized current item names and unchanged prices, no write API calls');
}finally{await browser.close();await new Promise(r=>server.close(r))}
