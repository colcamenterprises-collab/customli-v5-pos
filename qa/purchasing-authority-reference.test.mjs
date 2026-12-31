import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {buildAuthorityManifest} from '../scripts/build-purchasing-authority-reference.mjs';
import {purchasingAuthorityReference,parsePinnedPurchasingAuthorityManifest} from '../purchasing-authority-reference.mjs';
import {handlePurchasing} from '../purchasing.mjs';
const tenant='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',location='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const cfg={tenantId:tenant,locationId:location,label:'Synthetic source',snapshotDate:'2026-12-26',activeStateVerifiedDate:'2026-12-26',physicalRows:5,totalCount:3,activeCount:2,inactiveIds:[3],quantityReviewIds:[2],identityReviewIds:[1]};
const csv='ID,Item,Category,Supplier,Brand,Supplier SKU,Wholesale Cost (THB),Unit Quantity,Base Unit,Cost per Base Unit (THB),Last Review Date,Review Notes\n1,Bun,Fresh Food,Bakery,Demo,,8,1,each,8,2026-01-01,\n1,Bun,Fresh Food,Bakery,Demo,,8,,1,,2026-01-01,\n2,"Wrap, large",Packaging,Vendor A,A,123,50,100,g,0.5,2026-01-01,\n2,"Wrap, large",Packaging,Vendor B,B,123,60,,500g,,2026-01-01,\n3,Old,Fresh Food,,,,,,pack,,,\n';
const owner={tenantId:tenant,intelligenceLocationVerified:true,role:'Owner'};
const staff={...owner,role:'Manager',permissions:new Set(['operations.purchasing'])};
function fixture(){const manifest=buildAuthorityManifest(csv,cfg),bytes=Buffer.from(JSON.stringify(manifest)+'\n');const env={V5_API_PREFIX:'/v5-test/api',V5_DATA_DIR:'/var/lib/customli-v5-test',PLATFORM_TENANT_ID:tenant,PLATFORM_LOCATION_ID:location,V5_SBB_PURCHASING_AUTHORITY_SCOPE:tenant+'/'+location,V5_SBB_PURCHASING_AUTHORITY_SHA256:createHash('sha256').update(bytes).digest('hex')};let reads=0;return {manifest,env,bytes,read:()=>reads,readManifest:()=>{reads++;return bytes}}}
test('source compiler canonicalizes repeated source IDs, preserves explicit inactive historical identities and conflicts',()=>{
 const {manifest}=fixture();assert.equal(manifest.entries.length,3);assert.deepEqual(manifest.entries.map(r=>r.active),[true,true,false]);
 assert.equal(manifest.entries[0].packCostMinor,800);assert.equal(manifest.entries[0].packQuantity,1);assert.equal(manifest.entries[0].packUnit,'each');assert.equal(manifest.entries[0].supplier,'Bakery');
 const c=manifest.entries[1];assert.equal(c.packCostMinor,null);assert.equal(c.packQuantity,null);assert.equal(c.supplier,null);assert.deepEqual(c.priceOptionsMinor,[5000,6000]);assert.deepEqual(c.supplierOptions,['Vendor A','Vendor B']);assert.equal(c.supplierSku,'123');assert.equal(c.name,'Wrap, large');
 assert.equal(manifest.entries[2].packCostMinor,null);assert.throws(()=>buildAuthorityManifest(csv,{...cfg,activeCount:1}),/mismatch/);assert.throws(()=>buildAuthorityManifest(csv,{...cfg,inactiveIds:[9]}),/mismatch/);
 assert.equal(JSON.stringify(buildAuthorityManifest(csv,cfg)),JSON.stringify(manifest));
});
test('exact Test location and pinned bytes only, default off, inactive Owner-only',()=>{
 const f=fixture(),call=(user=owner,include=false,overrides={})=>purchasingAuthorityReference(user,include,{env:f.env,readManifest:f.readManifest,...overrides});
 assert.deepEqual(call(owner,false,{env:{}}),{enabled:false});assert.equal(f.read(),0);
 assert.throws(()=>call({...owner,tenantId:'foreign'}),e=>e.status===403);assert.throws(()=>call({...owner,intelligenceLocationVerified:false}),e=>e.status===403);
 assert.throws(()=>call({...staff,permissions:new Set()}),e=>e.status===403);assert.equal(f.read(),0);
 assert.throws(()=>call(owner,false,{env:{...f.env,V5_API_PREFIX:'/v5/api'}}),e=>e.status===503);assert.throws(()=>call(owner,false,{env:{...f.env,V5_DATA_DIR:'/var/lib/customli-v5'}}),e=>e.status===503);
 assert.throws(()=>call(owner,false,{env:{...f.env,V5_SBB_PURCHASING_AUTHORITY_SCOPE:'other'}}),e=>e.status===503);assert.throws(()=>call(owner,false,{readManifest:()=>Buffer.from('changed')}),e=>e.status===503);
 const r=call(staff);assert.equal(r.entries.length,2);assert.equal(r.source.readOnly,true);assert.equal(r.entries.some(x=>x.sourceId===3),false);assert.throws(()=>call(staff,true),e=>e.status===403);assert.equal(call(owner,true).entries.length,3);
});
test('unavailable source is not a fixture fallback and no recipe/count/history record is written',()=>{
 const f=fixture(),db=new DatabaseSync(':memory:');db.exec("CREATE TABLE food_ingredients(id TEXT PRIMARY KEY,external_id TEXT,pack_cost_minor INT);CREATE TABLE stock_count_entries(item_id TEXT,quantity_base REAL);CREATE TABLE food_recipe_components(ingredient_id TEXT,quantity REAL);CREATE TABLE purchasing_price_history(item_id TEXT,new_minor INT); INSERT INTO food_ingredients VALUES('qa','stage-stock-qa',10000); INSERT INTO stock_count_entries VALUES('qa',5); INSERT INTO food_recipe_components VALUES('qa',1); INSERT INTO purchasing_price_history VALUES('qa',10000);");
 const tables=['food_ingredients','stock_count_entries','food_recipe_components','purchasing_price_history'],snapshot=()=>JSON.stringify(tables.map(t=>db.prepare('SELECT * FROM '+t).all())),before=snapshot();
 const original=Object.fromEntries(Object.keys(f.env).map(k=>[k,process.env[k]]));
 try{
  for(const k of Object.keys(f.env))delete process.env[k];
  function route(method){let response;const res={writeHead(status){response={status}},end(s){response.body=JSON.parse(s)}};assert.equal(handlePurchasing(new URL('https://example.test/v5-test/api/purchasing/authority'),method,res,db,owner,{}),true);return response}
  assert.equal(route('GET').status,403);assert.equal(route('POST').status,403);
  process.env.PLATFORM_TENANT_ID=tenant; // bound dedicated runtime, source reference remains disabled
  assert.deepEqual(route('GET'),{status:200,body:{enabled:false}});assert.equal(route('POST').status,405);
  Object.assign(process.env,f.env);process.env.V5_SBB_PURCHASING_AUTHORITY_SHA256='0'.repeat(64);
  assert.equal(route('GET').status,503);assert.equal(snapshot(),before);
 }finally{for(const [k,v] of Object.entries(original)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
 db.close();
});

test('legacy Test reference remains UUID-only; safe slug parser is explicit native-only capability',()=>{const f=fixture(),doc={...f.manifest,locationId:'sbb-rawai'},bytes=Buffer.from(JSON.stringify(doc)),hash=createHash('sha256').update(bytes).digest('hex');assert.throws(()=>parsePinnedPurchasingAuthorityManifest(bytes,hash),e=>e.status===503);assert.equal(parsePinnedPurchasingAuthorityManifest(bytes,hash,{allowSafeLocation:true}).doc.locationId,'sbb-rawai');const env={...f.env,PLATFORM_LOCATION_ID:'sbb-rawai',V5_SBB_PURCHASING_AUTHORITY_SCOPE:tenant+'/sbb-rawai',V5_SBB_PURCHASING_AUTHORITY_SHA256:hash};assert.throws(()=>purchasingAuthorityReference({tenantId:tenant,role:'Owner',onboardingLocationId:'sbb-rawai'},false,{env,readManifest:()=>bytes}),e=>e.status===503)});