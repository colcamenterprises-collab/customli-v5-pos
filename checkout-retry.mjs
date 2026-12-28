// Only idempotent order checkout may replay this way; never retry arbitrary writes.
const RETRYABLE=new Set([429,500,502,503,504]);
export const isCheckoutTransient=e=>!e?.status||RETRYABLE.has(e.status);
export function readRetryAfter(value,now=Date.now()){
 if(typeof value!=='string'||!value.trim())return undefined;
 const v=value.trim();if(/^\d+$/.test(v)){const n=Number(v)*1000;return Number.isSafeInteger(n)?n:Number.MAX_SAFE_INTEGER;}
 const time=Date.parse(v);return Number.isFinite(time)?Math.max(0,time-now):undefined;
}
export async function retryOrder(send,body,{sameContext=()=>true,wait=ms=>new Promise(r=>setTimeout(r,ms)),maxWaitMs=5000,maxAttempts=3}={}){
 if(typeof body?.idempotencyKey!=='string'||!body.idempotencyKey||typeof body.expectedShiftId!=='string'||!body.expectedShiftId)throw Error('The saved payment requires its original order and shift identity.');
 const payload=JSON.stringify(body);let remaining=maxWaitMs;
 for(let attempt=0;attempt<maxAttempts;attempt++){
  if(!sameContext())throw Object.assign(Error('Payment recovery stopped because the account or device changed. Review the original saved payment.'),{status:409});
  try{return await send(JSON.parse(payload))}catch(e){
   if(!isCheckoutTransient(e)||attempt+1>=maxAttempts)throw e;
   const delay=Math.max(250*(2**attempt),Number.isFinite(e.retryAfterMs)?e.retryAfterMs:0);
   if(delay>remaining)throw e;
   remaining-=delay;await wait(delay);
  }
 }
}
