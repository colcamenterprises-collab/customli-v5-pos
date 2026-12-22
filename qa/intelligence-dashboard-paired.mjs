/** Paired actual Dashboard browser to actual local POS HTTP server (synthetic identity/data only). */
import assert from 'node:assert/strict';
import http from 'node:http';
import {existsSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';

const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8',
 '.json':'application/json','.png':'image/png','.webp':'image/webp','.jpg':'image/jpeg','.svg':'image/svg+xml',
 '.woff2':'font/woff2','.woff':'font/woff','.ico':'image/x-icon'};
const normalize=s=>s.replace(/\s+/g,' ').trim();
export async function verifyPairedDashboard({dist,base,token,scope,shift,price}){
 const root=path.resolve(dist);assert(existsSync(path.join(root,'index.html')),'Dashboard production build missing');
 const {chromium}=await import(process.env.CI_INTELLIGENCE_PLAYWRIGHT_MODULE||'@playwright/test');
 const calls=[],errors=[];
 const staticServer=http.createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://localhost');
   if(url.pathname==='/v5-auth/api/auth/me'||url.pathname==='/v5-auth-test/api/auth/me'){
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
    return res.end(JSON.stringify({id:'qa-owner',email:'owner@example.test',displayName:'QA Owner',
      memberships:[{tenantId:scope.tenantId,role:'Owner'}],locations:[{id:scope.locationId,tenantId:scope.tenantId}]}));
   }
   if(url.pathname.startsWith('/v5/api/')||url.pathname.startsWith('/v5-test/api/')){
    const relative=url.pathname.replace(/^\/v5(?:-test)?\/api/,'');
    let payload;if(!['GET','HEAD'].includes(req.method)){const chunks=[];for await(const chunk of req)chunks.push(chunk);payload=Buffer.concat(chunks);}
    const forwarded=await fetch(base+relative+url.search,{method:req.method,
     headers:{...(req.headers.authorization?{Authorization:req.headers.authorization}:{}),
      ...(req.headers['content-type']?{'Content-Type':req.headers['content-type']}:{}),
      ...(req.headers['x-customli-location']?{'X-Customli-Location':req.headers['x-customli-location']}:{}),
      ...(req.headers['x-customli-installation']?{'X-Customli-Installation':req.headers['x-customli-installation']}:{}),
      ...(req.headers['x-customli-mode']?{'X-Customli-Mode':req.headers['x-customli-mode']}:{}),},
     ...(payload?{body:payload}:{})});
    const raw=Buffer.from(await forwarded.arrayBuffer());
    if(relative.startsWith('/intelligence/')){
     calls.push({method:req.method,relative,status:forwarded.status,request:payload?.length?JSON.parse(payload.toString('utf8')):null,
      response:JSON.parse(raw.toString('utf8'))});
    }
    res.writeHead(forwarded.status,{'Content-Type':forwarded.headers.get('content-type')||'application/json','Cache-Control':'no-store'});
    return res.end(raw);
   }
   if(!url.pathname.startsWith('/v5-dashboard/')){res.writeHead(404);return res.end('Not found');}
   const relative=decodeURIComponent(url.pathname.slice('/v5-dashboard/'.length))||'index.html';
   const target=path.resolve(root,relative);
   if(!target.startsWith(root+path.sep)||!existsSync(target)||!statSync(target).isFile()){
    res.writeHead(404);return res.end('Not found');
   }
   res.writeHead(200,{'Content-Type':types[path.extname(target)]||'application/octet-stream'});
   return res.end(readFileSync(target));
  }catch(error){errors.push(String(error?.message||error));if(!res.headersSent)res.writeHead(502);res.end('Local proxy failure');}
 });
 await new Promise(resolve=>staticServer.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+staticServer.address().port;
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
 try{
  const page=await browser.newPage({viewport:{width:834,height:1112}});
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  await page.addInitScript(t=>sessionStorage.setItem('customli-platform-session',t),token);
  // Deny all external traffic. Internal static assets and real loopback proxy continue.
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.goto(origin+'/v5-dashboard/');
  const region=page.getByRole('region',{name:'Customli Intelligence'});
  await region.getByText(/Partial data · Latest closed shift/).waitFor({timeout:15000});
  const actualRead=calls.find(c=>c.relative==='/intelligence/briefing'&&c.status===200);
  assert(actualRead,'No actual POS intelligence response');
  assert.equal(actualRead.response.period.shiftId,shift.id);
  assert.equal(actualRead.response.metrics.find(m=>m.id==='revenueMinor').value,price);
  const money=normalize(new Intl.NumberFormat('en',{style:'currency',currency:'THB',minimumFractionDigits:2,maximumFractionDigits:2}).format(price/100));
  const summary=normalize(await region.textContent());assert(summary.includes(money),'Actual sale absent from rendered brief: '+summary.slice(0,300));
  await region.getByText('Supporting figures and comparisons').click();
  assert(await region.getByText(/Operating profit/).first().isVisible());
  assert(await region.locator('dd',{hasText:/^Unavailable$/}).first().isVisible());
  await page.getByRole('button',{name:'Ask My Business',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Ask My Business'});await dialog.waitFor();
  await dialog.getByRole('textbox',{name:'Your question'}).fill('How many orders and what were net sales?');
  await dialog.getByRole('button',{name:'Ask',exact:true}).click();
  await dialog.getByText(/Orders: 1/).waitFor({timeout:15000});
  const actualAsk=calls.find(c=>c.relative==='/intelligence/ask'&&c.status===200);
  assert(actualAsk,'No actual POS intelligence answer');
  assert.equal(actualAsk.request.shiftId,shift.id);assert.equal(actualAsk.response.cost.paidUsageMinor,0);
  assert(normalize(await dialog.textContent()).includes(money),'Actual answer did not render sale total');
  await dialog.getByText('Supporting evidence').first().click();
  assert(await dialog.getByText(/Profit & loss \/ recorded sales/).first().isVisible());
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().width<=window.innerWidth));
  await page.setViewportSize({width:390,height:844});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().width<=window.innerWidth));
  assert.deepEqual(pageErrors,[]);assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS paired Dashboard production build -> actual local POS briefing/Ask API, recorded sales/period/evidence, missing profit, tablet and phone overflow');
 }finally{await browser.close();await new Promise(resolve=>staticServer.close(resolve));}
}
