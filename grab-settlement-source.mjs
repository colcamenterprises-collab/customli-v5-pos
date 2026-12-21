import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
const FILE='grab-settlement-v1.json', MAX=8*1024*1024, ROWS=20000;
const obj=x=>x!==null && typeof x==='object' && !Array.isArray(x);
const token=x=>typeof x==='string' && x.length>0 && x.length<=128 && x===x.trim() && !/[\x00-\x1f\x7f]/.test(x);
const currencyOk=x=>typeof x==='string' && /^[A-Z]{3}$/.test(x);
const day=x=>typeof x==='string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0,10)===x;
const amount=x=>Number.isSafeInteger(x);
const components=['grossMinor','merchantDiscountMinor','refundMinor','partnerCreditMinor','feesMinor','feeTaxMinor'];

export function validateGrabSettlementEnvelope(envelope,scope){
 if(!obj(envelope)||envelope.schemaVersion!==1||envelope.provider!=='grab'||!token(envelope.tenantId)
   ||!token(envelope.locationId)||!currencyOk(envelope.currency)||!Array.isArray(envelope.rows)||envelope.rows.length>ROWS) throw new TypeError('Invalid settlement envelope');
 if(envelope.tenantId!==scope.tenantId||envelope.locationId!==scope.locationId||envelope.currency!==scope.currency) throw new TypeError('Settlement scope mismatch');
 const {tenantId,locationId,currency}=scope, seen=new Set();
 return envelope.rows.map(row=>{
   if(!obj(row)||!token(row.id)||seen.has(row.id)||row.tenantId!==tenantId||row.locationId!==locationId||row.currency!==currency
      ||!['order','payout','adjustment'].includes(row.type)) throw new TypeError('Invalid settlement row');
   seen.add(row.id);
   const base={tenantId,locationId,currency,id:row.id,type:row.type};
   if(row.type==='order'){
     if(!token(row.reference)||!['stable','short'].includes(row.referenceKind)||!day(row.serviceDate)
        ||!components.every(k=>amount(row[k])&&row[k]>=0)||!amount(row.netMinor)) throw new TypeError('Invalid settlement order');
     const [g,d,r,c,f,t]=components.map(k=>BigInt(row[k]));
     if(g-d-r+c-f-t!==BigInt(row.netMinor)) throw new TypeError('Invalid settlement order balance');
     return Object.freeze({...base,reference:row.reference,referenceKind:row.referenceKind,serviceDate:row.serviceDate,
       netMinor:row.netMinor,...Object.fromEntries(components.map(k=>[k,row[k]]))});
   }
   if(!day(row.postedDate)||!amount(row.amountMinor)||(row.reference!=null&&!token(row.reference))) throw new TypeError('Invalid settlement posting');
   return Object.freeze({...base,postedDate:row.postedDate,amountMinor:row.amountMinor,reference:row.reference??null});
 });
}

export function createGrabSettlementReader({dir,scope}){
 const expected=Object.freeze({tenantId:scope?.tenantId,locationId:scope?.locationId,currency:scope?.currency||'THB'});
 const file=join(dir,FILE);
 let cache;
 const result=(status,financeRows=[])=>({status,financeRows});
 return ({tenantId,locationId,currency='THB',postingFrom,postingTo}={})=>{
   if(!token(expected.tenantId)||!token(expected.locationId)||tenantId!==expected.tenantId
     ||locationId!==expected.locationId||currency!==expected.currency) return result('not_configured');
   if(!day(postingFrom)||!day(postingTo)||postingFrom>postingTo) throw new TypeError('Invalid settlement posting window');
   let fd;
   try{
     // Do not follow symlinks or block on special files. Only a restricted file is trusted.
     fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
     const st=fstatSync(fd), signature=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':');
     if(!st.isFile()||st.nlink!==1||(st.mode&0o077)!==0||st.size<2||st.size>MAX) return result('unavailable');
     const key=signature(st);
     if(cache?.key!==key){
       const b=Buffer.alloc(st.size);let n=0;
       while(n<b.length){const read=readSync(fd,b,n,b.length-n,n);if(!read)break;n+=read;}
       if(n!==b.length||signature(fstatSync(fd))!==key) return result('unavailable');
       cache={key,rows:validateGrabSettlementEnvelope(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b)),expected)};
     }
     return result('ready',cache.rows.filter(r=>r.type==='order'||r.postedDate>=postingFrom&&r.postedDate<=postingTo));
   }catch(err){
     return result(fd===undefined&&err.code==='ENOENT'?'not_configured':'unavailable');
   }finally{if(fd!==undefined)closeSync(fd);}
 };
}
