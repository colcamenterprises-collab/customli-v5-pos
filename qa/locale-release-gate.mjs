// Exercise actual source with disposable fixtures only. Fail closed if any
// language/tenant/financial invariant fails; no production URLs or credentials.
import {spawn,spawnSync} from 'node:child_process';import {once} from 'node:events';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';
const root=process.cwd(),temp=mkdtempSync(path.join(tmpdir(),'customli-locale-pos-'));
const env={...process.env,V5_DATA_DIR:temp,LOCALE_QA_BASE:'http://127.0.0.1:4173',VITE_API_BASE:'/v5-test/api',VITE_AUTH_API_BASE:'/v5-auth-test/api/auth'};
const run=(file,args=[])=>{const r=spawnSync(process.execPath,[...args,file],{cwd:root,env,stdio:'inherit'});if(r.status!==0)throw Error('Locale gate failed: '+file+' ('+r.status+')')};
let server;
try{
 for(const file of ['intelligence-language.test.mjs','language-policy.test.mjs','menu-translations.test.mjs','stock-translation.test.mjs','purchasing-availability.test.mjs','stock-procurement.test.mjs','stock-attribution.test.mjs','procurement-rollback.test.mjs','cds-menu-language.test.mjs','receipt-language.test.mjs','receipt-language-routing.test.mjs','language-policy.http.test.mjs','menu-translations.http.test.mjs'])run('qa/'+file,['--test']);
 server=spawn(process.execPath,['node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','4173','--strictPort'],{cwd:root,env,stdio:'inherit'});
 let ready=false;for(let i=0;i<80;i++){if(server.exitCode!==null)throw Error('Locale POS server stopped');try{if((await fetch(env.LOCALE_QA_BASE)).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,250))}
 if(!ready)throw Error('Locale POS server did not start');
 for(const file of ['native-auth-print-language.test.mjs','native-printer-language.test.mjs','locale-pos.test.mjs','menu-translations.e2e.mjs','discount-language.e2e.mjs'])run('qa/'+file);
 console.log('PASS POS locale release checks');
}finally{if(server&&server.exitCode===null){server.kill('SIGTERM');await once(server,'close')}rmSync(temp,{recursive:true,force:true})}
