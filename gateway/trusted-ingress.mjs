// Opt-in trusted gateway foundation; not installed or exposed. Auth scope determines route,
// not caller headers/URL/body. Only configured loopback targets and verified writer epochs.
import {createOneWriterAdmission} from './one-writer-admission.mjs';
const knownRole=new Set(['Owner','Manager','Staff','Cashier']);
const validId=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x);
const scopeKey=(tenantId,locationId)=>JSON.stringify([tenantId,locationId]);
const bad=(status,msg)=>Object.assign(Error(msg),{status});
const send=(res,status,msg)=>{if(!res.destroyed&&!res.headersSent){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store',...(status===503?{'Retry-After':'1'}:{})});res.end(JSON.stringify({message:msg}));}};
function loopback(value,apiOnly=true){
 const u=new URL(value);
 if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.username||u.password||u.search||u.hash||!(apiOnly?['/v5-test/api','/v5/api']:['/api/auth/introspect']).includes(u.pathname))throw Error('Only fixed loopback endpoints');
 return u.href;
}
// The exact central endpoint is private /api/auth/introspect (Auth source 125c7fd).
// Verification outage is distinct from invalid bearer; no redirect, no caching.
export function createCentralScopeVerifier({url,secret}){
 url=loopback(url,false);if(typeof secret!=='string'||!secret)throw Error('Introspection service secret required');
 return async token=>{
  let r;try{r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Platform-Auth-Secret':secret},body:JSON.stringify({token}),redirect:'error',cache:'no-store',signal:AbortSignal.timeout(2500)});}catch{throw bad(503,'Identity service unavailable');}
  if(r.status===401)return null;
  if(!r.ok)throw bad(503,'Identity service unavailable');
  try{return await r.json()}catch{throw bad(503,'Identity service unavailable')}
 };
}
export function verifiedScope(identity){
 if(!identity||!validId(identity.id)||!Array.isArray(identity.memberships))throw bad(401,'Sign in to continue');
 if(identity.mustChangeCredential)throw bad(403,'Credential update required');
 const members=new Set(identity.memberships.filter(m=>validId(m?.tenantId)&&knownRole.has(m?.role)).map(m=>m.tenantId));
 if(identity.device){
  const d=identity.device;
  if(!validId(d.id)||!validId(d.tenantId)||!validId(d.locationId)||!['POS','CDS'].includes(d.mode)||!members.has(d.tenantId)||d.revokedAt||Object.hasOwn(identity,'staffAccess'))throw bad(403,'Device scope not verified');
  return {tenantId:d.tenantId,locationId:d.locationId};
 }
 if(!Array.isArray(identity.locations))throw bad(403,'Account location not verified');
 // Auth locations are membership locations, not necessarily explicit staff grants.
 // When staffAccess is provided, require its exact assigned locations.
 const grants=Object.hasOwn(identity,'staffAccess')?identity.staffAccess:null;
 if(Object.hasOwn(identity,'staffAccess')&&!Array.isArray(grants))throw bad(403,'Staff scope not verified');
 const candidates=new Map();
 for(const l of identity.locations){
  if(!validId(l?.id)||!validId(l.tenantId)||!members.has(l.tenantId))continue;
  if(grants&&!grants.some(g=>g?.tenantId===l.tenantId&&Array.isArray(g.locations)&&g.locations.includes(l.id)&&Array.isArray(g.permissions)&&(g.permissions.includes('applications.pos')||g.permissions.includes('applications.dashboard')||g.permissions.includes('applications.cds'))))continue;
  candidates.set(scopeKey(l.tenantId,l.id),{tenantId:l.tenantId,locationId:l.id});
 }
 if(candidates.size!==1)throw bad(403,'Account requires an unambiguous verified location');
 return candidates.values().next().value;
}
const validPath=raw=>{if(typeof raw!=='string'||raw.length>8192||!raw.startsWith('/')||raw.startsWith('//')||/[\r\n]/.test(raw))return false;
 const path=raw.split('?')[0];return !path.includes('..')&&!path.includes('\\')&&!/%(?:2e|2f|5c)/i.test(path);};
export function createTrustedIngress(entries,{verify,maxQueue=8,waitMs=4000,bodyWaitMs=10000,proxyWaitMs=15000,preflightWaitMs=30000,drainWaitMs=45000,apiPrefix='/v5-test/api'}={}){
 if(typeof verify!=='function'||!['/v5-test/api','/v5/api'].includes(apiPrefix)||!Array.isArray(entries)||entries.length<1)throw Error('Verified ingress configuration required');
 const scopes=new Map(),keys=new Map(),targets=new Set();
 for(const e of entries){
  if(!validId(e.tenantId)||!validId(e.locationId)||!/^[a-z0-9-]{1,40}$/.test(e.key)||!Array.isArray(e.targets)||!e.targets.length||!Number.isSafeInteger(e.epoch)||e.epoch<0||!e.fence)throw Error('Invalid tenant route registry');
  const allowed=new Set(e.targets.map(x=>loopback(x)));
  if([...allowed].some(x=>new URL(x).pathname!==apiPrefix||targets.has(x)))throw Error('Runtime targets must be distinct fixed routes');
  const target=loopback(e.target);if(!allowed.has(target)||scopes.has(scopeKey(e.tenantId,e.locationId))||keys.has(e.key))throw Error('Duplicate or unapproved tenant route');
  for(const x of allowed)targets.add(x);
  const route={...e,allowed,target,epoch:e.epoch};keys.set(e.key,route);scopes.set(scopeKey(e.tenantId,e.locationId),route);
 }
 const canForward=(key,target)=>{const e=keys.get(key);try{return !!e&&e.target===target&&e.allowed.has(target)&&e.fence.canAdmit({epoch:e.epoch})===true;}catch{return false;}};
 const admission=createOneWriterAdmission(Object.fromEntries([...keys].map(([k,e])=>[k,e.target])),{maxQueue,waitMs,bodyWaitMs,proxyWaitMs,preflightWaitMs,drainWaitMs,canForward:async(key,target,req)=>{
  if(!canForward(key,target))return false;
  const e=keys.get(key),token=req.headers.authorization?.slice(7);
  try{const actual=verifiedScope(await verify(token));return actual.tenantId===e.tenantId&&actual.locationId===e.locationId&&canForward(key,target);}catch{return false;}
 }});
 async function handler(req,res){
  if(!validPath(req.url)||!req.url.startsWith(apiPrefix+'/'))return send(res,404,'Not found');
  const route=req.url.slice(apiPrefix.length),pathname=route.split('?')[0];
  // Only authenticated application calls. No internal readiness, public signup,
  // device telemetry, printer agent or auth bypass routes through this ingress.
  if(pathname==='/readyz'||pathname.startsWith('/tenant/')||pathname.startsWith('/print-agent/')||pathname==='/fraud/drawer/sensor-events'||pathname==='/login'||pathname==='/membership/register'||pathname.startsWith('/partner-intake/')||pathname.startsWith('/public/'))return send(res,404,'Not found');
  const auth=req.headers.authorization;
  const token=typeof auth==='string'&&/^Bearer [A-Za-z0-9_-]{40,100}$/.test(auth)?auth.slice(7):null;
  if(!token)return send(res,401,'Sign in to continue');
  let scope,e;
  try{
   scope=verifiedScope(await verify(token));e=scopes.get(scopeKey(scope.tenantId,scope.locationId));if(!e)throw bad(403,'Location unavailable');
   for(const [header,expected] of [['x-customli-location',scope.locationId],['x-tenant-id',scope.tenantId],['x-customli-tenant',scope.tenantId]])if(req.headers[header]!==undefined&&req.headers[header]!==expected)throw bad(403,'Requested scope does not match verified identity');
   // Strip route override and untrusted forwarding headers; backend still re-introspects.
   for(const h of Object.keys(req.headers))if(h.startsWith('x-forwarded-')||h.startsWith('x-platform-')||['forwarded','x-original-url','x-rewrite-url','x-tenant-id','x-customli-tenant','cookie'].includes(h))delete req.headers[h];
   req.headers['x-customli-location']=scope.locationId;
  }catch(error){return send(res,[401,403,503].includes(error.status)?error.status:503,error.status?error.message:'Identity service unavailable');}
  if(res.destroyed)return;
  req.url='/tenant/'+e.key+route;
  return admission.handler(req,res);
 }
 async function handoff(key,{preflight,stopOld,startNew}){
  const e=keys.get(key);if(!e||!canForward(key,e.target))throw Error('Active verified writer required for handoff');
  let plan,reservation;
  await admission.handoff(key,{
   preflight:async()=>{const proposed=await preflight();if(!proposed||typeof proposed!=='object'||!e.allowed.has(proposed.target)||proposed.target===e.target||typeof proposed.candidate!=='string'||typeof proposed.expectedSchema!=='string'||!(/^[0-9a-f]{40}$/.test(proposed.candidate))||!(/^[0-9a-f]{64}$/.test(proposed.expectedSchema)))return false;plan={target:proposed.target,candidate:proposed.candidate,expectedSchema:proposed.expectedSchema};return true;},
   stopOld:async()=>{e.fence.beginDrain({epoch:e.epoch});if(await stopOld({target:e.target,epoch:e.epoch})!==true)return false;e.fence.confirmStopped({epoch:e.epoch});return true;},
   startNew:async()=>{reservation=e.fence.reserve({candidate:plan.candidate,expectedSchema:plan.expectedSchema});if(await startNew({target:plan.target,...reservation,candidate:plan.candidate})!==true)throw Error('Replacement startup refused');return plan.target;},
   verifyReady:async target=>{if(target!==plan.target)return false;let r;try{r=await fetch(target+'/readyz',{redirect:'error',signal:AbortSignal.timeout(2500),cache:'no-store'});if(!r.ok||(await r.json()).ready!==true)return false;}catch{return false;}
    e.fence.activate(reservation);if(!e.fence.canAdmit(reservation))return false;e.target=target;e.epoch=reservation.epoch;return true;}
  });
 }
 return {handler,handoff,state:key=>{const e=keys.get(key),s=admission.state(key);if(!e||!s)return null;return {...s,phase:s.phase==='active'&&!canForward(key,e.target)?'held':s.phase,epoch:e.epoch};}};
}
