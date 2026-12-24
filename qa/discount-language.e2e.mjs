import assert from 'node:assert/strict';import {chromium} from '@playwright/test';
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
try{for(const width of [834,390]){
 const page=await browser.newPage({viewport:{width,height:850}}),writes=[],errors=[];page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(10000);
 await page.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
 let discounts=[];
 await page.route('**/api/**',route=>{
  const req=route.request(),p=new URL(req.url()).pathname;const json=x=>route.fulfill({json:x});
  if(p.endsWith('/me'))return json({id:'fixture-owner',role:'Owner',username:'Fixture owner',tenantId:'fixture-a',languagePolicy:{enabledLocales:['en','th'],defaultLocale:'en'}});
  if(p.endsWith('/shift'))return json({shift:{id:'shift1',opening_cash:0,opened_at:'2026-12-23T11:00:00Z'}});
  if(p.endsWith('/discount-catalog')&&req.method()==='POST'){const body=req.postDataJSON();writes.push(body);discounts=[{id:'d1',name:body.name,value:body.value,kind:body.kind,active:body.active,access_mode:body.accessMode}];return json(discounts[0]);}
  if(p.endsWith('/discount-catalog'))return json(discounts);
  if(p.endsWith('/products'))return json([{id:'p1',available:true,active:true,name:'Burger Special',category:'Burgers',price:15000}]);
  if(p.endsWith('/categories'))return json([{id:'c1',name:'Burgers'}]);
  if(p.endsWith('/sales-channels'))return json([{id:'in-store',name:'In-store',kind:'direct',active:true}]);
  if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
  if(req.method()!=='GET')throw Error('Unexpected mutation '+p);
  return json([]);
 });
 await page.goto('http://127.0.0.1:4173/');
 await page.getByText('Burger Special',{exact:true}).waitFor();
 await page.getByLabel('Language',{exact:true}).selectOption('th');
 await page.getByRole('button',{name:'จัดการส่วนลด',exact:true}).click();
 await page.getByRole('heading',{name:'ส่วนลดที่อนุมัติแล้ว',exact:true}).waitFor();
 await page.getByRole('region',{name:'ส่วนลดที่อนุมัติแล้ว'}).getByRole('button',{name:'เพิ่มส่วนลด',exact:true}).click();
 const modal=page.locator('.correction-modal');
 await modal.locator('input[name=name]').fill('Name');
 await modal.getByRole('combobox').first().click();
 await page.getByRole('option',{name:'จำนวนเงินคงที่ (บาท)',exact:true}).click();
 await modal.locator('input[name=value]').fill('12.34');
 await modal.locator('select[name=accessMode]').selectOption('manager_only');
 // Switch app presentation mid-draft; never recalculate or reset canonical fields.
 await page.locator('select[aria-label="ภาษา"]').evaluate(el=>{const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;setter.call(el,'en');el.dispatchEvent(new Event('change',{bubbles:true}));});
 await modal.getByRole('heading',{name:'Add Discount'}).waitFor();
 assert.equal(await modal.locator('input[name=name]').inputValue(),'Name');assert.equal(await modal.locator('select[name=kind]').inputValue(),'fixed');assert.equal(await modal.locator('input[name=value]').inputValue(),'12.34');assert.equal(await modal.locator('select[name=accessMode]').inputValue(),'manager_only');assert.equal(writes.length,0);
 await modal.getByRole('button',{name:'Save',exact:true}).click();
 await page.getByRole('button',{name:'Edit Name'}).waitFor();
 assert.deepEqual(writes,[{name:'Name',kind:'fixed',value:1234,active:true,accessMode:'manager_only'}]);assert.deepEqual(errors,[]);
 console.log('PASS actual POS Owner discount draft, stable type/access and exact satang',width);
 await page.close();
}}finally{await browser.close()}
