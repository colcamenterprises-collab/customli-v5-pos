// A write acknowledgement is not proof of paper output. In-flight jobs become
// uncertain after restart and are never replayed automatically.
export const nativePrintScope=()=>{try{return sessionStorage.getItem('customli-device-id')+'@'+sessionStorage.getItem('customli-location-id')}catch{return 'legacy'}};
export function createNativePrintQueue({storage=globalThis.localStorage,scope=nativePrintScope,uuid=()=>crypto.randomUUID(),now=()=>new Date().toISOString()}={}){
 let busy=false,activeId=null,activeKey=null;
 const key=()=> 'customli.v5.native-print-jobs.'+scope();
 const read=queueKey=>{let jobs;try{jobs=JSON.parse(storage.getItem(queueKey)||'[]')}catch{throw Error('Saved print jobs could not be read. Contact support before printing again.')}if(!Array.isArray(jobs))throw Error('Saved print jobs could not be read. Contact support before printing again.');return jobs;};
 const write=(queueKey,jobs)=>storage.setItem(queueKey,JSON.stringify(jobs.slice(-200)));
 const recover=(queueKey=key())=>{const jobs=read(queueKey);let changed=false;for(const j of jobs)if(j.status==='sending'&&(j.id!==activeId||queueKey!==activeKey)){j.status='uncertain';j.error='Printing was interrupted. Check the paper before choosing to print again.';j.updatedAt=now();changed=true;}if(changed)write(queueKey,jobs);return jobs;};
 async function perform(queueKey,{receiptId,receiptNumber=null,printer,purpose='receipt'},send){
   if(queueKey!==key())throw Error('Print session changed. Check the original receipt before retrying.');
   const jobs=recover(queueKey),prior=[...jobs].reverse().find(j=>j.receiptId===receiptId&&j.printerAddress===printer.address&&j.purpose===purpose);
   const job={id:uuid(),receiptId,receiptNumber,printerAddress:printer.address,purpose,parentId:prior?.id||null,reprint:!!prior,status:'sending',createdAt:now(),updatedAt:now()};
   jobs.push(job);write(queueKey,jobs);activeId=job.id;activeKey=queueKey; // Fail closed if persistence is unavailable.
   try{await send();job.status='sent';job.error='Bytes sent. Check the printed paper.';job.updatedAt=now();write(queueKey,jobs);return {jobId:job.id,sent:true,printed:false,reprint:job.reprint};}
   catch(error){job.status='uncertain';job.error='Printing was interrupted. Check the paper before choosing to print again.';job.updatedAt=now();try{write(queueKey,jobs)}catch{}throw Object.assign(Error(error.message+' Check the paper before printing again.'),{jobId:job.id,printStatus:'uncertain'});}
 }
 async function run(meta,send){
  if(busy)throw Error('A print is already in progress. Wait before printing again.');
  busy=true;
  try{return await perform(key(),meta,send)}finally{busy=false;activeId=null;activeKey=null}
 }
 async function reserve(prepare){
  if(busy)return null;
  busy=true;const queueKey=key();
  try{
   const task=await prepare();
   return task?await perform(queueKey,task.meta,task.send):null;
  }finally{busy=false;activeId=null;activeKey=null}
 }
 async function exclusive(fn){
  const start=Date.now();
  while(busy){if(Date.now()-start>12000)throw Error('Printer remains busy; drawer command was not sent.');await new Promise(r=>setTimeout(r,100));}
  busy=true;
  try{return await fn()}finally{busy=false;activeId=null;activeKey=null}
 }
 return {run,reserve,exclusive,jobs:recover};
}
