import {readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';

const ROOT='/historical-daily-close';
const FILE='historical-daily-close-v1.json';
const MAX=8*1024*1024;
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const ID=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const missing=message=>Object.assign(new Error(message),{status:404});
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const present=x=>typeof x==='string'&&x.length>0;
function validDay(x){
 if(typeof x!=='string'||!DATE.test(x)||!Number.isFinite(Date.parse(x)))return false;
 return new Date(Date.parse(x)).toISOString().slice(0,10)===x;
}

const sourceDay=x=>typeof x==='string'&&(x.length===10||/^\d{4}-\d{2}-\d{2}T/.test(x)&&Number.isFinite(Date.parse(x)))&&validDay(x.slice(0,10))?x.slice(0,10):null;

export function validateHistoricalClose(archive){
 if(!obj(archive)||archive.schemaVersion!==1||!present(archive.source)||archive.source.length>100||!present(archive.tenantId)||!present(archive.locationId)||!Array.isArray(archive.sales)||!Array.isArray(archive.stock)||archive.sales.length<1||archive.sales.length>10000||archive.stock.length>10000)throw new TypeError('Invalid archive manifest');
 const sales=new Map(),stock=new Map(),stockIds=new Set();
 for(const row of archive.sales){
  if(!obj(row)||!ID.test(row.id??'')||sales.has(row.id)||!sourceDay(row.shiftDate)||!(row.shift_date==null||validDay(row.shift_date))||!obj(row.payload)||!present(row.submittedAtISO)||!(row.deletedAt==null||present(row.deletedAt)))throw new TypeError('Invalid source sales row');
  sales.set(row.id,row);
 }
 for(const row of archive.stock){
  if(!obj(row)||!ID.test(row.id??'')||stockIds.has(row.id)||!sales.has(row.salesId)||stock.has(row.salesId)||!(row.deletedAt==null||present(row.deletedAt)))throw new TypeError('Invalid source stock row');
  stockIds.add(row.id);stock.set(row.salesId,row);
 }
 return {manifest:archive,sales,stock,sorted:[...sales.values()].sort((a,b)=>sourceDay(b.shiftDate).localeCompare(sourceDay(a.shiftDate))||String(b.submittedAtISO).localeCompare(String(a.submittedAtISO))||a.id.localeCompare(b.id))};
}

const summarize=(row,stock)=>({
 id:row.id,shiftDate:sourceDay(row.shiftDate),secondaryDate:row.shift_date??null,submittedAt:row.submittedAtISO,
 completedBy:row.payload.completedBy??row.completedBy??null,archived:row.deletedAt!=null,
 stockRecord:stock?stock.deletedAt!=null?'archived':'linked':'missing'
});

// The archive is deliberately an immutable file separate from POS SQLite.
// Nothing in this reader can create a sale, movement, stock baseline or sign-off.
export function createHistoricalCloseHandler({dir,scope}){
 const filename=join(dir,FILE);let cached;
 function load(tenant,location){
  let st;
  try{st=statSync(filename);}catch(err){if(err.code==='ENOENT')throw missing('Historical forms are not installed at this location.');throw err;}
  if(!st.isFile()||st.size>MAX||st.size<2)throw new Error('Invalid archive file');
  const key=[st.ino,st.size,st.mtimeMs].join(':');
  if(!cached||cached.key!==key){
   const data=validateHistoricalClose(JSON.parse(readFileSync(filename,'utf8')));
   cached={key,data};
  }
  const data=cached.data;
  if(data.manifest.tenantId!==tenant||data.manifest.locationId!==location)throw missing('Historical forms are not installed at this location.');
  return data;
 }
 function send(res,status,body){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(body));
 }
 return (url,method,res,user)=>{
  const path=url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');
  if(path!==ROOT&&!path.startsWith(ROOT+'/'))return false;
  if(user?.role!=='Owner'||user.device)return send(res,403,{message:'Historical forms require owner dashboard access.'});
  if(method!=='GET')return send(res,405,{message:'Historical forms are read-only.'});
  try{
   const tenant=scope.tenantId,location=scope.locationId;
   // Use authenticated tenant and configured location only, never query parameters.
   if(!tenant||!location||user.tenantId!==tenant)throw missing('Historical forms are not installed at this location.');
   const a=load(tenant,location);
   if(path!==ROOT){
    const id=path.slice(ROOT.length+1);
    if(!ID.test(id)||!a.sales.has(id))throw missing('Historical form not found.');
    const sales=a.sales.get(id),stock=a.stock.get(id)||null;
    return send(res,200,{source:a.manifest.source,form:{...summarize(sales,stock),sales,stock}});
   }
   const view=url.searchParams.get('status')||'active', day=url.searchParams.get('date')||'', q=(url.searchParams.get('q')||'').trim().toLocaleLowerCase();
   const page=Number(url.searchParams.get('page')||'1'),size=25;
   if(!['active','archived','all'].includes(view)||day&&!validDay(day)||q.length>100||!Number.isSafeInteger(page)||page<1||page>1000)return send(res,400,{message:'Choose valid historical form filters.'});
   const all=a.sorted,rows=all.filter(row=>(view==='all'||Boolean(row.deletedAt)===(view==='archived'))&&(!day||day===sourceDay(row.shiftDate)||day===row.shift_date)).map(row=>summarize(row,a.stock.get(row.id))).filter(row=>!q||[row.id,row.completedBy,row.shiftDate].some(x=>String(x??'').toLocaleLowerCase().includes(q)));
   return send(res,200,{source:a.manifest.source,recordCount:all.length,archivedCount:all.filter(row=>row.deletedAt!=null).length,results:rows.length,page,pageSize:size,forms:rows.slice((page-1)*size,page*size)});
  }catch(err){return send(res,err.status||503,{message:err.status?err.message:'Historical forms are temporarily unavailable.'});}
 };
}
