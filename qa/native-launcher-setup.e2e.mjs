import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {existsSync,readFileSync,mkdirSync} from 'node:fs';
import {chromium} from '@playwright/test';
import {translate} from '../locale-catalog.mjs';
const root=path.resolve(process.env.NATIVE_LAUNCHER_DIST||'android-dist');
const index=existsSync(path.join(root,'index.html'))?'index.html':'universal.html';
const server=http.createServer((req,res)=>{
 try{
  const pathname=new URL(req.url,'http://localhost').pathname;
  const file=path.resolve(root,'.'+(pathname==='/'?'/'+index:pathname));
  if(!file.startsWith(root+path.sep))throw Error();
  res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.svg')?'image/svg+xml':'text/html');
  res.end(readFileSync(file));
 }catch{res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const widths=[[390,844],[834,1112],[1112,834]];
const screenshots=process.env.NATIVE_LAUNCHER_SCREENSHOTS;
if(screenshots)mkdirSync(screenshots,{recursive:true});
const baseline=process.env.NATIVE_LAUNCHER_BASELINE==='1';
const environment=process.env.NATIVE_LAUNCHER_EXPECTED_ENV||process.env.CUSTOMLI_ANDROID_ENV||'production';
const errors=[];
async function scenario({width,height,locale,paired=false,staffFirst=false,serverDenial=false}){
 const page=await browser.newPage({viewport:{width,height}});
 page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(12000);
 await page.addInitScript(({paired,staffFirst,serverDenial})=>{
  if(window!==window.top)return;
  const owner={id:'owner-a',displayName:'Fixture Owner',memberships:[{tenantId:'tenant-a',role:'Owner'}],staffAccess:[{tenantId:'tenant-a',locations:['loc-a'],permissions:['administration.devices','applications.pos','applications.dashboard','applications.kds','applications.cds']}]};
  const staff={id:'staff-a',displayName:'Fixture Staff',memberships:[{tenantId:'tenant-a',role:'Staff'}],staffAccess:[{tenantId:'tenant-a',locations:['loc-a'],permissions:['applications.pos']}]};
  const device={id:'device-a',tenantId:'tenant-a',locationId:'loc-a',mode:'POS',station:'Expo'};
  let saved=paired?{token:'owner-session',accountId:owner.id,deviceToken:'device-fixture',expiresAt:'2099-01-01T00:00:00Z',device}:null;
  window.__launcherFixture={logout:[],register:[],saves:0,clears:0,password:[],offlineLogout:false,offlineMe:false};
  window.__launcherRecord=()=>saved;
  const f=window.__launcherFixture;
  window.Capacitor={isNativePlatform:()=>true,Plugins:{
   DeviceIdentity:{read:async()=>({installationId:'11111111-1111-4111-8111-111111111111',credential:saved?JSON.stringify(saved):''}),save:async({credential})=>{saved=JSON.parse(credential);f.saves++;},clear:async()=>{saved=null;f.clears++;}},
   ExternalNavigation:{openDashboard:async()=>{},openSupport:async()=>{}},
   CapacitorHttp:{request:async({url,headers,data})=>{
    const p=new URL(url).pathname,token=headers.Authorization?.slice(7),actor=token==='staff-session'?staff:owner;
    if(p.endsWith('/login')){
     const isStaff=data.username==='fixture-staff';return{status:200,data:{token:isStaff?'staff-session':'owner-session',user:isStaff?staff:owner,expiresAt:'2099-01-01T00:00:00Z',mustChangeCredential:isStaff&&staffFirst&&!f.password.length}};
    }
    if(p.endsWith('/me')){if(f.offlineMe)throw Error('Offline');return{status:200,data:actor};}
    if(p.endsWith('/locations'))return{status:200,data:[{id:'loc-a',name:'Fixture restaurant',tenantId:'tenant-a',role:actor.memberships[0].role,modes:actor===staff?['POS']:['POS','KDS','CDS']}]};
    if(p.endsWith('/profile/password')){f.password.push(data);return{status:200,data:{ok:true}};}
    if(p.endsWith('/logout')){f.logout.push(token);if(f.offlineLogout)throw Error('Offline');return{status:200,data:{ok:true}};}
    if(p.endsWith('/devices/register')){f.register.push({token,mode:data.mode});if(actor===staff||serverDenial)return{status:403,data:{message:'Manager access required'}};return{status:201,data:{token:'device-fixture',device:{...device,mode:data.mode}}};}
    if(p.endsWith('/devices/self')||p.endsWith('/devices/heartbeat'))return{status:200,data:device};
    return{status:200,data:{}};
   }}
  }};
 },{paired,staffFirst,serverDenial});
 await page.route('**/*',route=>{const url=new URL(route.request().url());return url.origin===base?route.continue():route.abort()});
 await page.goto(base);return page;
}
async function login(page,locale,staff=true){
 const t=s=>translate(locale,s);
 await page.getByRole('heading',{name:/Sign in|เข้าสู่ระบบ/}).waitFor();
 await page.locator('select').first().selectOption(locale);
 await page.locator('input[autocomplete=username]').fill(staff?'fixture-staff':'fixture-owner');
 await page.locator('input[autocomplete=current-password]').fill('Initial123');
 await page.getByRole('button',{name:t('Sign in'),exact:true}).click();
}
async function setup(page,locale){
 await page.getByRole('heading',{name:/Welcome to Customli|ยินดีต้อนรับสู่ Customli/}).waitFor();
 await page.locator('select').first().selectOption(locale);
}
async function toggle(page,button,input,type){
 const handle=await button.elementHandle();assert.equal(await handle.getAttribute('type'),'button');await handle.click();assert.equal(await input.getAttribute('type'),type);assert.equal(await handle.getAttribute('aria-pressed'),String(type==='text'));
}
async function layout(page,action){
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'horizontal overflow');
 const box=await action.boundingBox();assert.ok(box&&box.height>=44&&box.y>=0&&box.y+box.height<=page.viewportSize().height,'switch/return control not visible in the first viewport');
}
try{
 for(const [width,height] of widths)for(const locale of (baseline?['en']:['en','th'])){
  const t=text=>translate(locale,text);
  const page=await scenario({width,height,locale,staffFirst:!baseline});
  await login(page,locale);
  if(baseline){await setup(page,locale);if(screenshots)await page.screenshot({path:path.join(screenshots,'before-'+width+'x'+height+'.png'),fullPage:true});await page.close();continue;}
  await page.getByRole('heading',{name:t('Set your password')}).waitFor();
  const next=page.locator('input[autocomplete=new-password]').nth(0),confirm=page.locator('input[autocomplete=new-password]').nth(1);
  assert.equal(await next.getAttribute('type'),'password');assert.equal(await confirm.getAttribute('type'),'password');
  await next.fill('Changed123');await confirm.fill('Different123');
  await toggle(page,page.getByRole('button',{name:t('Show new password')}),next,'text');
  assert.equal(await confirm.getAttribute('type'),'password');
  await toggle(page,page.getByRole('button',{name:t('Show confirm new password')}),confirm,'text');
  await page.getByRole('button',{name:t('Save password')}).click();
  await page.getByRole('alert').filter({hasText:t('The new passwords do not match.')}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.__launcherFixture.password),[]);
  await confirm.fill('Changed123');await toggle(page,page.getByRole('button',{name:t('Hide confirm new password')}),confirm,'password');
  await page.getByRole('button',{name:t('Save password')}).click();
  await setup(page,locale);
  const switcher=page.getByRole('button',{name:t('Switch account')});
  await page.getByText(t('This device needs to be set up by an owner or manager.'),{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:/Open application|เปิดแอปพลิเคชัน/}).count(),0);
  await page.getByRole('status',{name:t(environment==='test'?'Test environment':'Production')}).waitFor();
  await layout(page,switcher);
  assert.deepEqual(await page.evaluate(()=>window.__launcherFixture.register),[]);
  if(screenshots&&locale==='en')await page.screenshot({path:path.join(screenshots,'after-'+width+'x'+height+'.png'),fullPage:true});
  const offline=locale==='th';await page.evaluate(offline=>{window.__launcherFixture.offlineLogout=offline;},offline);
  await switcher.click();await page.getByRole('heading',{name:/Sign in|เข้าสู่ระบบ/}).waitFor();
  await page.locator('select').first().selectOption(locale);
  await page.getByRole('status').filter({hasText:t(offline?'Signed out on this device. Server sign-out could not be confirmed.':'Signed out.')}).waitFor();
  const f=await page.evaluate(()=>window.__launcherFixture);
  assert.deepEqual(f.logout,['staff-session']);assert.equal(f.saves,0);assert.equal(f.clears,0);assert.equal(await page.evaluate(()=>window.__launcherRecord()),null);
  await login(page,locale,false);await setup(page,locale);
  assert.equal(await page.getByRole('button',{name:/Point of sale|จุดขาย/}).last().getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:t('Kitchen display')+' '+t('Live kitchen order management')}).click();
  assert.equal(await page.getByRole('button',{name:t('Kitchen display')+' '+t('Live kitchen order management')}).getAttribute('aria-pressed'),'true');
  assert.equal(await page.getByRole('combobox',{name:t('Use this device for')}).count(),0,'duplicate app selector absent');
  await layout(page,page.getByRole('button',{name:t('Switch account')}));
  if(screenshots&&locale==='en')await page.screenshot({path:path.join(screenshots,'owner-'+width+'x'+height+'.png'),fullPage:true});
  await page.close();console.log('PASS '+width+'x'+height+' '+locale+' '+environment+': native first password, setup denial, online/offline switch account, fresh owner setup');
 }
 if(!baseline){
  let page=await scenario({width:834,height:1112,locale:'en',serverDenial:true});
  await login(page,'en',false);await setup(page,'en');
  await page.getByRole('button',{name:/Open application/}).click();
  await page.getByText('This device needs to be set up by an owner or manager.',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.__launcherFixture.register),[{token:'owner-session',mode:'POS'}]);assert.equal(await page.evaluate(()=>window.__launcherRecord()),null);
  await page.getByRole('button',{name:'Switch account'}).click();await page.getByRole('heading',{name:'Sign in',exact:true}).waitFor();await page.close();
  page=await scenario({width:834,height:1112,locale:'en',paired:true});
  await page.locator('iframe[data-customli-mode=POS]').waitFor();
  await page.getByRole('button',{name:'Device settings'}).click();
  await page.getByRole('button',{name:'Home / Switch app'}).click();
  await setup(page,'en');
  assert.equal(await page.getByRole('button',{name:'Switch account'}).count(),0);
  const old=await page.evaluate(()=>window.__launcherRecord());
  await page.evaluate(()=>{window.__launcherFixture.offlineMe=true});
  await page.getByRole('button',{name:'Return to application'}).click();
  await page.getByRole('alert').filter({hasText:'Offline'}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.__launcherRecord()),old);
  assert.equal(await page.evaluate(()=>window.__launcherFixture.clears),0);
  await page.evaluate(()=>{window.__launcherFixture.offlineMe=false});
  await page.getByRole('button',{name:'Return to application'}).click();
  await page.locator('iframe[data-customli-mode=POS]').waitFor();
  assert.equal(await page.evaluate(()=>window.__launcherFixture.logout.length),0);
  assert.equal(await page.evaluate(()=>window.__launcherFixture.clears),0);
  await page.close();
  assert.deepEqual(errors,[]);
  console.log('PASS server-authoritative registration denial and paired return without clearing credentials/queues.');
 }
}finally{await browser.close();await new Promise(r=>server.close(r));}
