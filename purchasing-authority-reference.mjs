import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,openSync,readFileSync} from 'node:fs';
import path from 'node:path';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digestPattern=/^[a-f0-9]{64}$/;
const safeLocation=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
const uuidPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const sourceFlags=new Set(['price_conflict','supplier_conflict','brand_conflict','sku_conflict','pack_representations_require_review','pack_unconfirmed','price_unrecorded','previous_identity_review','unsupported_stock_unit']);
const nonempty=(v,max=250)=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=max;
const nullableText=(v,max=250)=>v===null||nonempty(v,max);
const texts=(v,max=250)=>Array.isArray(v)&&v.length<=16&&v.every(x=>nonempty(x,max))&&new Set(v).size===v.length;
const money=v=>Number.isSafeInteger(v)&&v>=0&&v<=1e11;
const boundedQuantity=v=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=1e9;
function unavailable(){fail(503,'The authoritative purchasing source is unavailable; ask the owner to review the configured snapshot.');}
export function readAuthorityManifestFile(dir){
 const file=path.join(dir,'sbb-purchasing-authority.json');
 const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const info=fstatSync(fd);if(!info.isFile()||info.size<=0||info.size>262144)unavailable();return readFileSync(fd);}
 finally{closeSync(fd);}
}
function checkRow(r){
 if(!r||!Number.isSafeInteger(r.sourceId)||r.sourceId<1||!nonempty(r.name)||!nonempty(r.category)||typeof r.active!=='boolean'||!nullableText(r.supplier)||!nullableText(r.brand)||!nullableText(r.supplierSku)||r.packCostMinor!==null&&!money(r.packCostMinor)||r.packQuantity!==null&&!boundedQuantity(r.packQuantity)||r.packUnit!==null&&!['g','ml','each','m'].includes(r.packUnit)||((r.packQuantity===null)!==(r.packUnit===null))||r.packUnit==='each'&&!Number.isSafeInteger(r.packQuantity)||!texts(r.sourceTerms)||!texts(r.supplierOptions)||!texts(r.brandOptions)||!texts(r.skuOptions)||!texts(r.lastReview)||!Array.isArray(r.priceOptionsMinor)||r.priceOptionsMinor.length>16||!r.priceOptionsMinor.every(money)||new Set(r.priceOptionsMinor).size!==r.priceOptionsMinor.length||!texts(r.flags)||r.flags.some(x=>!sourceFlags.has(x)))unavailable();
 // Conflicts may be visible as evidence, never collapsed to a made-up supplier, price or pack.
 if(r.priceOptionsMinor.length===1?r.packCostMinor!==r.priceOptionsMinor[0]:r.packCostMinor!==null)unavailable();
 for(const [field,options] of [['supplier','supplierOptions'],['brand','brandOptions'],['supplierSku','skuOptions']])if(r[options].length===1?r[field]!==r[options][0]:r[field]!==null)unavailable();
 if((r.flags.includes('price_conflict')!==(r.priceOptionsMinor.length>1))||(r.flags.includes('price_unrecorded')!==(r.priceOptionsMinor.length===0))||(r.flags.includes('pack_unconfirmed')!==(r.packQuantity===null))||(r.flags.includes('supplier_conflict')!==(r.supplierOptions.length>1))||(r.flags.includes('brand_conflict')!==(r.brandOptions.length>1))||(r.flags.includes('sku_conflict')!==(r.skuOptions.length>1))||r.flags.includes('pack_representations_require_review')&&r.packQuantity!==null)unavailable();
 return Object.fromEntries(['sourceId','name','category','active','supplier','brand','supplierSku','packCostMinor','packQuantity','packUnit','sourceTerms','supplierOptions','brandOptions','skuOptions','priceOptionsMinor','lastReview','flags'].map(k=>[k,r[k]]));
}
export function purchasingAuthorityReference(user,includeInactive,{env=process.env,readManifest=readAuthorityManifestFile}={}){
 const scope=env.V5_SBB_PURCHASING_AUTHORITY_SCOPE;
 if(!scope)return {enabled:false};
 const tenant=env.PLATFORM_TENANT_ID,location=env.PLATFORM_LOCATION_ID;
 // Strictly Test-only and local source. Do not let an ordinary production or another tenant request read it.
 if(env.V5_API_PREFIX!=='/v5-test/api'||env.V5_DATA_DIR!=='/var/lib/customli-v5-test'||!uuidPattern.test(tenant||'')||!uuidPattern.test(location||'')||scope!==tenant+'/'+location||!digestPattern.test(env.V5_SBB_PURCHASING_AUTHORITY_SHA256||''))unavailable();
 if(user?.tenantId!==tenant||(user.permissions?user.permissions.has('operations.purchasing')!==true:user.role!=='Owner')||!(user.intelligenceLocationVerified===true||user.printLocationVerified===true||user.onboardingLocationId===location||user.device?.locationId===location&&user.device?.tenantId===tenant)||user.device&&user.device.locationId!==location)fail(403,'Purchasing authority is not assigned to this location.');
 if(includeInactive&&user.role!=='Owner')fail(403,'Owner access is required to review inactive source records.');
 let result;try{result=parsePinnedPurchasingAuthorityManifest(readManifest(env.V5_DATA_DIR),env.V5_SBB_PURCHASING_AUTHORITY_SHA256);}catch{unavailable();}const {doc,source,entries}=result;
 if(doc.tenantId!==tenant||doc.locationId!==location)unavailable();
 return {enabled:true,source:{kind:source.kind,label:source.label,snapshotDate:source.snapshotDate,activeStateVerifiedDate:source.activeStateVerifiedDate,activeCount:source.activeCount,totalCount:source.totalCount,physicalRows:source.physicalRows,readOnly:true},entries:entries.filter(r=>includeInactive||r.active).sort((a,b)=>a.name.localeCompare(b.name,'en')||a.sourceId-b.sourceId)};
}

// Pure cryptographic validation; callers remain responsible for authorization and fixed-path provenance.
export function parsePinnedPurchasingAuthorityManifest(bytes,expectedDigest,{allowSafeLocation=false}={}){
 let doc;try{if(!Buffer.isBuffer(bytes)||bytes.length>262144||!digestPattern.test(expectedDigest||'')||sha(bytes)!==expectedDigest)unavailable();doc=JSON.parse(bytes.toString('utf8'));}catch{unavailable();}
 const source=doc?.source;
 if(doc?.schema!==1||!uuidPattern.test(doc.tenantId||'')||!(allowSafeLocation?safeLocation(doc.locationId):uuidPattern.test(doc.locationId||''))||source?.kind!=='sbb-export'||!nonempty(source.label)||!/^\d{4}-\d\d-\d\d$/.test(source.snapshotDate)||!/^\d{4}-\d\d-\d\d$/.test(source.activeStateVerifiedDate)||!digestPattern.test(source.parsedRowsSha256||'')||!Number.isSafeInteger(source.physicalRows)||source.physicalRows<1||source.physicalRows>10000||!Number.isSafeInteger(source.totalCount)||source.totalCount<1||source.totalCount>1000||!Number.isSafeInteger(source.activeCount)||source.activeCount<1||source.activeCount>source.totalCount||!Array.isArray(doc.entries)||doc.entries.length!==source.totalCount)unavailable();
 const entries=doc.entries.map(checkRow);if(new Set(entries.map(r=>r.sourceId)).size!==entries.length||entries.filter(r=>r.active).length!==source.activeCount)unavailable();
 return {doc,source,entries};
}
