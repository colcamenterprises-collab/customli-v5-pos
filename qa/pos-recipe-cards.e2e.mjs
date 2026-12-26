import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {chromium} from '@playwright/test';
const dist=path.resolve(process.env.RECIPE_QA_DIST||'test-dist');
const server=http.createServer((req,res)=>{const p=new URL(req.url,'http://localhost').pathname.replace(/^\/v5-test(?=\/)/,'');const file=path.resolve(dist,'.'+(p==='/'?'/index.html':p));if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);res.end();return}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file))});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port+'/v5-test/';
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
const card={id:'r1',name:'Fixture Burger Recipe',category:'Fixture Kitchen',approved:false,published:false,complete:false,yieldQuantity:4,yieldUnit:'batch',ingredients:Array.from({length:70},(_,i)=>({name:'Fixture ingredient '+i,quantity:i+0.25,unit:'g'})),preparationInstructions:'PRIVATE_DRAFT_MUST_NOT_RENDER',costMinor:12345,cardVersion:'a'.repeat(64)};
async function verify(width,denied=false,unassigned=false){const c=await browser.newContext({viewport:{width,height:900}});let orders=0,paths=[],errors=[];try{
await c.addInitScript(()=>{sessionStorage.setItem('customli-platform-session','fixture');window.print=()=>{window._printCalled=true}});
await c.route('**/api/**',r=>{const p=new URL(r.request().url()).pathname;const json=(data,status=200)=>r.fulfill({status,json:data});
if(p.endsWith('/me'))return json({id:'cashier-1',tenantId:'fixture-tenant',username:'Fixture',role:'Cashier',permissions:['applications.pos'],printLocationVerified:!unassigned,languagePolicy:{enabledLocales:['en','th']}});
if(p.endsWith('/products'))return json([{id:'item-one',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
if(p.endsWith('/categories'))return json([{id:'cat-one',name:'Burgers'}]);
if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'}]);
if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
if(p.endsWith('/shift'))return json({shift:{id:'fixture-shift'}});
if(p.endsWith('/membership/availability'))return json({enabled:false});
if(p.endsWith('/orders')&&r.request().method()==='POST'){orders++;return json({message:'Synthetic sale stop'},409)}
if(p.includes('/recipe-cards')){paths.push([p,r.request().method()]);assert.equal(r.request().headers().authorization,'Bearer fixture');if(denied)return json({message:'Forbidden'},403);if(p.endsWith('/recipe-cards'))return json({cards:[card]});if(p.endsWith('/recipe-cards/r1'))return json({card});throw Error('Unexpected recipe endpoint '+p)}
return json([])});
const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(base);
await p.getByRole('button',{name:'Add to cart'}).click();
assert.equal(await p.getByRole('button',{name:'Dashboard',exact:true}).count(),0);
if(unassigned){assert.equal(await p.getByRole('button',{name:'Recipe Cards',exact:true}).count(),0);assert.equal(orders,0);console.log('PASS unassigned recipe entry hidden');return}
await p.getByRole('button',{name:'Recipe Cards',exact:true}).click();
const dialog=p.getByRole('dialog',{name:'Recipe Cards'});
if(denied){await dialog.getByRole('alert').waitFor();assert.equal(await dialog.getByText(card.name).count(),0);await dialog.getByRole('button',{name:'Close'}).click();assert.equal(orders,0);return}
await dialog.getByRole('textbox',{name:'Find recipe card'}).fill('not a match');await dialog.getByText('No active recipes match.').waitFor();
await dialog.getByRole('textbox',{name:'Find recipe card'}).fill('Fixture Kitchen');
await dialog.getByRole('button',{name:/Fixture Burger Recipe/}).click();await dialog.getByRole('heading',{name:card.name}).waitFor();
await dialog.getByText('DRAFT / NOT APPROVED',{exact:true}).waitFor();await dialog.getByText('INCOMPLETE — REVIEW REQUIRED',{exact:true}).waitFor();
assert.equal(await dialog.getByText('0.25 · g',{exact:true}).count(),1);
assert.equal(await dialog.getByText(/PRIVATE_DRAFT|12345/).count(),0);
assert.equal(await dialog.getByRole('button',{name:'Print recipe card'}).isEnabled(),true);
await dialog.getByRole('button',{name:'Print recipe card'}).click();await p.waitForFunction(()=>window._printCalled===true);
await p.emulateMedia({media:'print'});assert.equal(await p.locator('#root').isHidden(),true);
if(process.env.RECIPE_PDF_CHECK==='1'&&width===834){const pdf=await p.pdf({preferCSSPageSize:true,printBackground:true});const pages=execFileSync('pdftotext',['-','-'],{input:pdf}).toString().split('\f').filter(x=>x.trim());assert(pages.length>1);for(const page of pages){assert(page.includes('Fixture Burger Recipe'));assert(page.includes('DRAFT / NOT APPROVED'));assert(page.includes('INCOMPLETE'));assert(!page.includes('PRIVATE_DRAFT'));}console.log('PASS repeated A4 warnings',pages.length,'pages')}
await p.evaluate(()=>window.dispatchEvent(new Event('afterprint')));await p.emulateMedia({media:'screen'});
await dialog.getByRole('button',{name:'Close'}).click();
assert.equal(await p.getByRole('dialog',{name:'Recipe Cards'}).count(),0);assert(await p.getByText('Fixture Burger',{exact:true}).count()>=1);
assert.equal(orders,0);assert.deepEqual(paths.map(x=>x[1]),['GET','GET']);await p.getByRole('combobox',{name:'Language'}).selectOption('th');await p.getByRole('button',{name:'บัตรสูตรอาหาร',exact:true}).click();const thai=p.getByRole('dialog',{name:'บัตรสูตรอาหาร'});await thai.getByRole('button',{name:/Fixture Burger Recipe/}).click();await thai.getByText('ฉบับร่าง / ยังไม่อนุมัติ',{exact:true}).waitFor();await thai.getByText('ข้อมูลไม่ครบ — ต้องตรวจสอบ',{exact:true}).waitFor();await thai.getByRole('button',{name:'ปิด',exact:true}).click();assert.deepEqual(errors,[]);console.log('PASS POS cashier card view/print/cart preserved',width)
}finally{await c.close()}}
try{await verify(834);await verify(390);await verify(390,true);await verify(390,false,true);console.log('PASS forbidden recipe API fails closed')}finally{await browser.close();await new Promise(r=>server.close(r))}
