import assert from 'node:assert/strict';import {chromium} from '@playwright/test';import {catalogs} from '../locale-catalog.mjs';
const t=s=>{assert(catalogs.th[s],'missing Thai '+s);return catalogs.th[s]};
const b=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
try{for(const width of [834,390]){
 const p=await b.newPage({viewport:{width,height:900}}),errors=[];p.on('pageerror',e=>errors.push(e.message));await p.goto((process.env.LOCALE_QA_BASE||'http://127.0.0.1:4173')+'/qa/native-auth-print-language.html');
 await p.getByRole('button',{name:'Sign in',exact:true}).waitFor();await p.getByRole('combobox',{name:'Language'}).selectOption('th');
 await p.getByRole('button',{name:t('Sign in'),exact:true}).waitFor();await p.getByRole('button',{name:t('Show password')}).click();await p.getByRole('button',{name:t('Hide password')}).waitFor();
 await p.getByRole('button',{name:t('Forgot password?')}).click();await p.locator('input[type=email]').fill('fixture@example.test');
 await p.getByRole('button',{name:t('Send code'),exact:true}).click();await p.getByText(t('If an account exists for this email, a code has been sent.'),{exact:true}).waitFor();
 for(let i=1;i<=6;i++)await p.getByRole('textbox',{name:t('Code digit')+' '+i,exact:true}).fill(String(i));
 await p.getByRole('button',{name:t('Verify code'),exact:true}).click();await p.locator('input[name=new-password]').fill('FixtureNewPassword8');await p.getByRole('button',{name:t('Reset password'),exact:true}).click();await p.getByText(t('Your password has been reset. Sign in with your new password.'),{exact:true}).waitFor();
 assert.deepEqual(await p.evaluate(()=>window.calls),[{path:'/recovery/request',body:{email:'fixture@example.test'}},{path:'/recovery/verify',body:{email:'fixture@example.test',code:'123456'}},{path:'/recovery/complete',body:{resetToken:'fixture-reset',password:'FixtureNewPassword8'}}]);
 await p.locator('#pay').click();await p.getByRole('button',{name:t('Payment request')}).click();
 const dialog=p.getByRole('dialog',{name:t('Unpaid payment request')});await dialog.getByRole('img',{name:t('Unpaid bill preview')}).waitFor();
 await dialog.getByRole('button',{name:t('Print unpaid bill')}).click();await dialog.getByRole('button',{name:t('Bill queued')}).waitFor();
 const calls=await p.evaluate(()=>window.calls);assert.equal(calls.length,5);assert.equal(calls[4].body.printerId,'printer-1');assert.equal(calls[4].body.items[0].id,'item-1');assert.equal(calls[4].body.items[0].price,12345);assert.equal(calls[4].body.channelId,'channel-1');assert.equal(calls[4].body.mode,'Takeaway');assert(calls[4].body.idempotencyKey);
 await p.getByRole('combobox',{name:t('Language')}).selectOption('en');await p.getByRole('button',{name:'Bill queued',exact:true}).waitFor();
 assert.equal(await p.evaluate(()=>window.calls.length),5);assert.deepEqual(errors,[]);
 console.log('PASS native auth recovery/print request Thai UI and original exact payload',width);await p.close();
}}finally{await b.close()}
