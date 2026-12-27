// Durable, per-account cart journal. Positive additions may wait for native
// reconnect; destructive changes require a confirmed, immutable server record.
export function createDurableTicketJournal({request,storage,key,makeId=()=>crypto.randomUUID(),now=()=>new Date().toISOString(),onCommitted=()=>{}}){
 const empty=()=>({version:0,draft:null,pending:[],lastRequest:null,ticketId:null});
 const read=()=>{const raw=storage.getItem(key);if(!raw)return empty();const r=JSON.parse(raw);if(!Number.isSafeInteger(r.version)||!Array.isArray(r.pending)||r.pending.length>200)throw Error('Ticket recovery storage is invalid');return r;};
 let data=read(),flushing=null;
 function save(next){
  if(read().version!==data.version)throw Error('Ticket changed in another POS tab. Reload to recover.');
  const value={...next,version:data.version+1};
  storage.setItem(key,JSON.stringify(value));data=value;
 }
 function queued(action,snapshot,draft,destructive=false,reason=null,path='/ticket-journal',extra={}){
  if(data.pending.length>=200)throw Error('Too many unsynchronized ticket changes. Reconnect.');
  if(data.pending.some(x=>x.destructive))throw Error('Previous ticket change is awaiting confirmation. Retry it first.');
  const requestId=makeId(),deviceTimestamp=now();
  const previousRequestId=data.ticketId===snapshot.ticketId?data.lastRequest:null;
  const body=path==='/cleared-tickets'?{requestId,snapshot,previousRequestId}:{requestId,action,snapshot,reason,deviceTimestamp,previousRequestId,allowLate:action==='checkpoint'&&!destructive};
  const entry={path,body,draft,destructive,...extra};
  save({...data,pending:[...data.pending,entry],ticketId:snapshot.ticketId,lastRequest:requestId,...(!destructive?{draft}:{})});
  return entry;
 }
 const flush=async()=>{
  if(flushing)return flushing;
  const work=async()=>{
   while(data.pending.length){
    const x=data.pending[0];
    const response=await request(x.path,'POST',x.body);
    if(response?.recorded!==true||typeof response.id!=='string')throw Error('Ticket audit was not confirmed. Ticket kept.');
    save({...data,pending:data.pending.slice(1),...(x.destructive?{draft:x.draft}:{})});
    if(x.destructive)onCommitted(x.draft);
   }
  };
  flushing=work().finally(()=>{flushing=null});return flushing;
 };
 return {
  getDraft:()=>data.draft,
  interrupted(reason='POS exit or reset attempted'){const draft=data.draft;if(!draft||data.pending.some(x=>x.destructive))return;queued('exit',draft.snapshot,draft,false,reason);return flush();},
  getPending:()=>data.pending.slice(),
  getPreviousRequestId:ticketId=>data.ticketId===ticketId?data.lastRequest:null,
  checkpoint(snapshot,draft){
   queued('checkpoint',snapshot,draft);onCommitted(draft);
   return flush();
  },
  async transition(action,snapshot,draft,reason=null){
   const existing=data.pending.find(x=>x.destructive);
   if(existing){
    if(existing.path==='/cleared-tickets'&&action!=='clear'||existing.path!=='/cleared-tickets'&&existing.body.action!==action||JSON.stringify(existing.body.snapshot)!==JSON.stringify(snapshot))throw Error('Previous ticket change is awaiting confirmation. Retry it first.');
    return flush();
   }
   await flush();queued(action,snapshot,draft,true,reason,action==='clear'?'/cleared-tickets':'/ticket-journal');
   return flush();
  },
  async note(action,snapshot,draft,reason){
   await flush();queued(action,snapshot,draft,false,reason);return flush();
  },
  // Call only after cash/QR sale or durable native saved-payment acknowledgement.
  // Keep any queued positive events until reconnect; they are still evidence.
  settle(ticketId){if(data.draft?.ticketId===ticketId){save({...data,draft:null});onCommitted(null);}},
  flush,
 };
}
