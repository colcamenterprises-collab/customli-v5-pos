import React from 'react';
import {useLocale} from './locale-ui.jsx';
import Select from './select.jsx';
import {closingWastePayload} from './closing-waste-client.mjs';
import styles from './closing-waste.module.css';

export default function ClosingWaste({projection,form,setForm,shiftId,busy,error,refresh}){
 const {t}=useLocale();
 const update=patch=>setForm(previous=>({...previous,...patch,confirmed:false}));
 const change=(i,patch)=>setForm(previous=>({...previous,confirmed:false,entries:previous.entries.map((row,index)=>index===i?{...row,...patch}:row)}));
 const canConfirm=!!closingWastePayload(projection,{...form,confirmed:true},shiftId);
 return <section className={'shift-money-section '+styles.root} aria-label={t('Last-chance wastage')}>
  <h3>{t('Last-chance wastage')}</h3>
  {error&&<p role="alert">{t(error)}</p>}
  {!projection?<p>{t('Wastage evidence not available yet.')}</p>:<>
   <h4>{t('Wastage already recorded this shift')}</h4>
   {projection.recorded.length?<ul className={styles.recorded}>{projection.recorded.map(row=><li key={row.movementId}><strong>{row.name}</strong><span>{row.quantityBase} {row.unitBasis==='recorded'&&row.baseUnit?t(row.baseUnit):t('Unit not verified')} · {row.reason}</span></li>)}</ul>:<p>{t('No wastage recorded yet')}</p>}
   <p>{t('Add only actual wastage not already recorded.')}</p>
   <div className={styles.choices} role="group" aria-label={t('Additional wastage')}>
    <button type="button" className="small-action" aria-pressed={form.decision==='none'} disabled={busy} onClick={()=>update({decision:'none'})}>{t('No additional wastage')}</button>
    <button type="button" className="small-action" aria-pressed={form.decision==='additional'} disabled={busy} onClick={()=>update({decision:'additional',entries:form.entries.length?form.entries:[{itemId:'',quantity:'',reason:''}]})}>{t('Add wastage')}</button>
   </div>
   {form.decision==='additional'&&<>
    {form.entries.map((row,i)=>{const item=projection.items.find(x=>x.itemId===row.itemId);return <div className={styles.line} key={i}>
     <label>{t('Item')}<Select aria-label={t('Item')+' '+(i+1)} value={row.itemId} disabled={busy} onChange={e=>change(i,{itemId:e.target.value})}><option value="">{t('Select item')}</option>{row.itemId&&!item&&<option value={row.itemId}>{row.itemId} · {t('Needs review')}</option>}{projection.items.map(x=><option key={x.itemId} value={x.itemId}>{x.name} · {t(x.baseUnit)}</option>)}</Select></label>
     <label>{t('Quantity')} {item?t(item.baseUnit):''}<input type="text" aria-label={t('Quantity')+' '+(i+1)} inputMode="decimal" value={row.quantity} disabled={busy} onChange={e=>change(i,{quantity:e.target.value})}/></label>
     <label>{t('Reason')}<input aria-label={t('Reason')+' '+(i+1)} maxLength={500} value={row.reason} disabled={busy} onChange={e=>change(i,{reason:e.target.value})}/></label>
     <button type="button" className="small-action" disabled={busy} onClick={()=>update({entries:form.entries.filter((_,i2)=>i!==i2)})}>{t('Remove')}</button>
    </div>})}
    <button type="button" className="small-action" disabled={busy||form.entries.length>=100} onClick={()=>update({entries:[...form.entries,{itemId:'',quantity:'',reason:''}]})}>{t('Add item')}</button>
   </>}
   {form.decision&&!canConfirm&&<p>{t('Check actual quantities, reasons and duplicate entries.')}</p>}
   <label className={styles.confirm}><input type="checkbox" checked={form.confirmed&&canConfirm} disabled={busy||!canConfirm} onChange={e=>setForm(previous=>({...previous,confirmed:e.target.checked}))}/>{t('I confirm no other wastage remains unrecorded.')}</label>
  </>}
  <button type="button" className="small-action" disabled={busy} onClick={refresh}>{t('Refresh recorded wastage')}</button>
 </section>;
}
