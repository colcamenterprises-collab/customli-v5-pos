import React,{useState} from 'react';

export default function PendingPayments({rows,onClose,onResolve}){
 const[reason,setReason]=useState(''),[disposition,setDisposition]=useState(''),[selected,setSelected]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 return <><h2>Saved payments</h2>
  {!rows.length?<p>All saved payments are synchronized.</p>:rows.map(row=><section key={row.id}>
   <p><strong>{new Intl.NumberFormat('en-GB',{style:'currency',currency:'THB'}).format((row.body.expectedTotalMinor||0)/100)}</strong> · {row.body.paymentMethod} · {new Date(row.createdAt).toLocaleString('en-GB',{timeZone:'Asia/Bangkok'})}</p>
   <p>{row.state==='needs_attention'?row.message:'Waiting to reconnect and synchronize.'}</p>
   <button className="small-action" disabled={busy} onClick={()=>{setSelected(row);setReason('');setDisposition('');setError('')}}>Review with manager</button>
  </section>)}
  {selected&&<>
   <p>Check what happened before resolving. If there is no receipt, this records your decision only. It won’t charge, refund or record another sale.</p>
   <label>Payment outcome<select value={disposition} onChange={e=>setDisposition(e.target.value)}><option value="">Choose outcome</option><option value="not_collected">No payment was collected</option><option value="reconciled_separately">Collected payment was reconciled separately</option></select></label>
   <label>Reason or reconciliation reference<input value={reason} onChange={e=>setReason(e.target.value)} maxLength={200}/></label>
   <button className="small-action" disabled={busy||!reason.trim()||!disposition} onClick={async()=>{setBusy(true);try{await onResolve(selected,reason,disposition);setSelected(null)}catch(e){setError(e.message)}finally{setBusy(false)}}}>Check and resolve</button>
  </>}
  {error&&<p role="alert">{error}</p>}
  <div className="correction-actions"><button className="place" disabled={busy} onClick={onClose}>Done</button></div>
 </>;
}
