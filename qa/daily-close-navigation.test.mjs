import test from 'node:test';
import assert from 'node:assert/strict';
import {openDailyClose} from '../daily-close-navigation.mjs';

test('POS opens the exact finalized shift in the correct Dashboard',()=>{
 const opened=[];
 const window={location:{assign:path=>opened.push(path)}};
 window.parent=window;
 assert.equal(openDailyClose(window,'/v5-test/api',false,null),false);
 assert.equal(openDailyClose(window,'/v5/api',false,'//wrong'),false);
 assert.equal(openDailyClose(window,'/v5-test/api',false,'shift-22'),true);
 assert.equal(openDailyClose(window,'/v5/api',false,'shift-23'),true);
 assert.deepEqual(opened,['/v5-dashboard-test/?closeShift=shift-22','/v5-dashboard/?closeShift=shift-23']);
});

test('Android hands off the exact closed shift rather than navigating its POS iframe',()=>{
 const messages=[];
 const window={parent:{postMessage:(...args)=>messages.push(args)},location:{origin:'https://customli.io',assign:()=>assert.fail('POS iframe navigated')}};
 assert.equal(openDailyClose(window,'/v5/api',true,'closed-1'),true);
 assert.deepEqual(messages,[[{type:'customli:open-dashboard',closeShift:'closed-1'},'https://customli.io']]);
});
