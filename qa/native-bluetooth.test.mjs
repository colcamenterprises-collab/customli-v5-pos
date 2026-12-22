import assert from 'node:assert/strict';
const storage=new Map();
globalThis.localStorage={getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)};
let calls=[],connected=false,throwPrint=false;
const plugin={
 async scanPrinters(){calls.push('scan');return {printers:[{address:'AA:BB:CC:DD:EE:FF',name:'Kitchen Bluetooth Printer',bonded:true}]}},
 async listPrinters(){return {printers:[{address:'AA:BB:CC:DD:EE:FF',name:'Kitchen Bluetooth Printer',bonded:true}]}},
 async connect(x){calls.push('connect:'+x.address);connected=true;return {connected:true}},
 async disconnect(){calls.push('disconnect');connected=false;return {connected:false}},
 async printTest(){assert(connected);calls.push('test');return {ok:true}},
 async printRaw(x){assert(connected);if(throwPrint)throw Error('Bluetooth write failed');assert.equal(x.base64,'G0BA');calls.push('raster');return {ok:true}}
};
globalThis.window={Capacitor:{isNativePlatform:()=>true,Plugins:{ThermalPrinter:plugin}}};
const mod=await import('../native-bluetooth.mjs');
assert(mod.bluetoothAvailable());
const printers=await mod.scanPrinters();assert.equal(printers.length,1);
assert.throws(()=>mod.savePrinter({address:'invalid',width:80}));
assert.throws(()=>mod.savePrinter({address:'AA:BB:CC:DD:EE:FF',width:72}));
mod.savePrinter({address:printers[0].address,name:printers[0].name,width:80});
assert.equal(mod.readPrinter().width,80);
const session=new Map([['customli-device-id','account-one'],['customli-location-id','rawai'],['customli-installation-id','tablet-one']]);
globalThis.sessionStorage={getItem:key=>session.get(key)||null};
storage.set('customli.v5.bluetooth.printer.account-one@rawai',JSON.stringify({address:printers[0].address,name:'Counter',width:80}));
assert.equal(mod.readPrinter().name,'Counter');
session.set('customli-device-id','account-two');
assert.equal(mod.readPrinter().name,'Counter','Changing staff keeps the tablet printer');
session.set('customli-location-id','other-location');
assert.equal(mod.readPrinter(),null,'A different location needs its own printer');
session.set('customli-location-id','rawai');
const result=await mod.sendTestPrint();assert.equal(result.sent,true);assert.equal(result.printed,false);assert.equal(connected,false);
const request=async(path,method,body)=>{assert.equal(path,'/print/native-receipt');assert.equal(method,'POST');assert.equal(body.orderId,'receipt-id');return {format:'escpos',base64:'G0BA',receiptNumber:12}};
const paid=await mod.printPaidReceipt(request,{id:'receipt-id'});assert.equal(paid.sent,true);assert.equal(paid.printed,false);
throwPrint=true;
await assert.rejects(()=>mod.printPaidReceipt(request,{id:'receipt-id'}),/Bluetooth write failed/);
assert.equal(connected,false,'The Bluetooth socket must be released even after an error');
const jobs=mod.nativePrintJobs();assert.equal(jobs.length,3);assert.equal(jobs[1].status,'sent');assert.equal(jobs[2].status,'uncertain');assert.equal(jobs[2].reprint,true);assert.equal(jobs[2].parentId,jobs[1].id);
assert.equal(calls.filter(x=>x==='disconnect').length,3);
globalThis.window={Capacitor:{isNativePlatform:()=>false,Plugins:{ThermalPrinter:plugin}}};
assert.equal(mod.bluetoothAvailable(),false);
await assert.rejects(()=>mod.sendTestPrint(),/Android app/);
console.log('PASS: native discovery, saved connection, 80mm, direct Receipt Studio raster, socket released after success/failure; no browser fallback');

globalThis.window.Capacitor.isNativePlatform=()=>true;
throwPrint=false;
const rasterCount=()=>calls.filter(x=>x==='raster').length;
const before=rasterCount();
let resolveReceipt;
const delayedReceipt=mod.printPaidReceipt(()=>new Promise(resolve=>resolveReceipt=resolve),{id:'A-receipt'});
session.set('customli-location-id','other-location');
resolveReceipt({format:'escpos',base64:'G0BA',receiptNumber:18});
await assert.rejects(delayedReceipt,/Print session changed/);
assert.equal(rasterCount(),before);
assert.equal(mod.nativePrintJobs().length,0);
session.set('customli-location-id','rawai');
let resolveClaim,completed=0;
const delayedClaim=mod.drainAutomaticPrints((path,method,body)=>{
 if(body.action==='claim')return new Promise(resolve=>resolveClaim=resolve);
 completed++;return Promise.resolve({ok:true});
});
session.set('customli-location-id','other-location');
resolveClaim({job:{id:'A-job',lease:'A-lease',orderId:'A-order',receiptNumber:15,purpose:'customer',base64:'G0BA'}});
await assert.rejects(delayedClaim,/Print session changed/);
assert.equal(rasterCount(),before);
assert.equal(completed,0,'Do not acknowledge a lease using the changed session');
assert.equal(mod.nativePrintJobs().length,0);
session.set('customli-location-id','rawai');
let releaseConnect,notifyConnect;
const connectStarted=new Promise(resolve=>notifyConnect=resolve);
const originalConnect=plugin.connect;
plugin.connect=async x=>{await originalConnect(x);notifyConnect();await new Promise(resolve=>releaseConnect=resolve)};
const duringConnect=mod.printPaidReceipt(request,{id:'receipt-id'});
await connectStarted;
session.set('customli-location-id','other-location');releaseConnect();
await assert.rejects(duringConnect,/Print session changed/);
assert.equal(rasterCount(),before);
assert.equal(connected,false);
assert.equal(mod.nativePrintJobs().length,0);
session.set('customli-location-id','rawai');
assert.equal(mod.nativePrintJobs().at(-1).status,'uncertain');
plugin.connect=originalConnect;
let claimCount=0;
const actions=[];
await mod.drainAutomaticPrints(async(path,method,body)=>{
 actions.push(body.action);
 if(body.action==='claim')return {job:claimCount++===0?{id:'new-job',lease:'new-lease',orderId:'new-order',receiptNumber:19,purpose:'customer',base64:'G0BA'}:null};
 assert.equal(body.status,'sent');return {ok:true};
});
assert.deepEqual(actions,['claim','complete','claim']);
assert.equal(rasterCount(),before+1);
assert.equal(mod.nativePrintJobs().at(-1).status,'sent');
console.log('PASS delayed cross-scope receipt, claim, Bluetooth connect blocked; same-scope automatic print resumes');
