import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
const kv=()=>({data:new Map(),getItem(k){return this.data.get(k)??null},setItem(k,v){this.data.set(k,String(v))}});
globalThis.sessionStorage=kv();globalThis.localStorage=kv();
sessionStorage.setItem('customli-platform-session','fixture-account-token');
sessionStorage.setItem('customli-device-token','fixture-device-token');
sessionStorage.setItem('customli-device-id','test-registered-id');
sessionStorage.setItem('customli-location-id','test-location');
sessionStorage.setItem('customli-installation-id','fixture-installation');
const calls=[],claimed=new Set();
let connected=false,uncertain=false;
globalThis.window={Capacitor:{isNativePlatform:()=>true,Plugins:{ThermalPrinter:{
 async connect({address}){assert.equal(address,'AA:BB:CC:DD:EE:FF');connected=true;calls.push('connect')},
 async disconnect(){connected=false;calls.push('disconnect')},
 async printRaw(x){assert(connected);assert.equal(x.printPermit,'receipt-permit');assert.equal(x.token,'fixture-account-token');assert.equal(x.deviceToken,'fixture-device-token');calls.push('raster');return {ok:true}},
 async openAuthorizedDrawer(x){assert(connected);assert.equal(x.token,'fixture-account-token');assert.equal(x.deviceToken,'fixture-device-token');assert.equal(x.locationId,'test-location');assert.equal(x.installationId,'fixture-installation');if(claimed.has(x.commandId))return{commandStatus:'uncertain',physicalMovement:'unknown'};claimed.add(x.commandId);calls.push('claim');if(uncertain)return{commandStatus:'uncertain',physicalMovement:'unknown'};calls.push('simulated-pulse');return {commandStatus:'bytes_sent',physicalMovement:'unknown'}},
 async openCashDrawer(){throw Error('legacy manual method must never be called')}
}}}};
const {savePrinter,openAuthorizedDrawer,printPaidReceipt,sendTestPrint,drainAutomaticPrints}=await import('../native-bluetooth.mjs');
const printer=savePrinter({name:'Fixture printer',address:'AA:BB:CC:DD:EE:FF',width:58});
const auth=()=>({commandId:randomUUID(),expiresAt:new Date(Date.now()+45000).toISOString()});
const account='fixture-account-token',payload={format:'escpos',base64:'G0BA',receiptNumber:1,printPermit:'receipt-permit'};
test('no saved authorization does not connect or pulse; recorded cash event uses separate native claim',async()=>{
 const before=calls.length;assert.equal((await openAuthorizedDrawer(null,account)).commandStatus,'not_authorized');assert.equal(calls.length,before);
 const a=auth();assert.deepEqual(await openAuthorizedDrawer(a,account),{commandStatus:'bytes_sent',physicalMovement:'unknown'});
 assert.equal(calls.filter(x=>x==='simulated-pulse').length,1);
 await assert.rejects(openAuthorizedDrawer(a,account),/uncertain/);assert.equal(calls.filter(x=>x==='simulated-pulse').length,1);
});
test('interrupted delivery cannot be repeated automatically; changed session and expired commands fail closed',async()=>{
 let a=auth();uncertain=true;await assert.rejects(openAuthorizedDrawer(a,account),/uncertain/);uncertain=false;await assert.rejects(openAuthorizedDrawer(a,account),/uncertain/);
 assert.equal(calls.filter(x=>x==='simulated-pulse').length,1);
 await assert.rejects(openAuthorizedDrawer({...auth(),expiresAt:new Date(Date.now()-100).toISOString()},account),/expired/);
 sessionStorage.setItem('customli-platform-session','changed');await assert.rejects(openAuthorizedDrawer(auth(),account),/session changed/);sessionStorage.setItem('customli-platform-session',account);
});
test('real native JS receipt/test/reprint paths only send server-authorized raster, never call drawer',async()=>{
 const req=async()=>payload,receipt={id:'saved-receipt'};
 await printPaidReceipt(req,receipt,printer);await printPaidReceipt(req,receipt,printer);await sendTestPrint(printer,req);
 let claimed=false;const actions=[];await drainAutomaticPrints(async(path,method,b)=>{actions.push(b.action);if(b.action==='complete')return {ok:true};if(claimed)return {job:null};claimed=true;return {job:{...payload,id:'job',lease:'lease',orderId:'receipt',purpose:'customer'}}});
 assert.deepEqual(actions,['claim','complete','claim']);assert.equal(calls.filter(x=>x==='raster').length,4);assert.equal(calls.filter(x=>x==='simulated-pulse').length,1);
});
