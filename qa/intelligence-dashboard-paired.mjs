/** Paired actual Dashboard browser to actual local POS HTTP server (synthetic identity/data only). */
import assert from 'node:assert/strict';
import http from 'node:http';
import {existsSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';

const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8',
 '.json':'application/json','.png':'image/png','.webp':'image/webp','.jpg':'image/jpeg','.svg':'image/svg+xml',
 '.woff2':'font/woff2','.woff':'font/woff','.ico':'image/x-icon'};
const normalize=s=>s.replace(/\s+/g,' ').trim();
export async function verifyPairedDashboard({dist,base,token,scope,shift,price,openLatest=false,setFixtureTimezone,resetFixtureQuota}){
 const root=path.resolve(dist);assert(existsSync(path.join(root,'index.html')),'Dashboard production build missing');
 const {chromium}=await import(process.env.CI_INTELLIGENCE_PLAYWRIGHT_MODULE||'@playwright/test');
 const calls=[],pnlCalls=[],errors=[];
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
    if(relative==='/reports/profit-loss')pnlCalls.push({status:forwarded.status,query:Object.fromEntries(url.searchParams),response:JSON.parse(raw.toString('utf8'))});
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
  const navigate=async(group,name)=>{const expand=page.getByRole('button',{name:'Expand sidebar'});if(await expand.isVisible())await expand.click();const g=page.getByRole('button',{name:group,exact:true});if(await g.getAttribute('aria-expanded')!=='true')await g.click();await page.getByRole('button',{name,exact:true}).click();};
  const period=async(label)=>{await page.getByRole('combobox',{name:'Intelligence period'}).click();await page.getByRole('option',{name:label,exact:true}).click();};
  const waitFor=async(pred)=>{for(let i=0;i<100;i++){if(pred())return;await new Promise(r=>setTimeout(r,100));}throw Error('Expected actual API response not seen');};
  const noDataCalls=()=>calls.filter(c=>c.relative!=='/intelligence/feature').length;
  const overflow=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
  await page.getByRole('heading',{name:'Home',exact:true}).waitFor();
  await waitFor(()=>calls.some(c=>c.relative==='/intelligence/feature'&&c.response.enabled===true));
  assert.equal(noDataCalls(),0,'Home must not fetch intelligence records');
  assert.equal(await page.getByRole('button',{name:'Ask My Business',exact:true}).count(),0,'No global Ask button');
  assert.equal(await page.locator('[aria-label="Kitchen Intelligence briefing"]').count(),0);
  await navigate('Kitchen Intelligence','Briefing');
  const region=page.locator('[aria-label="Kitchen Intelligence briefing"]');
  const figures=region.getByRole('region',{name:'Key figures'});
  await figures.waitFor();
  const actualRead=calls.find(c=>c.relative==='/intelligence/briefing'&&c.status===200);
  assert(actualRead,'No actual POS intelligence response');assert.equal(actualRead.response.period.shiftId,shift.id);
  assert.equal(actualRead.response.metrics.find(m=>m.id==='revenueMinor').value,price);
  assert.equal(actualRead.response.metrics.find(m=>m.id==='netProfitMinor').value,null);
  const money=(price/100).toFixed(2);
  assert(normalize(await figures.textContent()).includes(money),'Actual sale absent from rendered brief');
  assert(await figures.getByLabel('Operating profit not verified').isVisible());
  if(openLatest){
   assert.equal(actualRead.response.period.openShiftCount,1);
   assert.equal(actualRead.response.period.closedShiftCount,0);
   assert.equal(actualRead.response.period.status,'open');
   assert.equal(actualRead.response.period.shiftId,shift.id);
   await region.getByText('Shift open · Closing checks appear after close.',{exact:true}).waitFor();
   await period('Choose a shift');
   await page.getByRole('combobox',{name:'Shift',exact:true}).click();
   const openOption=page.getByRole('option',{name:/· Open$/}),closedOption=page.getByRole('option',{name:/· Closed$/});
   await openOption.waitFor();await closedOption.waitFor();
   const listed=calls.findLast(c=>c.relative==='/intelligence/shifts'&&c.status===200);
   assert(listed.response.shifts.some(x=>x.id===shift.id&&x.status==='open'&&x.closedAt===null));
   assert(listed.response.shifts.some(x=>x.status==='closed'));
   await openOption.click();await figures.waitFor();
   // The fixture is deliberately old and current. A calendar day with no opening
   // must not silently substitute the open shift. The explicit action recovers it.
   await period('Today');
   await region.getByText('No shifts in this date range',{exact:true}).waitFor();
   const blank=calls.findLast(c=>c.relative==='/intelligence/briefing'&&c.response?.period?.empty===true);
   assert(blank);assert.equal(blank.response.period.shiftCount,0);
   assert.equal(blank.response.metrics.find(m=>m.id==='revenueMinor').value,null);
   assert.equal(await figures.count(),0);
   await region.getByRole('button',{name:'View latest shift'}).click();await figures.waitFor();
   await period('Choose a shift');await page.getByRole('combobox',{name:'Shift',exact:true}).click();await openOption.click();await figures.waitFor();

   await waitFor(()=>calls.some(c=>c.relative==='/intelligence/briefing'&&c.response?.period?.key==='shift'&&c.response.period.shiftId===shift.id&&c.response.period.status==='open'));
   await page.getByRole('button',{name:'Ask My Business',exact:true}).last().click();
   const chat=page.getByRole('region',{name:'Business assistant'});
   await chat.getByRole('textbox',{name:'Your question'}).fill('How many orders and what were net sales?');
   await chat.getByRole('button',{name:'Ask',exact:true}).click();
   await chat.getByText(/Orders: 1/).waitFor({timeout:15000});
   const answer=calls.findLast(c=>c.relative==='/intelligence/ask'&&c.status===200);
   assert.equal(answer.request.shiftId,shift.id);assert.equal(answer.response.period.shiftId,shift.id);
   assert.equal(answer.response.period.status,'open');
   assert(normalize(await chat.textContent()).includes(money));await overflow();
   await page.setViewportSize({width:390,height:844});await overflow();
   assert.deepEqual(pageErrors,[]);assert.deepEqual(errors,[]);await page.close();
   console.log('PASS real open latest shift actual checkout figures and pinned Ask, explicit open and closed shift options, 834/390');
   return;
  }
  await period('Choose a shift');
  await page.getByRole('combobox',{name:'Shift',exact:true}).click();
  const option=page.getByRole('option').filter({hasText:/→/}).first();
  await option.waitFor();await option.click();
  await waitFor(()=>calls.some(c=>c.relative==='/intelligence/briefing'&&c.response?.period?.key==='shift'&&c.response.period.shiftId===shift.id));
  await figures.waitFor();assert(normalize(await figures.textContent()).includes(money));
  // Actual API dates are full Bangkok business days and never fall back to another shift.
  const dayParts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(shift.opened_at)).map(p=>[p.type,p.value]));
  const saleDay=dayParts.year+'-'+dayParts.month+'-'+dayParts.day;
  const following=new Date(new Date(saleDay+'T00:00:00Z').getTime()+86400000).toISOString().slice(0,10);
  await period('Custom dates');
  await page.getByLabel('Intelligence from date').fill(saleDay);await page.getByLabel('Intelligence to date').fill(saleDay);
  await waitFor(()=>calls.some(c=>c.relative==='/intelligence/briefing'&&c.response?.period?.key==='custom'&&c.response.period.fromTime===new Date(saleDay+'T00:00:00+07:00').toISOString()&&c.response.period.shiftCount===1));
  await figures.waitFor();assert(normalize(await figures.textContent()).includes(money));
  await page.getByLabel('Intelligence to date').fill(following);
  await page.getByLabel('Intelligence from date').fill(following);
  await region.getByText('No shifts in this date range',{exact:true}).waitFor();
  const absent=calls.findLast(c=>c.relative==='/intelligence/briefing'&&c.response?.period?.empty===true);
  assert(absent);assert.equal(absent.response.period.shiftCount,0);
  assert.equal(await figures.count(),0,'No sale from another business date rendered as zero/actual');
  await region.getByRole('button',{name:'View latest shift'}).click();
  await figures.waitFor();
  await page.getByRole('button',{name:'Ask My Business',exact:true}).last().click();
  const assistant=page.getByRole('region',{name:'Business assistant'});
  await assistant.waitFor();
  await assistant.getByRole('textbox',{name:'Your question'}).fill('How many orders and what were net sales?');
  await assistant.getByRole('button',{name:'Ask',exact:true}).click();
  await assistant.getByText(/Orders: 1/).waitFor({timeout:15000});
  const actualAsk=calls.find(c=>c.relative==='/intelligence/ask'&&c.status===200);
  assert(actualAsk);assert.equal(actualAsk.request.shiftId,shift.id);
  assert(normalize(await assistant.textContent()).includes(money));
  await overflow();
  await page.setViewportSize({width:390,height:844});await overflow();
  await page.setViewportSize({width:834,height:1112});
  await navigate('Settings','Kitchen Intelligence access');
  const settings=page.getByRole('region',{name:'Kitchen Intelligence access'});
  await settings.getByRole('checkbox',{name:'Enable Kitchen Intelligence'}).click();
  await settings.getByText('Disabled for this restaurant',{exact:true}).waitFor();
  const changed=calls.findLast(c=>c.relative==='/intelligence/feature'&&c.method==='POST');
  assert.equal(changed.response.enabled,false);
  const before=noDataCalls();
  await page.goto(origin+'/v5-dashboard/#intelligence-briefing');await page.reload();
  await page.getByText('Kitchen Intelligence is not enabled for this restaurant.',{exact:false}).waitFor();
  assert.equal(await page.locator('[aria-label="Kitchen Intelligence briefing"]').count(),0);
  assert.equal(noDataCalls(),before,'Disabled hash direct entry must not retrieve intelligence data');
  await navigate('Settings','Kitchen Intelligence access');
  await page.getByRole('checkbox',{name:'Enable Kitchen Intelligence'}).click();
  await settings.getByText('Enabled for this restaurant',{exact:true}).waitFor();
  await navigate('Kitchen Intelligence','Briefing');await figures.waitFor();
  console.log('PASS real browser isolated Intelligence: Home no data or global Ask, exact closed shift picker, recorded total and missing profit, Bangkok custom range/no fallback, actual Ask, persisted owner off/on, disabled deep link read-free, 834/390');
  await page.goto(origin+'/v5-dashboard/#profit-loss');await page.reload();
  await page.getByRole('heading',{name:'Provisional operating profit'}).waitFor({timeout:15000});
  await page.getByRole('combobox',{name:'P&L period'}).click();
  await page.getByRole('option',{name:'Custom range',exact:true}).click();
  const today=saleDay;
  const from=new Date(Date.UTC(Number(dayParts.year),Number(dayParts.month)-2,15)).toISOString().slice(0,10);
  await page.getByLabel('From',{exact:true}).fill(from);
  await page.getByLabel('To',{exact:true}).fill(today);
  const stmt=page.getByRole('region',{name:'Monthly profit and loss statement'});
  await stmt.getByRole('columnheader',{name:/Period total/}).waitFor({timeout:15000});
  const wanted=(price/100).toFixed(2);
  const downloadPromise=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export CSV'}).click({timeout:30000});
  const csv=readFileSync(await (await downloadPromise).path(),'utf8');
  const netRow=csv.split(/\r?\n/).find(line=>line.startsWith('"Net sales","",'));
  assert.equal(netRow,'"Net sales","","'+wanted+'","0.00","'+wanted+'"','Actual monthly sum must be exact once');
  assert(pnlCalls.some(c=>c.status===200&&(c.response.data||c.response)?.sales?.net_minor===price),'No actual P&L POS response with matching revenue');
  assert(await page.getByRole('img',{name:'Net sales, known cost and operating profit by period'}).isVisible());
  const accountNet=normalize(await stmt.getByRole('row',{name:/^Net sales/}).innerText());
  assert(accountNet.includes(wanted),'Actual sale absent in accounting statement');
  await page.getByRole('combobox',{name:'P&L period'}).click();
  await page.getByRole('option',{name:'Latest shift',exact:true}).click();
  await page.getByRole('heading',{name:'Provisional operating profit'}).waitFor();
  await page.waitForFunction(()=>document.querySelector('[aria-label="Reporting status"]')?.textContent?.includes('Single shift'));
  assert(pnlCalls.some(c=>c.status===200&&(c.response.data||c.response)?.scope?.shift_id===shift.id),'No actual exact-shift P&L response');
  await page.setViewportSize({width:390,height:844});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
  assert.deepEqual(pageErrors,[]);assert.deepEqual(errors,[]);
  if(setFixtureTimezone){
   // Start with an actual unsupported ledger on a cold Ask page. The same
   // notice must appear on Briefing, with no new data calls or retry controls.
   resetFixtureQuota?.();setFixtureTimezone('Europe/London');
   await page.goto(origin+'/v5-dashboard/#intelligence-ask');await page.reload();
   const notice=page.locator('[aria-label="Kitchen Intelligence ledger status"]');
   const assertNotice=async()=>{
    await notice.getByRole('alert').waitFor();
    assert(await notice.getByText('Kitchen Intelligence is not yet supported for this restaurant',{exact:true}).isVisible());
    assert(await notice.getByText(/Thai baht \(THB\) and Bangkok time/).isVisible());
    assert.equal(await page.getByRole('button',{name:'Refresh Intelligence'}).count(),0);
    assert.equal(await page.getByRole('region',{name:'Key figures'}).count(),0);
    assert.equal(await page.getByRole('region',{name:'Business assistant'}).count(),0);
   };
   await assertNotice();assert(calls.some(c=>c.relative==='/intelligence/briefing'&&c.status===422));
   let baseline=noDataCalls();
   await navigate('Kitchen Intelligence','Briefing');await assertNotice();
   await navigate('Kitchen Intelligence','Ask My Business');await assertNotice();
   await page.waitForTimeout(250);
   assert.equal(noDataCalls(),baseline,'Unsupported intelligence must not loop when switching views');
   // Ordinary pages must still load (the Home remains read-free).
   const expandHome=page.getByRole('button',{name:'Expand sidebar'});if(await expandHome.isVisible())await expandHome.click();await page.getByRole('button',{name:'Home',exact:true}).click();await page.getByRole('heading',{name:'Home',exact:true}).waitFor();
   assert.equal(await notice.count(),0);assert.equal(noDataCalls(),baseline);
   await navigate('Reporting','Profit & loss');await page.getByRole('heading',{name:'Provisional operating profit'}).waitFor();
   assert.equal(await notice.count(),0);assert.equal(noDataCalls(),baseline);
   // Restore the supported fixture and test a later scope change separately
   // through shift-list 422, then through actual Ask 422 after a valid answer.
   setFixtureTimezone('Asia/Bangkok');await page.goto(origin+'/v5-dashboard/#intelligence-briefing');await page.reload();await figures.waitFor();
   setFixtureTimezone('Europe/London');await period('Choose a shift');await assertNotice();
   assert(calls.some(c=>c.relative==='/intelligence/shifts'&&c.status===422));
   baseline=noDataCalls();await navigate('Kitchen Intelligence','Ask My Business');await assertNotice();assert.equal(noDataCalls(),baseline);
   setFixtureTimezone('Asia/Bangkok');await page.goto(origin+'/v5-dashboard/#intelligence-ask');await page.reload();
   const chat=page.getByRole('region',{name:'Business assistant'});
   await chat.getByRole('textbox',{name:'Your question'}).fill('How many orders and what were net sales?');
   await chat.getByRole('button',{name:'Ask',exact:true}).click();
   await chat.getByText(/Orders: 1/).waitFor({timeout:15000});
   setFixtureTimezone('Europe/London');
   await chat.getByRole('textbox',{name:'Your question'}).fill('How did sales perform?');await chat.getByRole('button',{name:'Ask',exact:true}).click();
   await assertNotice();assert(calls.some(c=>c.relative==='/intelligence/ask'&&c.status===422));
   baseline=noDataCalls();await navigate('Kitchen Intelligence','Briefing');await assertNotice();assert.equal(noDataCalls(),baseline);
   assert.equal(await page.getByText(/Orders: 1/).count(),0,'Prior answer must not persist after unsupported scope is found');
   await overflow();
   setFixtureTimezone('Asia/Bangkok');
   console.log('PASS real browser/API unsupported-ledger notice on briefing, shift-list and Ask; no retry or stale data, view changes and ordinary reporting remain available');
  }
  assert.deepEqual(pageErrors,[]);assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS paired actual monthly P&L through real POS API: custom two months, exact period/current-month sales and zero in prior month CSV, actual single shift, provisional costs, chart and phone overflow');
  console.log('PASS paired Kitchen Intelligence and P&L actual local POS API');
 }finally{await browser.close();await new Promise(resolve=>staticServer.close(resolve));}
}
