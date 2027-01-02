// Opt-in single-instance drain primitive. Not a rolling-deployment supervisor.
// Do not run a second writer against the same database merely because drain exists.
export function createRuntimeDrain({enabled=false, onDrain=()=>{}}={}){
 let draining=false, active=0, listenerClosed=false, finish, result;
 const intervals=new Set();
 const maybeFinish=()=>{if(draining&&listenerClosed&&active===0&&finish){finish();finish=null;}};
 const hold=()=>{active++;let ended=false;return()=>{if(ended)return;ended=true;active--;maybeFinish();};};
 function wrap(handler){
   if(!enabled)return handler;
   return async(req,res)=>{
     if(draining){res.writeHead(503,{'content-type':'application/json','retry-after':'1','connection':'close','cache-control':'no-store'});res.end(JSON.stringify({message:'Service is draining. Please retry.'}));return;}
     // A disconnected client does not prove a payment handler has finished.
     const releaseResponse=hold(),releaseHandler=hold();
     res.once('finish',releaseResponse);res.once('close',releaseResponse);
     try{await handler(req,res);}catch(error){
       // An unhandled handler failure must not strand an HTTP response.
       if(!res.headersSent&&!res.destroyed){res.writeHead(500,{'content-type':'application/json','connection':'close'});res.end(JSON.stringify({message:'Something went wrong. Please try again.'}));}
       else if(!res.destroyed)res.destroy();
       console.error('Runtime handler:',error?.message);
     }finally{releaseHandler();}
   };
 }
 function periodic(task,ms){
   if(!enabled)return setInterval(task,ms).unref();
   let running=false;
   const timer=setInterval(async()=>{if(draining||running)return;running=true;const release=hold();try{await task();}catch(error){console.error('Runtime background task:',error?.message);}finally{running=false;release();}},ms).unref();
   intervals.add(timer);return timer;
 }
 function begin(server){
   if(result)return result;
   draining=true;
   for(const timer of intervals)clearInterval(timer);
   intervals.clear();
   result=new Promise(resolve=>{finish=resolve;});
   // Stop accepting TCP traffic. Existing admitted requests remain untouched.
   server.close(error=>{if(error&&error.code!=='ERR_SERVER_NOT_RUNNING'){console.error('Runtime listener close:',error.message);return;}listenerClosed=true;maybeFinish();});
   server.closeIdleConnections?.();
   onDrain();
   return result;
 }
  // onDrained (optional) lets the owner exit once admitted work has finished.
  // deadlineMs bounds the wait so a stuck handler cannot hold a stop past systemd's TimeoutStopSec.
  function installSignals(server,{onDrained=null,deadlineMs=20000,onDeadline=()=>{}}={}){
   if(!enabled)return;
   let stopping=false, finished=false;
   const shutdown=()=>{
    if(stopping)return;stopping=true;
    let timer=null;
    if(onDrained&&deadlineMs>0){timer=setTimeout(()=>{onDeadline();if(!finished){finished=true;onDrained('deadline');}},deadlineMs);timer.unref?.();}
    begin(server).then(()=>{if(timer)clearTimeout(timer);if(onDrained&&!finished){finished=true;onDrained('drained');}});
   };
   process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
 }
 return {wrap,periodic,begin,installSignals,state:()=>({draining,active,listenerClosed})};
}
