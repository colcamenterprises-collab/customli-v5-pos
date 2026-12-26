import React,{useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {useLocale} from './locale-ui.jsx';
import styles from './cleared-tickets.module.css';
const money=n=>n===null?'—':new Intl.NumberFormat('en-TH',{style:'currency',currency:'THB'}).format(n/100);
const date=v=>new Date(v).toLocaleString('en-GB',{timeZone:'Asia/Bangkok',dateStyle:'short',timeStyle:'medium'});
export default function ClearedTickets({request,onClose}){
 const {t}=useLocale(),dialog=useRef(null);
 const [shift,setShift]=useState(''),[shifts,setShifts]=useState([]),[offset,setOffset]=useState(0),[data,setData]=useState(null),[error,setError]=useState(''),[revision,setRevision]=useState(0);
 useEffect(()=>{dialog.current.showModal();request('/reports?type=shifts&period=month').then(r=>setShifts(r.data||[])).catch(()=>{});},[]);
 useEffect(()=>{let live=true;setData(null);setError('');request('/cleared-tickets?'+new URLSearchParams({limit:50,offset,...(shift?{shiftId:shift}:{})})).then(r=>{if(live)setData(r)}).catch(e=>{if(live)setError(e.message)});return()=>{live=false}},[shift,offset,revision]);
 return createPortal(<dialog ref={dialog} className={styles.dialog} aria-label={t('Cleared unpaid tickets')} onCancel={onClose}>
 <header><h2>{t('Cleared unpaid tickets')}</h2><button type="button" onClick={onClose}>{t('Close')}</button></header>
 <div className={styles.controls}><label>{t('Shift')}<select aria-label={t('Audit shift')} value={shift} onChange={e=>{setShift(e.target.value);setOffset(0)}}><option value="">{t('All shifts')}</option>{shifts.map(s=><option key={s.id} value={s.id}>{date(s.opened_at)} · {s.id.slice(0,8)}</option>)}</select></label><button type="button" onClick={()=>setRevision(n=>n+1)}>{t('Refresh')}</button></div>
 <p>{t('Clear All selections only. These are review flags, not confirmed losses.')} · Asia/Bangkok</p>
 {error?<p role="alert">{error}</p>:!data?<p role="status">{t('Loading…')}</p>:<>
 <p className={styles.summary}>{t('Tickets')}: <strong>{data.count}</strong> · {t('Ticket value')}: <strong>{money(data.totalMinor)}</strong>{data.unpricedCount>0&&<> · {t('Unpriced tickets')}: {data.unpricedCount}</>}</p>
 {data.rows.length===0?<p>{t('No cleared tickets.')}</p>:data.rows.map(r=><details key={r.id} className={styles.ticket}><summary><span>{date(r.created_at)} · {r.actor_name}</span><strong>{money(r.total_minor)}</strong></summary>
 <dl><dt>{t('Ticket')}</dt><dd>{r.ticket_id}</dd><dt>{t('Shift')}</dt><dd>{r.shift_id||t('No open shift')}</dd><dt>{t('Device')}</dt><dd>{r.device_id||t('Browser reference')+': '+r.client_device_id}</dd><dt>{t('Channel')}</dt><dd>{r.snapshot.channelId}</dd></dl>
 <ul>{r.snapshot.items.map((x,i)=><li key={i}><strong>{x.quantity} × {x.name}</strong> · {money(x.unitPriceMinor)} {t('each')}{x.modifiers.map((m,j)=><div key={j}>{m.quantity} × {m.name||m.optionId}</div>)}{x.instructions&&<div>{x.instructions}</div>}{x.itemDiscountMinor!==0&&<div>{t('Item discount')}: {money(x.itemDiscountMinor)}</div>}</li>)}</ul>
 <p>{t('Subtotal')}: {money(r.snapshot.subtotalMinor)} · {t('Discount')}: {money(r.snapshot.discountMinor)} {r.snapshot.discountLabel}</p>
 </details>)}
 <div className={styles.controls}><button type="button" disabled={offset===0} onClick={()=>setOffset(n=>Math.max(0,n-50))}>{t('Previous')}</button><span>{data.count===0?0:offset+1}–{Math.min(offset+data.rows.length,data.count)} / {data.count}</span><button type="button" disabled={offset+data.rows.length>=data.count} onClick={()=>setOffset(n=>n+50)}>{t('Next')}</button></div>
 </>}
 </dialog>,document.body);
}
