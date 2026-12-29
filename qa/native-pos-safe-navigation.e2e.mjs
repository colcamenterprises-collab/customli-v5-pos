import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync,mkdirSync} from 'node:fs';
import {chromium} from '@playwright/test';
import {translate,preferenceKey} from '../locale-catalog.mjs';

const root=path.resolve(process.env.NATIVE_NAV_DIST||'android-dist');
const server=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://localhost');
 const p=path.resolve(root,'.'+(url.pathname==='/'?'/index.html':url.pathname));
 if(!p.startsWith(root+path.sep)||!existsSync(p)||!statSync(p).isFile()){res.writeHead(404).end();return;}
 res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(p)]||'application/octet-stream');
 res.end(readFileSync(p));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const screenshots=process.env.NATIVE_NAV_SCREENSHOTS;
if(screenshots)mkdirSync(screenshots,{recursive:true});
const device={id:'device-pos',tenantId:'tenant-fixture',locationId:'location-fixture',mode:'POS',station:'Expo',name:'Fixture POS'};
const owner={id:'owner-fixture',displayName:'Fixture Owner',memberships:[{tenantId:device.tenantId,role:'Owner'}]};
const errors=[];
const phoneScenarios=[
 {width:360,height:640,top:24,bottom:48,left:0,right:0,reported:false,name:'compact portrait three-button, no reported insets'},
 {width:390,height:844,top:24,bottom:48,left:0,right:0,reported:false,name:'portrait three-button, no reported insets'},
 {width:390,height:844,top:28,bottom:24,left:0,right:0,reported:true,name:'portrait gesture, reported insets'},
 {width:844,height:390,top:24,bottom:0,left:48,right:0,reported:false,name:'landscape left-side navigation'},
 {width:844,height:390,top:24,bottom:0,left:0,right:48,reported:true,name:'landscape right-side navigation'}
];
async function fixture(scenario,locale){
 const page=await browser.newPage({viewport:{width:scenario.width,height:scenario.height}});
 page.setDefaultTimeout(15000);page.on('pageerror',err=>errors.push(err.message));
 await page.addInitScript(({device,owner,locale,key,anonymous})=>{
  if(window!==window.top)return;
  localStorage.setItem(key,locale);localStorage.setItem(anonymous,locale);
  let record={token:'fixture-account-session',accountId:owner.id,deviceToken:'fixture-device-session',expiresAt:'2099-01-01T00:00:00Z',device};
  window.__deviceFixture={writes:0,clears:0,handoffs:0};
  window.Capacitor={isNativePlatform:()=>true,Plugins:{
   DeviceIdentity:{read:async()=>({installationId:'11111111-1111-4111-8111-111111111111',credential:JSON.stringify(record)}),save:async({credential})=>{record=JSON.parse(credential);window.__deviceFixture.writes++},clear:async()=>{window.__deviceFixture.clears++}},
   ExternalNavigation:{openDashboard:async()=>{window.__deviceFixture.handoffs++},openSupport:async()=>{}},
   CapacitorHttp:{request:async({url})=>{
    const p=new URL(url).pathname;
    if(p.endsWith('/api/auth/me'))return{status:200,data:owner};
    if(p.endsWith('/me'))return{status:200,data:{...owner,tenantId:device.tenantId,languagePolicy:{enabledLocales:['en','th'],defaultLocale:locale}}};
    if(p.endsWith('/devices/heartbeat')||p.endsWith('/devices/self'))return{status:200,data:device};
    if(p.endsWith('/locations'))return{status:200,data:[{id:device.locationId,tenantId:device.tenantId,name:'Fixture restaurant',role:'Owner'}]};
    return{status:200,data:{}};
   }}
  }};
 },{device,owner,locale,key:preferenceKey(device.tenantId,owner.id,'test'),anonymous:preferenceKey(null,null,'test')});
 let orderWrites=0;
 await page.route('**/*',route=>{
  const req=route.request(),u=new URL(req.url()),p=u.pathname;
  if(u.origin===base)return route.continue();
  if(u.origin!=='https://customli.io'||!p.includes('/api/'))return route.abort();
  const json=data=>route.fulfill({json:data});
  if(p.endsWith('/me'))return json({id:owner.id,tenantId:device.tenantId,username:'Fixture Owner',role:'Owner',device,languagePolicy:{enabledLocales:['en','th'],defaultLocale:locale}});
  if(p.endsWith('/products'))return json([{id:'item-one',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
  if(p.endsWith('/categories'))return json([{id:'cat-one',name:'Burgers'}]);
  if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'}]);
  if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
  if(p.endsWith('/shift'))return json({shift:{id:'fixture-shift',started_at:'2026-12-29T00:00:00Z'}});
  if(p.endsWith('/food-model/recipes'))return json({recipes:[]});
  if(p.endsWith('/display/revision'))return json({revision:0});
  if(p.endsWith('/display'))return json({revision:1});
  if(p.endsWith('/print/policy'))return json({manual:{},automatic:{}});
  if(p.endsWith('/orders')&&req.method()==='POST'){orderWrites++;return route.fulfill({status:409,json:{message:'Fixture must not submit a sale'}});}
  return json([]);
 });
 await page.goto(base);
 const pos=page.frameLocator('iframe[data-customli-mode="POS"]');
 await pos.getByText('Fixture Burger',{exact:true}).waitFor();
 // Wait for the actual POS account and app language, not a launcher-only screenshot.
 await pos.getByRole('button',{name:translate(locale,'Add to cart'),exact:false}).first().waitFor();
 await page.evaluate(({top,bottom,left,right,reported})=>{
  const edges={top,bottom,left,right};
  for(const [edge,px] of Object.entries(edges)){
   document.documentElement.style.setProperty('--customli-safe-'+edge,(reported?px:0)+'px');
   if(!px)continue;
   const bar=document.createElement('div');bar.className='synthetic-android-system-bar';bar.dataset.edge=edge;bar.setAttribute('aria-hidden','true');
   Object.assign(bar.style,{position:'fixed',zIndex:'2147483647',background:'#191919',pointerEvents:'auto',[edge]:'0'});
   if(edge==='top'||edge==='bottom')Object.assign(bar.style,{left:'0',right:'0',height:px+'px'});
   else Object.assign(bar.style,{top:'0',bottom:'0',width:px+'px'});
   document.body.append(bar);
  }
 },{top:scenario.top||0,bottom:scenario.bottom||0,left:scenario.left||0,right:scenario.right||0,reported:scenario.reported||false});
 return {page,pos,orderWrites:()=>orderWrites};
}
function center(b){return {x:b.x+b.width/2,y:b.y+b.height/2};}
async function touchable(page,locator,scenario,withinFrame=false){
 const box=await locator.boundingBox();assert.ok(box,'control absent');
 assert.ok(box.width>=44&&box.height>=44,'touch target smaller than 44px');
 const p=center(box);
 assert.ok(p.x>(scenario.left||0)&&p.x<scenario.width-(scenario.right||0)&&p.y>(scenario.top||0)&&p.y<scenario.height-(scenario.bottom||0),'control overlaps synthetic Android system bar');
 const actual=await page.evaluate(({x,y})=>{const e=document.elementFromPoint(x,y);return e?{tag:e.tagName,nav:e.closest('nav')?.id,bar:e.closest('.synthetic-android-system-bar')!==null}:null;},p);
 assert.ok(actual&&!actual.bar,'system bar consumed hit test');
 if(withinFrame){
  assert.equal(actual.tag,'IFRAME','outer device control/menu obscures checkout');
  const inner=await locator.evaluate(el=>{const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!hit&&el.contains(hit)});
  assert.ok(inner,'inner POS navigation or other element obscures checkout hit target');
 }
 return box;
}
try{
 for(const scenario of phoneScenarios)for(const locale of ['en','th']){
  const t=key=>translate(locale,key);
  const {page,pos,orderWrites}=await fixture(scenario,locale);
  const gear=page.getByRole('button',{name:t('Device settings'),exact:true});
  const box=await touchable(page,gear,scenario);
  assert.ok(box.y<100,'mobile settings control is not in top safe area');
  const frame=await page.locator('iframe[data-customli-mode="POS"]').boundingBox();assert.ok(frame&&frame.y>=box.y+box.height,'top control overlays POS content');
  assert.ok(frame.x>=(scenario.left||0)&&frame.x+frame.width<=scenario.width-(scenario.right||0)+1&&frame.y+frame.height<=scenario.height-(scenario.bottom||0)+1,'POS iframe extends under system bars');
  if(scenario.width<=600){
   const rail=await pos.locator('.rail').evaluate(el=>({top:getComputedStyle(el).top,bottom:getComputedStyle(el).bottom,order:getComputedStyle(el).order}));
   assert.deepEqual(rail,{top:'0px',bottom:'auto',order:'-1'},'native mobile POS rail stays above the cart');
  }
  const add=pos.getByRole('button',{name:t('Add to cart'),exact:false}).first();
  await add.click();
  const cash=pos.getByPlaceholder(t('Cash received (THB)'));
  await cash.fill('100');
  const payment=pos.getByRole('button',{name:t('Complete Cash Sale'),exact:true});
  await payment.scrollIntoViewIfNeeded();
  assert.ok(await payment.isEnabled(),'fixture cart payment not ready');
  // Opening device choices must not remove/replace the active cart or commit a payment.
  await touchable(page,payment,scenario,true);
  await gear.click();
  const nav=page.getByRole('navigation',{name:t('Device settings'),exact:true});
  await nav.waitFor();assert.equal(await gear.getAttribute('aria-expanded'),'true');
  const menuBox=await nav.boundingBox(),expandedFrame=await page.locator('iframe[data-customli-mode="POS"]').boundingBox();
  assert.ok(menuBox&&expandedFrame&&menuBox.y+menuBox.height<=expandedFrame.y+1,'expanded device menu overlays the POS iframe');
  const switchApp=nav.getByRole('button',{name:t('Home / Switch app'),exact:true});
  await switchApp.scrollIntoViewIfNeeded();await touchable(page,switchApp,scenario);
  assert.ok(await nav.getByRole('button',{name:t('Sign out'),exact:true}).isVisible());
  assert.ok(await nav.getByRole('button',{name:t('Dashboard ↗'),exact:true}).isVisible());
  await payment.scrollIntoViewIfNeeded();
  await touchable(page,payment,scenario,true);
  if(screenshots&&locale==='en')await page.screenshot({path:path.join(screenshots,'menu-'+scenario.width+'x'+scenario.height+'-'+scenario.name.split(',')[0].replaceAll(' ','-')+'.png')});
  await gear.click();assert.equal(await gear.getAttribute('aria-expanded'),'false');
  assert.equal(await cash.inputValue(),'100');assert.ok(await payment.isEnabled());assert.equal(orderWrites(),0);
  const saved=await page.evaluate(()=>window.__deviceFixture);assert.equal(saved.clears,0);assert.equal(saved.handoffs,0);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'outer viewport horizontal overflow');
  await page.close();console.log('PASS '+scenario.width+'x'+scenario.height+' '+locale+' '+scenario.name+': top safe control, touchable real POS checkout, active cart unchanged, zero payments/navigation');
 }
 // Larger layouts retain the established device control placement and dimensions.
 for(const [width,height] of [[834,1112],[1280,800]]){
  const {page}=await fixture({width,height},'en');
  const gear=page.getByRole('button',{name:'Device settings',exact:true});
  const box=await gear.boundingBox();assert.equal(box.width,38);assert.equal(box.height,38);assert.ok(Math.abs(box.x+box.width-width+12)<=1);assert.ok(Math.abs(box.y+box.height-height+12)<=1);
  await page.close();console.log('PASS '+width+'x'+height+': tablet/desktop device control unchanged');
 }
 assert.deepEqual(errors,[]);
}finally{await browser.close();await new Promise(r=>server.close(r));}
