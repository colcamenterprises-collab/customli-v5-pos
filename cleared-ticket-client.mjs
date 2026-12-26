// One durable acknowledgement is required before the caller changes the cart.
export function createTicketClearCapture(request){
 let pending=null,running=false;
 return async(snapshot,onRecorded)=>{
  if(running)return false;
  running=true;
  try{
   const encoded=JSON.stringify(snapshot);
   if(!pending||pending.encoded!==encoded)pending={encoded,requestId:crypto.randomUUID()};
   const result=await request('/cleared-tickets','POST',{requestId:pending.requestId,snapshot:JSON.parse(encoded)});
   if(result?.recorded!==true||typeof result.id!=='string')throw Error('Ticket audit was not confirmed. The ticket has been kept.');
   pending=null;onRecorded();return true;
  }finally{running=false;}
 };
}
export function browserAuditDevice(storage){
 const name='customli-pos-audit-browser';let id=storage.getItem(name);
 if(!id||!/^[0-9a-f-]{36}$/i.test(id)){id=crypto.randomUUID();storage.setItem(name,id)}
 return id;
}
