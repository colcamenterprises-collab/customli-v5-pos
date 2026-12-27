export const emptyClosingWaste=()=>({decision:'',entries:[],confirmed:false});
export function closingWastePayload(projection,form,shiftId){
 if(projection?.enabled!==true||projection.shiftId!==shiftId||typeof projection.fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(projection.fingerprint)||!form?.confirmed)return null;
 if(form.decision==='none')return {fingerprint:projection.fingerprint,decision:'none',entries:[]};
 if(form.decision!=='additional'||!Array.isArray(form.entries)||!form.entries.length||form.entries.length>100)return null;
 const entries=[],seen=new Set();
 for(const row of form.entries){
  const item=projection.items.find(x=>x.itemId===row.itemId);
  const raw=String(row.quantity??'').trim().replace(/[๐-๙]/g,d=>String(d.charCodeAt(0)-0x0e50));
  const reason=String(row.reason??'').trim();
  if(!item||!['each','g','ml'].includes(item.baseUnit)||!row.itemId||row.itemId.length>200||!/^\d+(?:\.\d{1,6})?$/.test(raw)||!reason||reason.length>500)return null;
  const quantity=Number(raw),unit=item.baseUnit;
  if(!Number.isFinite(quantity)||quantity<=0||quantity>1e9||unit==='each'&&!Number.isSafeInteger(quantity))return null;
  const identity=JSON.stringify([row.itemId,quantity,reason.toLowerCase()]);
  if(seen.has(identity)||projection.recorded.some(r=>r.itemId===row.itemId&&r.quantityBase===quantity&&String(r.reason||'').trim().toLowerCase()===reason.toLowerCase()))return null;
  seen.add(identity);entries.push({itemId:row.itemId,quantity,unit,reason});
 }
 return {fingerprint:projection.fingerprint,decision:'additional',entries};
}
export function closingWasteProjection(value,shiftId){
 if(value?.enabled!==true||value.shiftId!==shiftId||typeof value.fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(value.fingerprint)||!Array.isArray(value.items)||!Array.isArray(value.recorded))throw Error('Wastage evidence could not load.');
 return value;
}
