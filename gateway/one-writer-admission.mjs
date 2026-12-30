// Disposable loopback-only one-writer admission foundation. Not wired into V5 production.
// Each route maps a fixed tenant/location to its own backend and database; backend auth stays authoritative.
const MAX_BODY=2_000_000;
const HOP=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','host','content-length']);
const endpoint=value=>{const u=new URL(value);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.username||u.password||u.search||u.hash||!['/v5-test/api','/v5/api'].includes(u.pathname))throw Error('Only fixed isolated loopback API endpoints');return u.href;};
const json=(res,status,message)=>{if(!res.destroyed&&!res.headersSent){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store',...(status===503?{'Retry-After':'1'}:{})});res.end(JSON.stringify({message}));}};
function body(req,ms){return new Promise((resolve,reject)=>{const chunks=[];let size=0,done=false;const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);req.off('data',data);req.off('end',end);req.off('aborted',abort);req.off('error',abort);if(error){req.once('error',()=>{});req.resume();reject(error);}else resolve(value);};const abort=()=>finish(Object.assign(Error('Request interrupted'),{status:400}));const data=c=>{size+=c.length;if(size>MAX_BODY)return finish(Object.assign(Error('Request too large'),{status:413}));chunks.push(c);};const end=()=>finish(null,Buffer.concat(chunks));const timer=setTimeout(()=>finish(Object.assign(Error('Request body timed out'),{status:408})),ms);req.on('data',data);req.once('end',end);req.once('aborted',abort);req.once('error',abort);if(req.readableEnded)end();if(req.aborted)abort();});}
async function withDeadline(work,ms,message){
 let timer;
 try{return await Promise.race([Promise.resolve().then(work),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),ms);})]);}
 finally{clearTimeout(timer);}
}
function eligible(req,route,bytes){
 if(req.method!=='POST'||route!=='/orders'||!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return false;
 try{const p=JSON.parse(bytes.toString('utf8'));return typeof p.idempotencyKey==='string'&&p.idempotencyKey.length>0&&p.idempotencyKey.length<=100&&typeof p.expectedShiftId==='string'&&Number.isSafeInteger(p.expectedTotalMinor)&&Array.isArray(p.items)&&p.items.length>0;}catch{return false;}
}
export function createOneWriterAdmission(initial,{maxQueue=8,waitMs=4000,bodyWaitMs=10000,proxyWaitMs=15000,preflightWaitMs=30000,drainWaitMs=45000,canForward=()=>true}={}){
 if(!Number.isSafeInteger(maxQueue)||maxQueue<1||maxQueue>16||!Number.isSafeInteger(waitMs)||waitMs<1||waitMs>10000||!Number.isSafeInteger(bodyWaitMs)||bodyWaitMs<1||bodyWaitMs>15000||!Number.isSafeInteger(proxyWaitMs)||proxyWaitMs<1||proxyWaitMs>30000)throw Error('Invalid bounded queue configuration');
 if(!Number.isSafeInteger(preflightWaitMs)||preflightWaitMs<1||preflightWaitMs>120000||!Number.isSafeInteger(drainWaitMs)||drainWaitMs<1||drainWaitMs>120000)throw Error('Invalid bounded handoff deadlines');
 const routes=new Map(Object.entries(initial).map(([key,value])=>{if(!/^[a-z0-9-]{1,40}$/.test(key))throw Error('Invalid route key');return [key,{key,target:endpoint(value),phase:'active',active:0,waiting:[],reserved:0,idle:[],changing:false}]}));
 function hold(s){s.active++;return()=>{if(--s.active===0){for(const r of s.idle.splice(0))r();}};}
 function settle(s,item,ok){if(item.done)return;item.done=true;clearTimeout(item.timer);item.res.off('close',item.closed);const i=s.waiting.indexOf(item);if(i>=0)s.waiting.splice(i,1);item.resolve(ok);}
 function flush(s,ok){for(const item of [...s.waiting])settle(s,item,ok);}
 function delay(s,res){
   return new Promise(resolve=>{const item={resolve,res,done:false};item.timer=setTimeout(()=>settle(s,item,false),waitMs);item.closed=()=>settle(s,item,false);res.once('close',item.closed);s.waiting.push(item);if(s.phase==='active')settle(s,item,true);else if(s.phase==='held')settle(s,item,false);});
 }
 async function proxy(req,res,s,route,search,bytes){
   let admitted=false;try{admitted=await canForward(s.key,s.target,req);}catch{}
   if(!admitted)return json(res,503,'Writer generation unavailable. Retry the same request.');
   const headers=new Headers();for(const [key,val] of Object.entries(req.headers)){if(!HOP.has(key)&&typeof val==='string')headers.set(key,val);}
   // No automatic replay, including on upstream connection failure. Caller retains exact key/body.
   try{const r=await fetch(s.target+route+search,{method:req.method,headers,...(['GET','HEAD'].includes(req.method)?{}:{body:bytes}),redirect:'manual',signal:AbortSignal.timeout(proxyWaitMs)});
     const data=Buffer.from(await r.arrayBuffer());if(!res.destroyed){const out={};for(const [key,val] of r.headers){if(!HOP.has(key)&&key!=='content-encoding')out[key]=val;}res.writeHead(r.status,out);res.end(data);}
   }catch{json(res,503,'Backend unavailable. Check operation status before retrying.');}
 }
 async function handler(req,res){
   const m=/^\/tenant\/([a-z0-9-]{1,40})(\/[^?]*)(\?.*)?$/.exec(req.url||'');const s=m&&routes.get(m[1]);
   if(!s||m[2].includes('..')||m[2].includes('\\')||/%(?:2e|2f|5c)/i.test(m[2]))return json(res,404,'Unknown route');
   const route=m[2],search=m[3]||'';
   if(s.phase==='held')return json(res,503,'Tenant handoff held; check operation status.');
   if(s.phase==='active'){
     const release=hold(s); // before request body: admitted traffic drains even with partial body
     try{await proxy(req,res,s,route,search,await body(req,bodyWaitMs));}catch(e){json(res,e.status||400,'Invalid request body.');}finally{release();}return;
   }
   // Queue only bounded, replay-safe-shaped checkout commands; backend still validates authorization and scope.
   if(req.method!=='POST'||route!=='/orders'||search||s.reserved>=maxQueue)return json(res,503,'Tenant handoff in progress. Check status and retry.');
   s.reserved++;
   try{
     let bytes;try{bytes=await body(req,bodyWaitMs);}catch(e){return json(res,e.status||400,'Invalid request body.');}
     if(!eligible(req,route,bytes))return json(res,503,'Tenant handoff in progress. Check status and retry.');
     if(res.destroyed)return;
     if(!await delay(s,res)||res.destroyed||s.phase!=='active')return json(res,503,'Tenant handoff incomplete. Retry the same checkout request.');
     const release=hold(s);try{await proxy(req,res,s,route,'',bytes);}finally{release();}
   }finally{s.reserved--;}
 }
 async function handoff(key,{preflight,stopOld,startNew,verifyReady}){
   const s=routes.get(key);if(!s||s.phase!=='active'||s.changing)throw Error('Route not available for handoff');
   s.changing=true;
   try{
     // Candidate proof MUST be isolated from the operational DB and workers.
     if(await withDeadline(preflight,preflightWaitMs,'Candidate preflight deadline exceeded')!==true)throw Error('Candidate preflight refused');
     s.phase='draining';
     try{
       if(s.active){let onIdle;try{await withDeadline(()=>new Promise(resolve=>{onIdle=resolve;s.idle.push(resolve);if(!s.active)resolve();}),drainWaitMs,'Admitted work drain deadline exceeded');}finally{const i=s.idle.indexOf(onIdle);if(i>=0)s.idle.splice(i,1);}}
       // Never stop a writer while an admitted request is still outstanding.
       if(s.active)throw Error('Admitted work still outstanding');
       if(await stopOld()!==true)throw Error('Old writer exit not verified');
       // Only after actual old-process exit may the replacement open this DB.
       const target=endpoint(await startNew());if(await verifyReady(target)!==true)throw Error('Replacement readiness refused');
       s.target=target;s.phase='active';flush(s,true);
     }catch(error){s.phase='held';flush(s,false);throw error;} // No blind fallback startup while candidate exit/schema compatibility unknown.
   }finally{s.changing=false;}
 }
 return {handler,handoff,state:key=>{const s=routes.get(key);if(!s)return null;return {phase:s.phase,active:s.active,queued:s.waiting.length,reserved:s.reserved};}};
}
