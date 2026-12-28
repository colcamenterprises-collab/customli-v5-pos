// Commercial capability assessment v1. Internal server adapter only; no route, registry,
// billing, account, database or grant mutation. Never pass browser plan flags or request bodies.
const freeze=x=>{if(x&&typeof x==='object'){for(const v of Object.values(x))freeze(v);Object.freeze(x)}return x};
const row=(tier,modes,permissions,routeHint,extra={})=>({tier,modes,permissions,routeHint,...extra});
export const COMMERCIAL_CAPABILITY_VERSION=1;
export const COMMERCIAL_FEATURES=freeze({
 'pos.core':row('free_core',['POS'],[],'Existing POS mode access'),
 'kds.core':row('free_core',['KDS'],[],'Existing KDS account/device and station gate'),
 'cds.core':row('free_core',['CDS'],[],'Existing CDS display-only mode gate'),
 'pos.cash_checkout':row('basic_candidate',['POS'],['pos.order.create','pos.payment.process'],'Existing POST /orders and tender/checkout checks'),
 'pos.shift_open':row('basic_candidate',['POS'],['pos.shift.open'],'Existing POST /shift/open'),
 'pos.shift_close':row('basic_candidate',['POS'],['pos.shift.close'],'Existing POST /shift/close; movement/waste permissions stay separate'),
 'menu.manage':row('basic_candidate',['Dashboard'],['operations.menu'],'Existing products/categories/menu authorization'),
 'menu.read':row('basic_candidate',['POS'],[],'Existing POS products/categories reads'),
 'receipts.standard':row('basic_candidate',['POS'],[],'Existing checkout print policy/jobs; physical permission unchanged'),
 'reports.sales_basic':row('basic_candidate',['Dashboard'],['reporting.sales'],'Existing overview/channels reporting'),
 'reports.items_basic':row('basic_candidate',['Dashboard'],['reporting.items'],'Existing items/modifiers/ingredients reporting'),
 'reports.transactions_basic':row('basic_candidate',['Dashboard'],['reporting.transactions'],'Existing transactions reporting'),
 'reports.payments_basic':row('basic_candidate',['Dashboard'],['reporting.payments'],'Existing payments reporting'),
 'reports.shifts_basic':row('basic_candidate',['Dashboard'],['reporting.shifts'],'Existing shifts reporting'),
 'stock.count_basic':row('basic_candidate',['POS','Dashboard'],['operations.stock.count'],'Existing stock count route'),
 'stock.requisition_basic':row('basic_candidate',['POS','Dashboard'],['operations.stock.requisition'],'Existing requisition route'),
 'purchasing.basic':row('basic_candidate',['Dashboard'],['operations.purchasing'],'Existing purchasing route'),
 'staff.access':row('basic_candidate',['Dashboard'],['administration.staff'],'Existing central staff administration'),
 'devices.manage':row('basic_candidate',['Dashboard'],['administration.devices'],'Existing central device administration'),
 'security.audit_integrity':row('integrity_always',['Dashboard','POS','KDS','CDS'],[],'Existing security/audit controls; not a commercial bypass'),
 'smart_intelligence':row('advanced',['Dashboard'],[],'Existing Intelligence owner-only and operator entitlement, preference/emergency gates',{ownerOnly:true,legacyOperator:true}),
 'deeper_analytics':row('advanced',['Dashboard'],[],'Future precisely classified analytics route required; never remap existing reports blindly',{ownerOnly:true}),
 'automation':row('advanced',['Dashboard'],[],'Future verified worker/service-specific grant and owner controls required',{ownerOnly:true}),
 'insights':row('advanced',['Dashboard'],[],'Future precisely classified insights route required',{ownerOnly:true}),
 'membership':row('unclassified_existing',['Dashboard','POS'],[],'Existing optional membership route and scope'),
 'partners':row('unclassified_existing',['Dashboard','POS'],[],'Existing optional partners route and scope'),
 'online_ordering_integrations':row('unclassified_existing',['Dashboard'],[],'Existing route/integration policy'),
 'recipe_costing_cards':row('unclassified_existing',['Dashboard','POS','KDS'],[],'Existing recipe role/card projection; no assumed premium gate'),
 'advanced_stock':row('unclassified_existing',['Dashboard'],[],'Existing feature/configuration policy'),
 'financial_reporting_depth_exports':row('unclassified_existing',['Dashboard'],[],'Existing P&L/report/export permissions; no financial route remapping'),
 'multi_location':row('unclassified_existing',['Dashboard'],[],'Existing central membership/location rules'),
 'advanced_fraud_analysis_alerts':row('unclassified_existing',['Dashboard'],[],'Existing fraud scope and owner controls; core audit integrity separate'),
 'templates_branding':row('unclassified_existing',['Dashboard'],[],'Existing receipt/template permissions')
});
const appPermission={POS:'applications.pos',KDS:'applications.kds',CDS:'applications.cds',Dashboard:'applications.dashboard'};
const record=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,fields)=>record(v)&&Object.keys(v).every(k=>fields.includes(k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const scopeOk=s=>exact(s,['tenantId','locationId'])&&id(s.tenantId)&&id(s.locationId);
const same=(a,b)=>a?.tenantId===b?.tenantId&&a?.locationId===b?.locationId;
const at=(n)=>Number.isSafeInteger(n)&&n>=0;
const result=(feature,tier,status,reason,extra={})=>({schemaVersion:1,kind:'internal-assessment-not-authorization',policyInstalled:false,feature,tier,status,reason,mayContinueExistingNativeGate:status==='allowed_existing'||status==='keep_existing_policy',grantsNewAccess:false,existingEntitlementsUnchanged:true,requiresNativeAuthorization:true,chargingAvailable:false,...extra});
function principal(ctx,descriptor){
 const {identity:i,scope:s,mode,staffAccessRequired}=ctx;
 if(!record(i)||!id(i.id)&&!(typeof i.id==='string'&&i.id.startsWith('device:'))||i.mustChangeCredential===true||!Array.isArray(i.memberships))return {reason:'identity_unverified'};
 const memberships=i.memberships.filter(m=>m?.tenantId===s.tenantId);
 if(memberships.length!==1||!['Owner','Manager','Staff','Cashier'].includes(memberships[0].role))return {reason:'membership_unverified'};
 const role=memberships[0].role;
 if(i.device){
  const d=i.device;
  if(!record(d)||!id(d.id)||i.id!=='device:'+d.id||!same(d,s)||d.mode!==mode||(d.revokedAt!==undefined&&d.revokedAt!==null)||descriptor.ownerOnly||mode==='Dashboard')return {reason:'device_scope_or_mode_denied'};
  // Central device identity has already checked registry/account/tenant grants;
  // strict staff mode uses account identity rather than a legacy device token.
  if(staffAccessRequired===true)return {reason:'legacy_device_not_allowed_in_strict_mode'};
  return {role,kind:'verified_legacy_device',legacy:true};
 }
 if(!Array.isArray(i.locations)||!i.locations.some(l=>l?.tenantId===s.tenantId&&l.id===s.locationId))return {reason:'location_unverified'};
 if(descriptor.ownerOnly&&role!=='Owner')return {reason:'owner_required'};
 if(!Object.hasOwn(i,'staffAccess')){
  if(staffAccessRequired!==false)return {reason:'staff_access_unavailable'};
  // No new permissions inferred. Preserve ONLY an independently verified
  // native legacy gate which already made the allowed decision.
  return {role,kind:'legacy_account_native_gate_only',legacy:true};
 }
 if(!Array.isArray(i.staffAccess))return {reason:'staff_access_unavailable'};
 const matches=i.staffAccess.filter(e=>e?.tenantId===s.tenantId);
 if(matches.length!==1)return {reason:'staff_access_scope_unverified'};
 const g=matches[0];
 if(!Array.isArray(g.locations)||!g.locations.includes(s.locationId)||!Array.isArray(g.permissions)||g.permissions.some(p=>typeof p!=='string'))return {reason:'staff_access_scope_unverified'};
 const permissions=new Set(g.permissions);
 if(!permissions.has(appPermission[mode])||descriptor.permissions.some(p=>!permissions.has(p)))return {reason:'permission_denied'};
 return {role,kind:'verified_account_permissions',legacy:false};
}
function advancedEntitlement(ctx,descriptor){
 const {entitlement:e,scope:s,nativeGate:g,feature,nowMs}=ctx;
 if(!record(e)||!same(e,s)||e.feature!==feature)return {reason:'entitlement_unavailable_or_scope_mismatch'};
 if(e.source==='legacy_intelligence_operator'){
  if(!exact(e,['source','tenantId','locationId','feature','state','operationalEnabled','emergencyDisabled'])||!descriptor.legacyOperator||g.entitlementAuthority!=='legacy_intelligence_operator')return {reason:'entitlement_authority_mismatch'};
  if(!['active','trial'].includes(e.state)||e.operationalEnabled!==true||e.emergencyDisabled!==false)return {reason:'legacy_entitlement_or_operational_gate_denied'};
  return {provider:e.source,state:e.state,legacy:true};
 }
 if(e.source==='central_entitlement_v1'){
  // Proposed future adapter: no current central implementation is claimed.
  // Its proof must be loaded by a trusted server, never supplied by browser.
  if(!exact(e,['source','tenantId','locationId','feature','verifiedByServer','state','revision','validFromMs','expiresAtMs'])||g.entitlementAuthority!=='central_entitlement_v1'||e.verifiedByServer!==true)return {reason:'entitlement_authority_mismatch'};
  if(!['active','trial'].includes(e.state)||!Number.isSafeInteger(e.revision)||e.revision<1||!at(nowMs)||!at(e.validFromMs)||e.validFromMs>nowMs||!(e.expiresAtMs===null||at(e.expiresAtMs)&&e.expiresAtMs>e.validFromMs&&nowMs<e.expiresAtMs)||e.state==='trial'&&e.expiresAtMs===null)return {reason:'central_entitlement_inactive_or_unverified'};
  return {provider:e.source,state:e.state,revision:e.revision,legacy:false};
 }
 return {reason:'entitlement_authority_unknown'};
}
export function assessCommercialCapability(ctx){
 // All context is trusted server-generated evidence. Reject unknown high-level
 // fields (plan, tier, browser flags, request body). Never expose as an API.
 if(!exact(ctx,['feature','scope','mode','identity','staffAccessRequired','nativeGate','entitlement','nowMs']))return result(null,'unknown','denied','invalid_internal_context');
 const {feature,scope:s,mode,nativeGate:g}=ctx;
 const d=typeof feature==='string'&&Object.hasOwn(COMMERCIAL_FEATURES,feature)?COMMERCIAL_FEATURES[feature]:null;
 if(!d)return result(typeof feature==='string'?feature:null,'unknown','denied','unmapped_feature');
 const ret=(status,reason,more)=>result(feature,d.tier,status,reason,more);
 if(!scopeOk(s)||!d.modes.includes(mode)||typeof ctx.staffAccessRequired!=='boolean')return ret('denied','invalid_scope_or_mode');
 if(!exact(g,['feature','tenantId','locationId','mode','decision','entitlementAuthority'])||!same(g,s)||g.feature!==feature||g.mode!==mode)return ret('denied','native_gate_unverified');
 if(g.decision==='unavailable')return ret('unavailable','native_route_unavailable');
 if(g.decision!=='allow')return ret('denied','native_gate_denied');
 const p=principal(ctx,d);
 if(p.reason)return ret('denied',p.reason);
 const actor={principalKind:p.kind,legacyNativeGateOnly:p.legacy};
 if(d.tier==='advanced'){
  const e=advancedEntitlement(ctx,d);
  if(e.reason)return ret('denied',e.reason,actor);
  return ret('allowed_existing','verified_entitlement_and_native_permission',{...actor,entitlementSource:e.provider,entitlementState:e.state,legacyEntitlementPreserved:e.legacy,centralRegistryOperational:false});
 }
 if(d.tier==='unclassified_existing')return ret('keep_existing_policy','classification_pending_no_new_grant',actor);
 return ret('allowed_existing',d.tier==='free_core'?'free_core_existing_permission':d.tier==='integrity_always'?'integrity_not_paywalled':'basic_candidate_existing_permission',actor);
}
