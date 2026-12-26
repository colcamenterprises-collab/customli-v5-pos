import React,{useMemo,useState}from 'react';
import {useLocale} from './locale-ui.jsx';
import {X,Minus,Plus} from 'lucide-react';
import './modifier-picker.css';
const baht=n=>new Intl.NumberFormat('en-US',{style:'currency',currency:'THB'}).format(n/100);
export default function ModifierPicker({product,groups,onCancel,onAdd,displayName=(kind,id,name)=>name}){
 const {t}=useLocale();
 const[chosen,setChosen]=useState({}),[notes,setNotes]=useState(''),[error,setError]=useState('');
 const selected=useMemo(()=>groups.flatMap(g=>g.options.filter(o=>chosen[o.id]>0).map(o=>({optionId:o.id,quantity:chosen[o.id],name:o.name,group:g.name,priceMinor:o.price_minor}))),[groups,chosen]);
 const total=product.price+selected.reduce((n,m)=>n+m.priceMinor*m.quantity,0);
 const adjust=(g,o,delta)=>{
  setError('');
  setChosen(prev=>{
   const count=prev[o.id]||0,next=Math.max(0,Math.min(30,count===0&&delta>0?(o.default_quantity||1):count+delta));
   const groupTotal=g.options.reduce((n,item)=>n+(item.id===o.id?next:prev[item.id]||0),0);
   if(!g.max_unlimited&&groupTotal>g.max_select)return prev;
   return {...prev,[o.id]:next};
  });
 };
 const commit=e=>{
  e.preventDefault();
  for(const g of groups){
   const amount=g.options.reduce((n,o)=>n+(chosen[o.id]||0),0);
   if(amount<g.min_select||(!g.max_unlimited&&amount>g.max_select)){setError(g.name+': select '+g.min_select+'–'+g.max_select+' options.');return}
  }
  onAdd({product,auditModifiers:selected.map(({optionId,quantity,name,priceMinor})=>({optionId,quantity,name,priceMinor})),modifiers:selected.map(({optionId,quantity})=>({optionId,quantity})),instructions:notes.trim(),price:total});
 };
 return <div className="modifier-modal-backdrop" onMouseDown={e=>{if(e.currentTarget===e.target)onCancel()}}>
  <section className="modifier-modal" role="dialog" aria-modal="true" aria-label={'Customise '+product.name}>
   <header><div><span className="modifier-kicker">{t("Customise item")}</span><h2>{displayName('product',product.id,product.name)}</h2></div><button type="button" aria-label={t("Close")} className="modifier-close" onClick={onCancel}><X size={19}/></button></header>
   <div className="modifier-modal-content">{groups.map(g=><section key={g.id} className="modifier-group"><div className="modifier-group-title"><strong>{displayName('group',g.id,g.name)}</strong><span>{g.max_unlimited?'Optional':g.min_select===g.max_select?'Choose '+g.min_select:'Choose '+g.min_select+'–'+g.max_select}</span></div>
    {g.options.map(o=><div className="modifier-option" key={o.id}><div><strong>{displayName('option',o.id,o.name)}</strong><span>{o.price_minor?'+ '+baht(o.price_minor):t('Included')}</span></div><div className="modifier-qty"><button type="button" aria-label={'Remove '+o.name} disabled={!chosen[o.id]} onClick={()=>adjust(g,o,-1)}><Minus size={14}/></button><span>{chosen[o.id]||0}</span><button type="button" aria-label={'Add '+o.name} onClick={()=>adjust(g,o,1)} disabled={(chosen[o.id]||0)>=30||(!g.max_unlimited&&g.options.reduce((n,opt)=>n+(chosen[opt.id]||0),0)+((chosen[o.id]||0)?1:(o.default_quantity||1))>g.max_select)}><Plus size={14}/></button></div></div>)}
   </section>)}<label className="modifier-notes">{t("Preparation instructions")}<textarea rows={2} maxLength={500} placeholder={t("Optional")} value={notes} onChange={e=>setNotes(e.target.value)}/></label>{error&&<div className="modifier-error" role="alert">{error}</div>}</div>
   <footer><div><span>{t("Item price")}</span><strong>{baht(total)}</strong></div><button type="button" onClick={commit}>{t("Add to cart")}</button></footer>
  </section>
 </div>
}
