#!/usr/bin/env node
/* Offline read-only source compiler. Outputs JSON to stdout; never changes purchasing or a database. */
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const required=['ID','Item','Category','Supplier','Brand','Supplier SKU','Wholesale Cost (THB)','Unit Quantity','Base Unit','Cost per Base Unit (THB)','Last Review Date','Review Notes'];
const trim=x=>String(x??'').trim();
const unique=a=>[...new Set(a.filter(v=>v!==null&&v!==''))];
const number=x=>trim(x)===''?null:Number(x);
const sku=x=>trim(x).replace(/^(\d+)\.0+$/,'$1');
const money=x=>{const n=number(x);if(n===null)return null;if(!Number.isFinite(n)||n<0||n>1e9||Math.abs(Math.round(n*100)-n*100)>1e-7)throw Error('Invalid source price');return Math.round(n*100)};
const numeric=x=>{const n=number(x);if(n!==null&&(!Number.isFinite(n)||n<=0||n>1e9))throw Error('Invalid source quantity');return n};
export function parseCSV(text){
 const input=text.replace(/^\uFEFF/,'');const rows=[];let row=[],v='',quoted=false;
 for(let i=0;i<input.length;i++){const c=input[i];if(c==='"'){if(quoted&&input[i+1]==='"'){v+='"';i++;}else if(!quoted&&v!=='')throw Error('Malformed CSV quote');else quoted=!quoted;}else if(c===','&&!quoted){row.push(v);v='';}else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&input[i+1]==='\n')i++;row.push(v);if(row.some(s=>s!==''))rows.push(row);row=[];v='';}else v+=c;}
 if(quoted)throw Error('Unclosed CSV quote');if(v!==''||row.length){row.push(v);rows.push(row)}if(!rows.length)throw Error('Missing source header');
 const headers=rows.shift().map(trim);if(new Set(headers).size!==headers.length||required.some(h=>!headers.includes(h)))throw Error('Source columns do not match the legacy purchasing export');
 return rows.map(r=>{if(r.length!==headers.length)throw Error('Incomplete source row');return Object.fromEntries(required.map(h=>[h,r[headers.indexOf(h)]]))});
}
function idSet(v){if(!Array.isArray(v)||v.some(x=>!Number.isSafeInteger(x)||x<1)||new Set(v).size!==v.length)throw Error('Invalid reviewed source identities');return new Set(v);}
export function buildAuthorityManifest(csv,cfg){
 const inactive=idSet(cfg.inactiveIds),qtyReview=idSet(cfg.quantityReviewIds),identityReview=idSet(cfg.identityReviewIds);
 const parsed=parseCSV(csv).map(r=>({sourceId:Number(r.ID),name:trim(r.Item),category:trim(r.Category),supplier:trim(r.Supplier),brand:trim(r.Brand),sku:sku(r['Supplier SKU']),costMinor:money(r['Wholesale Cost (THB)']),quantity:numeric(r['Unit Quantity']),unit:trim(r['Base Unit']),perBaseCost:trim(r['Cost per Base Unit (THB)']),reviewDate:trim(r['Last Review Date']),notes:trim(r['Review Notes'])}));
 const by=new Map();for(const r of parsed){if(!Number.isSafeInteger(r.sourceId)||r.sourceId<1||!r.name||!r.category)throw Error('Invalid source identity');if(!by.has(r.sourceId))by.set(r.sourceId,[]);by.get(r.sourceId).push(r);}
 if(parsed.length!==cfg.physicalRows||by.size!==cfg.totalCount||by.size-inactive.size!==cfg.activeCount||[...inactive,...qtyReview,...identityReview].some(id=>!by.has(id)))throw Error('Source count or reviewed identity mismatch');
 const entries=[...by.entries()].sort(([a],[b])=>a-b).map(([id,rs])=>{
  const names=unique(rs.map(r=>r.name)).sort((a,b)=>b.length-a.length||a.localeCompare(b,'en')),categories=unique(rs.map(r=>r.category));if(categories.length!==1)throw Error('Source category conflict for '+id);
  const suppliers=unique(rs.map(r=>r.supplier)),brands=unique(rs.map(r=>r.brand)),skus=unique(rs.map(r=>r.sku)),prices=unique(rs.map(r=>r.costMinor)),sourceTerms=unique(rs.map(r=>r.quantity===null?r.unit:r.quantity+' '+r.unit)),numericTerms=rs.filter(r=>r.quantity!==null),pack=numericTerms.length===1&&!qtyReview.has(id)&&['g','ml','each','m'].includes(numericTerms[0].unit)?numericTerms[0]:null;
  const flags=[];if(prices.length>1)flags.push('price_conflict');if(suppliers.length>1)flags.push('supplier_conflict');if(brands.length>1)flags.push('brand_conflict');if(skus.length>1)flags.push('sku_conflict');if(qtyReview.has(id))flags.push('pack_representations_require_review');if(!pack)flags.push('pack_unconfirmed');if(!prices.length)flags.push('price_unrecorded');if(identityReview.has(id))flags.push('previous_identity_review');if(pack?.unit==='m')flags.push('unsupported_stock_unit');
  return {sourceId:id,name:names[0],category:categories[0],active:!inactive.has(id),supplier:suppliers.length===1?suppliers[0]:null,brand:brands.length===1?brands[0]:null,supplierSku:skus.length===1?skus[0]:null,packCostMinor:prices.length===1?prices[0]:null,packQuantity:pack?.quantity??null,packUnit:pack?.unit??null,sourceTerms,supplierOptions:suppliers,brandOptions:brands,skuOptions:skus,priceOptionsMinor:prices,lastReview:unique(rs.map(r=>r.reviewDate)),flags};
 });
 const parsedRowsSha256=createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
 return {schema:1,tenantId:cfg.tenantId,locationId:cfg.locationId,source:{kind:'sbb-export',label:cfg.label,snapshotDate:cfg.snapshotDate,activeStateVerifiedDate:cfg.activeStateVerifiedDate,activeCount:cfg.activeCount,totalCount:cfg.totalCount,physicalRows:cfg.physicalRows,parsedRowsSha256},entries};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 if(process.argv.length!==4)throw Error('Usage: build-purchasing-authority-reference.mjs <legacy.csv> <reviewed-config.json>');
 const manifest=buildAuthorityManifest(readFileSync(process.argv[2],'utf8'),JSON.parse(readFileSync(process.argv[3],'utf8')));
 process.stdout.write(JSON.stringify(manifest)+'\n');
}
