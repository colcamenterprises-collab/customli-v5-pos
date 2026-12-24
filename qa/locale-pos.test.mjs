import assert from 'node:assert/strict';import {chromium} from '@playwright/test';
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 const page=await browser.newPage({viewport:{width:1280,height:900}});const errors=[],mutations=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
 await page.route('**/api/**',route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(req.method()!=='GET')mutations.push(path);
  const json=(data)=>route.fulfill({json:data});
  if(path.endsWith('/me'))return json({id:'staff',tenantId:'fixture-a',role:'Cashier',username:'Test cashier'});
  if(path.endsWith('/shift'))return json({shift:{id:'shift-a',opening_cash:0,opened_at:'2026-12-23T11:00:00Z'}});
  if(path.endsWith('/products'))return json([{id:'p1',available:true,active:true,name:'Burger Special',category:'Burgers',price:15000}]);
  if(path.endsWith('/categories'))return json([{id:'c1',name:'Burgers'}]);
  if(path.endsWith('/sales-channels'))return json([{id:'in-store',name:'In-store',kind:'direct',active:true}]);
  if(path.endsWith('/sales-channels/prices'))return json({prices:[]});
  if(path.endsWith('/food-model/recipes'))return json({recipes:[]});
  if(path.endsWith('/modifier-groups'))return json([]);
  if(path.endsWith('/discount-catalog'))return json([]);
  return json([]);
 });
 await page.goto((process.env.LOCALE_QA_BASE||'http://127.0.0.1:4173')+'/');
 await page.getByText('Burger Special',{exact:true}).first().waitFor();
 await page.getByPlaceholder('Cash received (THB)').fill('200');
 await page.getByLabel('Language').selectOption('th');
 await page.getByRole('heading',{name:'รายละเอียดออเดอร์'}).waitFor();
 const payment=page.getByLabel('วิธีชำระเงิน');
 assert.equal(await payment.locator('xpath=..').locator('select').inputValue(),'Cash');
 assert.equal(await page.getByPlaceholder('เงินสดที่รับ (THB)').inputValue(),'200');
 assert.equal(await payment.locator('xpath=..').locator('select option').first().textContent(),'เงินสด');
 await payment.click();await page.getByRole('option',{name:'QR',exact:true}).click();
 await page.getByRole('button',{name:'ยืนยันรับเงินผ่าน QR'}).waitFor();
 assert.equal(await payment.locator('xpath=..').locator('select').inputValue(),'QR');
 await page.getByLabel('ภาษา').selectOption('en');
 assert.equal(await page.getByLabel('Payment method').locator('xpath=..').locator('select').inputValue(),'QR');
 assert.equal(await page.getByText('Burger Special',{exact:true}).first().count(),1);
 assert.deepEqual(mutations,[]);assert.deepEqual(errors,[]);
 console.log('PASS: actual POS language switch preserves tender IDs, drafts, custom product names; no write API calls.');
}finally{await browser.close()}
