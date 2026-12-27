import React,{useEffect,useRef,useState} from 'react';
import {useLocale} from './locale-ui.jsx';
const denominations=[100000,50000,10000,5000,2000,1000,500,200,100,50,25];
export const emptyFraudClose=()=>({denominations:Object.fromEntries(denominations.map(x=>[x,0])),cashBanked:'',cashRetained:''});
const amountMinor=v=>Math.round(Number(v)*100);
export const countedMinor=form=>denominations.reduce((sum,d)=>sum+d*(Number(form.denominations[d])||0),0);
export function closePayload(form,requestId,shiftId){return {requestId,shiftId,denominations:form.denominations,cashBankedMinor:amountMinor(form.cashBanked),cashRetainedMinor:amountMinor(form.cashRetained),closingCash:countedMinor(form)/100,movements:[]}}
const th={
 'Cash denominations':'จำนวนธนบัตรและเหรียญ','Count':'จำนวน','Cash banked (THB)':'เงินนำฝาก (บาท)','Cash retained (THB)':'เงินเก็บไว้ (บาท)','Record cash movement':'บันทึกเงินเข้าออก','Cash movement controls':'การควบคุมเงินเข้าออก','Allow staff cash movements':'อนุญาตให้พนักงานบันทึกเงินเข้าออก','Staff limit (THB)':'วงเงินพนักงาน (บาท)','Receipt required for Money In':'ต้องแนบใบเสร็จรับเงินเข้า','Save settings':'บันทึกการตั้งค่า','Recorded. Review drawer status before continuing.':'บันทึกแล้ว ตรวจสอบสถานะลิ้นชักเงินสดก่อนดำเนินการต่อ','Cash movement saved.':'บันทึกเงินเข้าออกแล้ว','Retry the same request before leaving.':'ลองส่งรายการเดิมอีกครั้งก่อนออก','Attach receipt photograph':'แนบรูปใบเสร็จ','Receipt attached':'แนบใบเสร็จแล้ว','Movement pending confirmation':'รอการยืนยันรายการ','Payment method':'วิธีชำระเงิน','Cash movement settings saved.':'บันทึกการตั้งค่าเงินเข้าออกแล้ว'
};
function useText(){const {t,language}=useLocale();return s=>language==='th'&&th[s]?th[s]:t(s)}
export function FraudCloseFields({form,setForm}){
 const t=useText(),counted=countedMinor(form)/100;
 return <section className="shift-money-section"><h3>{t('Cash denominations')}</h3><div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(105px,1fr))',gap:8}}>{denominations.map(d=><label key={d}>{d/100} ฿ {t('Count')}<input aria-label={d/100+' THB '+t('Count')} type="number" min="0" max="100000" step="1" inputMode="numeric" required value={form.denominations[d]} onChange={e=>setForm(prev=>({...prev,denominations:{...prev.denominations,[d]:e.target.value===''?'':Number(e.target.value)}}))}/></label>)}</div><p>{t('Cash counted in register (THB)')}: <strong>{counted.toFixed(2)}</strong></p><label>{t('Cash banked (THB)')}<input type="number" min="0" step="0.01" value={form.cashBanked} required onChange={e=>setForm(prev=>({...prev,cashBanked:e.target.value}))}/></label><label>{t('Cash retained (THB)')}<input type="number" min="0" step="0.01" value={form.cashRetained} required onChange={e=>setForm(prev=>({...prev,cashRetained:e.target.value}))}/></label></section>
}
async function photograph(file){
 if(!file?.type?.startsWith('image/'))throw Error('Select an image');
 const img=await createImageBitmap(file),scale=Math.min(1,900/Math.max(img.width,img.height));
 try{const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(img.width*scale));canvas.height=Math.max(1,Math.round(img.height*scale));canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
 for(let q=.72;q>=.22;q-=.1){const value=canvas.toDataURL('image/jpeg',q);if(value.length<450000)return value}
 throw Error('Image too large; retake at lower resolution')}finally{img.close()}
}
export function FraudMoneyMovement({shift,request,onDrawer,onClose,toast}){
 const t=useText(),[direction,setDirection]=useState('out'),[amount,setAmount]=useState(''),[reason,setReason]=useState(''),[place,setPlace]=useState(''),[photo,setPhoto]=useState(null),[pending,setPending]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const frozen=useRef(null),running=useRef(false),identity=useRef(crypto.randomUUID());
 const submit=async e=>{e.preventDefault();if(running.current)return;running.current=true;setBusy(true);setError('');
 try{
  if(!frozen.current){frozen.current={requestId:identity.current,shiftId:shift.id,direction,amountMinor:amountMinor(amount),reason,place,...(photo?{receiptPhoto:photo}:{})};setPending(true)}
  const r=await request('/shift/cash-movements','POST',frozen.current);
  if(!r?.id)throw Error('Movement was not confirmed');
  let message=t('Cash movement saved.');
  if(r.drawerAuthorization){try{const result=await onDrawer(r.drawerAuthorization);if(result?.commandStatus!=='bytes_sent')message=t('Recorded. Review drawer status before continuing.')}catch{message=t('Recorded. Review drawer status before continuing.')}}
  else message=t('Recorded. Review drawer status before continuing.');
  toast(message);setPending(false);onClose();
 }catch(err){setError(err.message);if(err.status&&err.status>=400&&err.status<500&&err.status!==409){frozen.current=null;setPending(false);identity.current=crypto.randomUUID()}}
 finally{running.current=false;setBusy(false)}
 };
 return <><h2>{t('Record cash movement')}</h2><form onSubmit={submit}><fieldset disabled={pending||busy}><label>{t('Money In')} / {t('Money Out')}<select value={direction} onChange={e=>setDirection(e.target.value)}><option value="in">{t('Money In')}</option><option value="out">{t('Money Out')}</option></select></label><label>{t('Amount (THB)')}<input value={amount} required min=".01" step=".01" type="number" onChange={e=>setAmount(e.target.value)}/></label><label>{t('Source / reason')}<input value={reason} required maxLength={200} onChange={e=>setReason(e.target.value)}/></label><label>{t('Where')}<input value={place} required maxLength={200} onChange={e=>setPlace(e.target.value)}/></label><label>{t('Attach receipt photograph')}<input type="file" accept="image/*" capture="environment" onChange={async e=>{try{setPhoto(await photograph(e.target.files[0]))}catch(err){setError(err.message)}}}/>{photo&&<span>{t('Receipt attached')}</span>}</label></fieldset>{error&&<p role="alert">{error}</p>}{pending&&<p>{t('Retry the same request before leaving.')}</p>}<div className="shift-close-actions"><button type="button" className="small-action" disabled={pending||busy} onClick={onClose}>{t('Cancel')}</button><button className="place" disabled={busy}>{t(pending?'Retry':'Submit')}</button></div></form></>
}
export function FraudFinanceSettings({request,onClose,toast}){
 const t=useText(),[form,setForm]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 useEffect(()=>{let live=true;request('/fraud-finance/policy').then(r=>live&&setForm(r)).catch(e=>live&&setError(e.message));return()=>{live=false}},[]);
 const save=async e=>{e.preventDefault();setBusy(true);try{await request('/fraud-finance/policy','PATCH',{...form,requestId:crypto.randomUUID()});toast(t('Cash movement settings saved.'));onClose()}catch(err){setError(err.message)}finally{setBusy(false)}};
 return <><h2>{t('Cash movement controls')}</h2>{error&&<p role="alert">{error}</p>}{form&&<form onSubmit={save}><label><input type="checkbox" checked={form.staffCashMovements} onChange={e=>setForm({...form,staffCashMovements:e.target.checked})}/>{t('Allow staff cash movements')}</label><label>{t('Staff limit (THB)')}<input type="number" min="0" step=".01" required value={form.approvalThresholdMinor/100} onChange={e=>setForm({...form,approvalThresholdMinor:amountMinor(e.target.value)})}/></label><label><input type="checkbox" checked={form.requireMoneyInPhoto} onChange={e=>setForm({...form,requireMoneyInPhoto:e.target.checked})}/>{t('Receipt required for Money In')}</label><button className="place" disabled={busy}>{t('Save settings')}</button></form>}<button className="small-action" type="button" onClick={onClose}>{t('Cancel')}</button></>
}

// Use only on active scoped finance requests. This is a location-verified
// account installation reference, not proof of registered physical hardware.
let volatileBrowserReference;
export function fraudFinanceHeaders(path,location){
 if(!location||!['/orders','/shift/open','/shift/close','/shift/closing-waste','/shift/cash-movements','/payment-corrections','/fraud-finance/policy'].includes(path.startsWith('/shift/closing-waste?')?'/shift/closing-waste':path))return {};
 let ref;
 try{
  const nativeLocation=sessionStorage.getItem('customli-location-id'),installation=sessionStorage.getItem('customli-installation-id');
  if(nativeLocation===location&&/^[A-Za-z0-9-]{16,80}$/.test(installation||''))ref=installation;
  if(!ref){const k='customli-pos-audit-browser';ref=localStorage.getItem(k);if(!/^[a-f0-9-]{36}$/i.test(ref||'')){ref=crypto.randomUUID();localStorage.setItem(k,ref)}}
 }catch{volatileBrowserReference||=crypto.randomUUID();ref=volatileBrowserReference}
 return {'X-Customli-Location':location,'X-Customli-Installation':ref,'X-Customli-Mode':'POS'};
}
