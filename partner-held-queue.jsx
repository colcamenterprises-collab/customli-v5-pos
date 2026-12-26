import React,{useEffect,useState} from 'react';
import {useLocale} from './locale-ui.jsx';
import styles from './partner-held-queue.module.css';
export default function PartnerHeldQueue({request,rows,onRows,disabled,onSelect,money}){
 const {t}=useLocale(),[open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{if(disabled)setOpen(false)},[disabled]);
 const refresh=async()=>{setBusy(true);setError('');try{const r=await request('/partners/intake/checkout');onRows(Array.isArray(r.requests)?r.requests:[])}catch{setError(t('Partner requests unavailable. Try again.'))}finally{setBusy(false)}};
 return <div className={styles.root}><button type="button" className="small-action" disabled={disabled} onClick={()=>{setOpen(true);void refresh()}}>{t('Partner requests')} ({rows.length})</button>
 {open&&<div className="backdrop correction-backdrop"><div className={'receipt correction-modal '+styles.modal} role="dialog" aria-modal="true" aria-label={t('Held partner requests')}><h2>{t('Held partner requests')}</h2><p>{t('Unpaid requests held for review. Only record payment actually received.')}</p>
 {error&&<p role="alert">{error}</p>}{busy&&<p role="status">{t('Loading…')}</p>}{!busy&&!rows.length&&<p>{t('No held partner requests')}</p>}
 <div className={styles.list}>{rows.map(r=><article className={styles.card} key={r.id}><strong>{r.venueName}</strong><span>{r.address}</span><span>{t('Food')}: {money(r.foodMinor)} · {t('Delivery fee')}: {money(r.deliveryFeeMinor)} · {t('Total')}: {money(r.expectedTotalMinor)}</span>
 <ul>{r.items?.map((x,i)=><li key={i}>{x.quantity} × {x.name}</li>)}</ul>{!r.payable&&<p role="status">{r.deliveryFeeMinor>0&&r.feeAccountingEnabled!==true?t('Delivery fee accounting is not configured; settlement blocked.'):t(r.blockedReason||'Settlement blocked; contact the owner.')}</p>}
 <button type="button" className="small-action" disabled={busy||!r.payable} onClick={()=>{onSelect(r);setOpen(false)}}>{t('Load unpaid request')}</button></article>)}</div>
 <div className={styles.actions}><button type="button" className="small-action" disabled={busy} onClick={refresh}>{t('Refresh')}</button><button type="button" className="place" onClick={()=>setOpen(false)}>{t('Close')}</button></div></div></div>}
 </div>
}
