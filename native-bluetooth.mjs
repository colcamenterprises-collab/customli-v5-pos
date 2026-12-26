import {createNativePrintQueue,nativePrintScope} from './native-print-queue.mjs';
let queue;
const printQueue=()=>queue||=createNativePrintQueue();
const requirePrintScope=scope=>{if(nativePrintScope()!==scope)throw Error('Print session changed. Check the original receipt before retrying.')};
export const nativePrintJobs=()=>printQueue().jobs();
// Android Classic Bluetooth ESC/POS is available only inside the native Customli V5 POS app.
// The browser cannot use Bluetooth RFCOMM. Never replace the device API with a fake print queue.
const plugin=()=>{const cap=typeof window!=='undefined'?window.Capacitor:null;return cap?.isNativePlatform?.()&&cap?.Plugins?.ThermalPrinter||null};
export function bluetoothAvailable(){return Boolean(plugin())}
const testEnvironment=()=>String(import.meta.env?.VITE_API_BASE||'').includes('/v5-test/');
const currentToken=()=>{try{return sessionStorage.getItem('customli-platform-session')||sessionStorage.getItem(testEnvironment()?'v5_test_token':'v5_token')||''}catch{return ''}};
const deviceProof=()=>{try{return {deviceToken:sessionStorage.getItem('customli-device-token')||'',locationId:sessionStorage.getItem('customli-location-id')||'',installationId:sessionStorage.getItem('customli-installation-id')||''}}catch{return {}}};
const securePrintRaw=payload=>plugin().printRaw({base64:payload.base64,printPermit:payload.printPermit,token:currentToken(),test:testEnvironment(),...deviceProof()});
// Only immediate successful saved events call this; print/reprint paths never do.
// A shared printer lock prevents automatic receipts from swapping Bluetooth sockets.
export async function openAuthorizedDrawer(authorization,authToken,printer=readPrinter()){
 if(!authorization?.commandId)return {commandStatus:'not_authorized',physicalMovement:'unknown'};
 if(!plugin()||!printer||!authToken)throw Error('Connect the registered POS printer; drawer command was not sent.');
 const scope=nativePrintScope();
 return printQueue().exclusive(async()=>{
  requirePrintScope(scope);
  if(Date.parse(authorization.expiresAt)<=Date.now())throw Error('Drawer authorization expired; do not repeat the payment.');
  try{
   await plugin().connect({address:printer.address});requirePrintScope(scope);
   if(currentToken()!==authToken)throw Error('POS session changed; drawer was not authorized.');
   const result=await plugin().openAuthorizedDrawer({commandId:authorization.commandId,token:authToken,test:testEnvironment(),...deviceProof()});
   if(result?.commandStatus!=='bytes_sent')throw Error('Drawer command uncertain; do not repeat it.');
   return {commandStatus:'bytes_sent',physicalMovement:'unknown'};
  }finally{await plugin().disconnect().catch(()=>{})}
 });
}
const legacyPrinterKey=()=>{try{const id=sessionStorage.getItem('customli-device-id'),loc=sessionStorage.getItem('customli-location-id');return 'customli.v5.bluetooth.printer'+(id&&loc?'.'+id+'@'+loc:'')}catch{return 'customli.v5.bluetooth.printer'}};
const printerKey=()=>{try{const id=sessionStorage.getItem('customli-installation-id'),loc=sessionStorage.getItem('customli-location-id');return id&&loc?'customli.v5.bluetooth.printer.tablet.'+id+'@'+loc:legacyPrinterKey()}catch{return legacyPrinterKey()}};
export const readPrinter=()=>{try{
 const key=printerKey(),old=legacyPrinterKey();
 const value=JSON.parse(localStorage.getItem(key)||localStorage.getItem(old)||'null');
 if(!value?.address)return null;
 if(key!==old&&!localStorage.getItem(key))localStorage.setItem(key,JSON.stringify(value));
 return value;
}catch{return null}};
export const syncPrinter=(request,printer)=>request('/print/native-printer','POST',{name:printer.name,width:printer.width});
export function savePrinter(printer){if(!printer?.address||!/^[A-F0-9:]{17}$/i.test(printer.address)||![58,80].includes(printer.width))throw Error('Choose a Bluetooth printer and 58 or 80 mm paper.');const safe={address:printer.address.toUpperCase(),name:String(printer.name||'Bluetooth printer').slice(0,90),width:printer.width};localStorage.setItem(printerKey(),JSON.stringify(safe));return safe}
export async function scanPrinters(){if(!plugin())throw Error('Open Customli V5 POS Android app to find Bluetooth printers.');const r=await (plugin().scanPrinters?plugin().scanPrinters():plugin().listPrinters());return r.printers||[]}
export async function pairPrinter(address){if(!plugin())throw Error('Open Customli V5 POS Android app to pair printers.');if(!plugin().pairPrinter)throw Error('The V5 Android app needs an update to pair new devices.');return plugin().pairPrinter({address})}
export async function listPairedPrinters(){if(!plugin())return [];return (await plugin().listPrinters()).printers||[]}
export async function sendTestPrint(printer=readPrinter(),request){
 if(!plugin())throw Error('Bluetooth printing requires the Customli V5 Android app.');
 if(!printer)throw Error('Find and connect a Bluetooth printer first.');
 const scope=nativePrintScope();const payload=request?await request('/print/native-test','POST',{paperWidth:printer.width,purpose:'customer'}):null;
 requirePrintScope(scope);return printQueue().run({receiptId:'test',printer,purpose:'test'},async()=>{
  try{
   await plugin().connect({address:printer.address});requirePrintScope(scope);
   if(payload){if(payload.format!=='escpos'||!payload.base64)throw Error('Test receipt could not be prepared');await securePrintRaw(payload);}
   else await plugin().printTest();
  }finally{await plugin().disconnect().catch(()=>{})}
 });
}
export async function printPaidReceipt(request,receipt,printer=readPrinter(),purpose='customer'){
 if(!plugin())throw Error('Bluetooth printing requires the Customli V5 Android app.');
 if(!printer)throw Error('Connect a Bluetooth printer first.');
 if(!receipt?.id)throw Error('Choose a saved paid receipt.');
 // Server renders exactly the saved Receipt Studio raster; no second text-only receipt layout.
 const scope=nativePrintScope();const payload=await request('/print/native-receipt','POST',{orderId:receipt.id,paperWidth:printer.width,purpose});
 requirePrintScope(scope);if(payload.format!=='escpos'||!payload.base64)throw Error('The receipt could not be prepared.');
 const result=await printQueue().run({receiptId:receipt.id,receiptNumber:payload.receiptNumber,printer,purpose},async()=>{
  try{await plugin().connect({address:printer.address});requirePrintScope(scope);await securePrintRaw(payload)}finally{await plugin().disconnect().catch(()=>{})}
 });
 return {...result,receiptNumber:payload.receiptNumber};
}

let draining=false;
export async function drainAutomaticPrints(request){
 if(draining||!plugin()||!readPrinter())return;
 draining=true;
 try{
  const printer=readPrinter(),scope=nativePrintScope();
  for(let count=0;count<6;count++){
   if(nativePrintScope()!==scope)return;
   let job;
   try{
    await printQueue().reserve(async()=>{
     requirePrintScope(scope);const claimed=await request('/print/native-jobs','POST',{action:'claim',paperWidth:printer.width});
     job=claimed.job;requirePrintScope(scope);if(!job)return null;
     return {
      meta:{receiptId:job.orderId,receiptNumber:job.receiptNumber,printer,purpose:job.purpose},
      send:async()=>{
       try{await plugin().connect({address:printer.address});requirePrintScope(scope);await securePrintRaw(job)}
       finally{await plugin().disconnect().catch(()=>{})}
      }
     };
    });
   }catch(error){
    if(job&&nativePrintScope()===scope)await request('/print/native-jobs','POST',{action:'complete',id:job.id,lease:job.lease,status:'uncertain'}).catch(()=>{});
    throw error;
   }
   if(!job||nativePrintScope()!==scope)return;
   await request('/print/native-jobs','POST',{action:'complete',id:job.id,lease:job.lease,status:'sent'});
  }
 }finally{draining=false}
}
