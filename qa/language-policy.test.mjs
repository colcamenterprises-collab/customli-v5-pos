import assert from 'node:assert/strict';import test from 'node:test';import {DatabaseSync} from 'node:sqlite';
import {migrateLanguagePolicy,languagePolicyForUser,saveLanguagePolicy} from '../language-policy.mjs';
const A={PLATFORM_TENANT_ID:'tenant-a',PLATFORM_LOCATION_ID:'loc-a'},B={PLATFORM_TENANT_ID:'tenant-b',PLATFORM_LOCATION_ID:'loc-b'};
const owner=(e)=>({id:'owner',role:'Owner',tenantId:e.PLATFORM_TENANT_ID,onboardingLocationId:e.PLATFORM_LOCATION_ID,intelligenceLocationVerified:true});
test('language policy is scoped, owner only, validated and versioned',()=>{
 const db=new DatabaseSync(':memory:');try{
 migrateLanguagePolicy(db);migrateLanguagePolicy(db);
 const a=owner(A),b=owner(B);assert.deepEqual(languagePolicyForUser(db,a,A),{defaultLocale:'en',enabledLocales:['en','th'],revision:0,canManage:true});
 const next={defaultLocale:'th',enabledLocales:['en','th'],revision:0};
 const saved=saveLanguagePolicy(db,a,next,A);assert.equal(saved.defaultLocale,'th');assert.equal(saved.revision,1);
 const staff={id:'staff',role:'Cashier',tenantId:'tenant-a',intelligenceLocationVerified:true};
 assert.equal(languagePolicyForUser(db,staff,A).defaultLocale,'th');assert.equal(languagePolicyForUser(db,staff,A).canManage,false);
 assert.equal(languagePolicyForUser(db,{...staff,device:{tenantId:'tenant-a',locationId:'loc-a',mode:'CDS'}},A).defaultLocale,'th');
 assert.equal(languagePolicyForUser(db,{...staff,device:{tenantId:'tenant-a',locationId:'loc-b',mode:'CDS'}},A).defaultLocale,'en');
 assert.equal(languagePolicyForUser(db,b,B).defaultLocale,'en');assert.equal(languagePolicyForUser(db,{...a,onboardingLocationId:null,intelligenceLocationVerified:false},A).defaultLocale,'en');
 assert.throws(()=>saveLanguagePolicy(db,staff,next,A),{status:403});assert.throws(()=>saveLanguagePolicy(db,b,next,A),{status:403});
 assert.throws(()=>saveLanguagePolicy(db,{...a,device:{tenantId:'tenant-a',locationId:'loc-a'}},next,A),{status:403});
 assert.throws(()=>saveLanguagePolicy(db,a,{...next,tenantId:'tenant-b'},A),{status:400});
 for(const policy of [{...next,enabledLocales:['th']},{...next,enabledLocales:['en']},{...next,enabledLocales:['en','th','th']},{...next,defaultLocale:'xx'},{...next,revision:-1}]){
 assert.throws(()=>saveLanguagePolicy(db,a,policy,A),{status:400});
 }
 assert.throws(()=>saveLanguagePolicy(db,a,next,A),{status:409});
 assert.equal(saveLanguagePolicy(db,a,{defaultLocale:'en',enabledLocales:['en'],revision:1},A).revision,2);
 assert.deepEqual(languagePolicyForUser(db,staff,A).enabledLocales,['en']);
 assert.equal(db.prepare('SELECT count(*) AS n FROM tenant_language_policy').get().n,1);
 }finally{db.close()}
})

import {permitsStaffRequest} from '../staff-app-access.mjs';
test('CDS language-policy path is an exact read-only grant, no cross-mode write',()=>{
 const query=new URLSearchParams(),permissions=new Set(['applications.cds']);
 assert.equal(permitsStaffRequest({permissions,mode:'CDS',path:'/language-policy',method:'GET',query}),true);
 assert.equal(permitsStaffRequest({permissions,mode:'CDS',path:'/language-policy',method:'POST',query}),false);
 assert.equal(permitsStaffRequest({permissions,mode:'CDS',path:'/language-settings',method:'POST',query}),false);
 assert.equal(permitsStaffRequest({permissions:new Set(),mode:'CDS',path:'/language-policy',method:'GET',query}),false);
})
