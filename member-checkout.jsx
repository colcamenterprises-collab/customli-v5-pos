import React,{useEffect,useRef,useState} from 'react';
import {useLocale} from './locale-ui.jsx';
import styles from './member-checkout.module.css';
import Select from './select.jsx';
export function memberDiscount(subtotal,offer){
 if(!offer||!Number.isSafeInteger(subtotal)||subtotal<0||!Number.isSafeInteger(offer.value)||offer.value<0)return 0;
 if(offer.type==='percent'&&offer.value<=10000)return Math.round(subtotal*offer.value/10000);
 return offer.type==='fixed'?Math.min(subtotal,offer.value):0;
}
export default function MemberCheckout({request,member,offers,offer,disabled,canOffer,onMember,onOffer,onClear,money}){
 const {t}=useLocale(), field=useRef(null), sequence=useRef(0), [open,setOpen]=useState(false),[query,setQuery]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 useEffect(()=>()=>{sequence.current++},[]);
 useEffect(()=>{if(open)field.current?.focus()},[open]);
 useEffect(()=>{if(disabled){sequence.current++;setOpen(false);setQuery('');setBusy(false);setError('')}},[disabled]);
 const close=()=>{sequence.current++;setOpen(false);setQuery('');setError('');setBusy(false)};
 const lookup=async e=>{e.preventDefault();e.stopPropagation();if(busy||disabled||!query.trim())return;const id=++sequence.current;setBusy(true);setError('');
 try{const r=await request('/membership/lookup','POST',{query:query.trim()});if(id!==sequence.current)return;if(!r.member?.id||r.member.active===false){setError(t('Member not found or inactive.'));return}onMember(r.member,Array.isArray(r.offers)?r.offers:[]);close();}
 catch{if(id===sequence.current)setError(t('Member lookup unavailable. Try again.'))}
 finally{if(id===sequence.current)setBusy(false)}};
 return <section className={styles.root} aria-label={t('Membership')}>
 {member?<><div className={styles.header}><span>{t('Member')}: <strong>{member.firstName}</strong></span><button type="button" disabled={disabled} onClick={()=>{onClear();close()}}>{t('Remove member')}</button></div>
 {offers.length>0&&<label className={styles.field}>{t('Member offer')}<Select aria-label={t('Member offer')} disabled={disabled||!canOffer} value={offer?.id||''} onChange={e=>onOffer(offers.find(o=>o.id===e.target.value)||null)}><option value="">{t('No member offer')}</option>{offers.map(o=><option key={o.id} value={o.id}>{o.name} · {o.type==='percent'?o.value/100+'%':money(o.value)}</option>)}</Select></label>}
 {!canOffer&&<p className={styles.hint}>{t('Remove the other discount before selecting a member offer.')}</p>}</>:
 <button type="button" disabled={disabled} onClick={()=>{setOpen(true);setError('')}}>{t('Add member')}</button>}
 {open&&<div className="backdrop correction-backdrop"><div className={'receipt correction-modal '+styles.modal} role="dialog" aria-modal="true" aria-label={t('Find member')}>
 <h2>{t('Find member')}</h2><form onSubmit={lookup}><label className={styles.field}>{t('Scan card or enter mobile, email or member code')}<input ref={field} aria-label={t('Member code, mobile or email')} value={query} onChange={e=>setQuery(e.target.value)} maxLength={256} autoComplete="off" spellCheck={false} onKeyDown={e=>{if(e.key==='Escape')close()}}/></label>
 {error&&<p role="alert">{error}</p>}<div className={styles.actions}><button className="place" type="submit" disabled={busy||!query.trim()}>{t(busy?'Searching…':'Find member')}</button><button className="small-action" type="button" onClick={close}>{t('Cancel')}</button></div></form></div></div>}
 </section>
}
