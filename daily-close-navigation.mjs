export function openDailyClose(browser, api, native, shiftId) {
 if (!/^[a-zA-Z0-9-]{1,80}$/.test(shiftId || '')) return false;
 if (native && browser.parent !== browser) {
  browser.parent.postMessage({type:'customli:open-dashboard', closeShift:shiftId}, browser.location.origin);
 } else {
  const root=api.startsWith('/v5-test')?'/v5-dashboard-test/':'/v5-dashboard/';
  browser.location.assign(root+'?closeShift='+encodeURIComponent(shiftId));
 }
 return true;
}
