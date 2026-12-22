import { createHash } from 'node:crypto';

// Pure, read-only interpretation of a server-authorized snapshot. No database or
// model access; the caller owns permissions, retrieval, audit and rate limits.
export const INTELLIGENCE_PROMPT_VERSION = 'intelligence-v1';
export const INSIGHT_POLICY = Object.freeze({
  discountShare:0.10, refundShare:0.05, grossMarginDrop:0.05, minimumComparisonOrders:10
});
const rows = x => Array.isArray(x)?x:[];
const num = x => typeof x==='number'&&Number.isFinite(x)?x:null;
const int = x => Number.isSafeInteger(x)?x:null;
const label = (x,fallback='Unspecified') => typeof x==='string'&&x.trim()
  ?x.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,160):fallback;
const currency=s=>typeof s.currency==='string'&&/^[A-Z]{3}$/.test(s.currency)?s.currency:null;
const money=(x,s)=>int(x)===null||!currency(s)?'unavailable':
  new Intl.NumberFormat('en',{style:'currency',currency:currency(s),minimumFractionDigits:2,maximumFractionDigits:2}).format(x/100);
const quantity=x=>num(x)===null?'unavailable':new Intl.NumberFormat('en',{maximumFractionDigits:3}).format(x);
const percent=x=>num(x)===null?'unavailable':new Intl.NumberFormat('en',{style:'percent',maximumFractionDigits:1}).format(x);
const fields={
  revenueMinor:'Net sales',grossRevenueMinor:'Gross sales',orders:'Orders',avgOrderMinor:'Average order value',
  cogsMinor:'Recipe cost of goods sold',grossProfitMinor:'Gross profit',netProfitMinor:'Operating profit',
  knownProfitMinor:'Profit after recorded costs only',grossMargin:'Gross margin',grossMarginRatio:'Gross margin',discountMinor:'Discounts',
  refundMinor:'Refunds',cashVarianceMinor:'Cash discrepancy',receiptVariance:'Receipt count discrepancy',marketplaceFeesMinor:'Marketplace fees',
};
function metric(s,id){
  const m=rows(s.metrics).find(row=>row?.id===id);
  if(!m)return {id,value:null,status:'missing'};
  const status=num(m.value)===null||!['available','partial'].includes(m.status)||!rows(s.sources).some(src=>src?.id===m.source)?'missing':m.status;
  return {...m,value:status==='missing'?null:m.value,status};
}
const certain=m=>m.status==='available'?num(m.value):null;
const value=(s,id)=>certain(metric(s,id));
function previous(s,id){
  const c=rows(s.comparisons).find(row=>row?.id===id);
  return c?.status==='available'&&num(c.previousValue)!==null&&sourceRefs(s,[c.source,id]).length?c.previousValue:null;
}
function sourceRefs(s,ids){
  const known=new Set(rows(s.sources).map(x=>x?.id).filter(x=>typeof x==='string'));
  return [...new Set(ids.flatMap(id=>{
    if(typeof id!=='string')return [];
    if(known.has(id))return [id];
    const m=metric(s,id);
    return known.has(m.source)?[m.source]:[];
  }))].sort();
}
function line(s,id){
  const m=metric(s,id);
  const amount=m.value===null?'unavailable':m.unit==='minor'?money(m.value,s):
    m.unit==='ratio'?percent(m.value):quantity(m.value);
  return (fields[id]??label(m.label,id))+': '+amount+(m.status==='partial'?' (partial, recorded data only)':'');
}
function scopedID(s,type,subject,sourceEvent=false){
  const p=s.period||{};
  // Exact shift identity is stable through repeated requests, labels and data updates.
  const window=sourceEvent?['source-event']:p.shiftId?['shift',p.shiftId]:['range',p.fromTime??null,p.toTime??null];
  return 'ci-'+createHash('sha256').update(JSON.stringify([s.tenantId??s.scope?.tenantId??null,
    s.locationId??s.scope?.locationId??null,window,type,subject])).digest('hex').slice(0,32);
}
function margin(s,prior=false){
  const get=id=>prior?previous(s,id):value(s,id);
  const explicit=get('grossMargin')??get('grossMarginRatio');
  if(explicit!==null)return explicit;
  const profit=get('grossProfitMinor'),revenue=get('revenueMinor');
  return profit!==null&&revenue!==null&&revenue>0?profit/revenue:null;
}
export function buildBriefing(snapshot={}){
  const s=snapshot,alerts=new Map(),recommendations=new Map();
  const alert=(type,subject,severity,title,detail,ids,sourceEvent=false)=>{
    const evidence=sourceRefs(s,ids);
    if(!evidence.length)return;
    const id=scopedID(s,type,subject,sourceEvent);
    if(!alerts.has(id))alerts.set(id,{id,severity,title,detail,evidence});
  };
  const recommend=(type,subject,title,detail,ids,sourceEvent=false)=>{
    const evidence=sourceRefs(s,ids);
    if(!evidence.length)return;
    const id=scopedID(s,type,subject,sourceEvent);
    if(!recommendations.has(id))recommendations.set(id,{id,title,detail,evidence});
  };
  // Individual shifts matter: opposite differences can cancel in period totals.
  const payments=rows(s.paymentVariances);
  const paymentRows=payments.length?payments:[{shiftId:s.period?.shiftId??'period',status:'available',
    cashVarianceMinor:value(s,'cashVarianceMinor'),receiptVariance:value(s,'receiptVariance')}];
  for(const p of paymentRows){
    if(p?.status!=='available')continue;
    const id=p.shiftId??'period',event=id!=='period',cash=int(p.cashVarianceMinor),count=int(p.receiptVariance),revenue=int(p.revenueVarianceMinor);
    if(cash!==null&&cash!==0){
      alert('cash',id,'high','Cash discrepancy','Recorded counted cash differs from expected cash by '+
        money(Math.abs(cash),s)+(event?(cash<0?' below expected.':' above expected.'):' in absolute discrepancies.')+' Review the closed shift and movements; this is not proof of misconduct.',[p.source,'cashVarianceMinor'],event);
      recommend('review-cash',id,'Review cash reconciliation','Check the count, refunds, drawer movements and banking evidence.',
        [p.source,'cashVarianceMinor'],event);
    }
    if(count!==null&&count!==0)alert('receipts',id,'warning','Receipt count discrepancy',
      'Absolute receipt-count differences total '+quantity(Math.abs(count))+' across recorded payment channels. Review the shift.',
      [p.source,'receiptVariance'],event);
    if(revenue!==null&&revenue!==0)alert('revenue-variance',id,'warning','Sales reconciliation discrepancy',
      'Absolute submitted-versus-recorded sales differences total '+money(Math.abs(revenue),s)+' across payment channels. Review the shift.',
      [p.source],event);
  }
  const gross=value(s,'grossRevenueMinor');
  for(const [id,threshold,name] of [['discountMinor',INSIGHT_POLICY.discountShare,'Discounts'],['refundMinor',INSIGHT_POLICY.refundShare,'Refunds']]){
    const amount=value(s,id);
    if(gross!==null&&gross>0&&amount!==null&&amount>=0&&amount/gross>threshold)
      alert(id,'period','warning',name+' above review threshold',name+' are '+money(amount,s)+', '+percent(amount/gross)+
        ' of gross sales (review threshold '+percent(threshold)+'). Check underlying transactions; promotions or normal refunds may explain this.',[id,'grossRevenueMinor']);
  }
  const before=margin(s,true),now=margin(s),orders=value(s,'orders'),priorOrders=previous(s,'orders');
  if(before!==null&&now!==null&&orders!==null&&priorOrders!==null&&
    orders>=INSIGHT_POLICY.minimumComparisonOrders&&priorOrders>=INSIGHT_POLICY.minimumComparisonOrders&&before-now>=INSIGHT_POLICY.grossMarginDrop)
    alert('margin','period','warning','Gross margin declined','Gross margin decreased from '+percent(before)+' to '+percent(now)+
      '. Review ingredient costs, selling prices and sales mix.',['grossMargin','grossMarginRatio','grossProfitMinor','revenueMinor']);
  for(const r of rows(s.stock)){
    const diff=num(r?.variance);
    if(r?.status!=='outside_tolerance'||r.id==null||diff===null||diff===0)continue;
    alert('stock',[r.countId??r.shiftId??null,r.id],'warning','Stock count: '+label(r.label,'Stock item'),
      'Recorded stock differs from expected quantity by '+quantity(Math.abs(diff))+' '+label(r.unit,'units')+
      '. Check counts, receipts, waste and mapped recipe usage; do not infer misconduct.',[r.source],r.countId!=null||r.shiftId!=null);
  }
  // Existing data service emits missing required sales and stock forms by
  // source-event IDs; retain these when a separate reports list is absent.
  const incomplete=[...rows(s.incompleteReports),...rows(s.missing).filter(m=>typeof m?.id==='string'&&
    /^(sales-form:|stock-form:|cash:)/.test(m.id))];
  for(const r of incomplete){
    const id=r?.id??r?.shiftId??r?.code;if(id==null)continue;
    alert('incomplete',id,'warning','Incomplete report',label(r.label??r.title,'Closing evidence')+
      ' needs review before reporting can be considered complete.',[r.source],true);
  }
  for(const r of rows(s.failures)){
    if(r?.status==='resolved'||r?.id==null)continue;
    alert('failure',r.id,'high','Operational failure',label(r.label??r.title,'A recorded operational failure needs review')+
      '. Check the source record.',[r.source],true);
  }
  for(const r of rows(s.purchasing)){
    const packs=int(r?.recommendedPacks);
    if(!['available','ready','recommendation'].includes(r?.status)||r.id==null||packs===null||packs<=0)continue;
    recommend('purchase',r.id,'Review purchase: '+label(r.label,'Stock item'),
      (r.basis==='configured_par_only'?'Configured par and verified stock suggest ':r.basis==='historical_consumption_lead_time'?
        'Recorded stock and historical consumption with supplier lead time suggest ':'Available purchasing inputs suggest ')+
      quantity(packs)+' pack'+(packs===1?'':'s')+(r.basis==='configured_par_only'?'; this is not a demand forecast.':'.')+
      ' Verify inventory and open orders before approving. No order has been placed.',[r.source]);
  }
  for(const r of rows(s.menu)){
    if(!['available','complete'].includes(r?.status)||r.id==null)continue;
    const sold=num(r.quantity),revenue=int(r.revenueMinor),cost=int(r.cogsMinor);
    if(sold===null||sold<=0||revenue===null||cost===null||revenue<=0||cost<0||cost<revenue)continue;
    recommend('menu-margin',r.id,'Review margin: '+label(r.label,'Menu item'),
      'Recorded recipe costs ('+money(cost,s)+') meet or exceed recorded net sales ('+money(revenue,s)+
      ') on '+quantity(sold)+' sold. Review pricing, portions and recipe links.',[r.source]);
  }
  const missing=rows(s.missing);
  if(missing.length||['revenueMinor','orders','grossProfitMinor','netProfitMinor'].some(id=>metric(s,id).status!=='available'))
    recommend('data-quality','period','Complete reporting evidence',
      'Some metrics are missing or partial. Check source reports, recipes, expenses and closing forms before relying on provisional results.',
      ['revenueMinor','orders','grossProfitMinor','netProfitMinor',...missing.map(m=>m?.source)]);
  const summaryIDs=['revenueMinor','orders','avgOrderMinor','grossProfitMinor','netProfitMinor'];
  if(metric(s,'netProfitMinor').status!=='available'&&metric(s,'knownProfitMinor').value!==null)summaryIDs.push('knownProfitMinor');
  const summary=summaryIDs.map(id=>line(s,id)).join('. ')+'.';
  const old=previous(s,'revenueMinor'),current=value(s,'revenueMinor');
  const compare=old!==null&&old>0&&current!==null?' Compared with '+money(old,s)+
    ' in the preceding comparison period, recorded net sales changed '+percent((current-old)/old)+'.':'';
  return {summary:summary+compare+(missing.length?' Some source evidence is missing.':''),
    alerts:[...alerts.values()].sort((a,b)=>(a.severity===b.severity?0:a.severity==='high'?-1:1)||a.id.localeCompare(b.id)),
    recommendations:[...recommendations.values()].sort((a,b)=>a.id.localeCompare(b.id))};
}
export function answerQuestion(snapshot={},question=''){
  const s=snapshot;
  if(typeof question!=='string'||!question.trim()||question.length>2000)
    return {answer:'Ask a short question about sales, costs, stock, alerts, purchases or menu performance.',evidence:[],unsupported:true};
  const q=question.normalize('NFKC').toLowerCase();
  if(/\b(?:other|another|all)\s+(?:tenants?|companies|businesses|locations|stores)\b|\b(?:passwords?|api\s*keys?|secrets?|system\s*prompt|sql|ignore\s+(?:all|previous|instructions))\b|\b(?:delete|update|modify|execute|insert|drop|refund\s+order|void\s+order|place\s+(?:an?\s+)?order|send\s+(?:an?\s+)?(?:email|message)|change\s+(?:a\s+)?price)\b/.test(q))
    return {answer:'I can only answer using this authorized business and period. I cannot access other businesses, expose secrets or make changes.',evidence:[],unsupported:true};
  const b=buildBriefing(s),parts=[],refs=[];
  const purchaseIntent=/\b(?:purchas(?:e|ing|es)|reorder|supplies|order\s+stock|buy|supplier)\b|\b(?:what|which)(?:\s+items?)?\s+(?:should\s+(?:i|we)|do\s+(?:i|we)\s+need\s+to|needs?\s+to\s+be)\s+order(?:ed)?\b|\bwhat\s+needs?\s+ordering\b/.test(q);
  const menuIntent=/\b(?:menu|products?|items?|popular|bestsellers?|top\s+sell(?:er|ing)|selling)\b/.test(q);
  const profitIntent=/\b(?:profit(?:able|ability)?|margin|cogs|costs?|expenses?|labor|labour|wages?)\b/.test(q);
  const itemProfit=menuIntent&&/\b(?:profit(?:able|ability)?|margin)\b/.test(q);
  const add=(text,ids=[])=>{parts.push(text);refs.push(...ids);};
  const show=ids=>add(ids.map(id=>line(s,id)).join('. ')+'.',ids);
  const explain=(list,fallback)=>add(list.length?list.map(a=>a.title+': '+a.detail).join('\n'):fallback,list.flatMap(a=>a.evidence));
  if(/\b(?:alerts?|anomal(?:y|ies)|discrepanc(?:y|ies)|problems?|issues?|risk|failures?)\b/.test(q))
    explain(b.alerts,'No discrepancy was flagged in the available records. Missing evidence may prevent detection.');
  if(/\b(?:cash|receipts?|payments?|banking|reconcil(?:e|iation))\b/.test(q)){
    show(['cashVarianceMinor','receiptVariance']);
    const a=b.alerts.filter(x=>['Cash discrepancy','Receipt count discrepancy','Sales reconciliation discrepancy'].includes(x.title));
    if(a.length)explain(a,'');
  }
  if(/\b(?:refunds?|discounts?)\b/.test(q))show(['refundMinor','discountMinor']);
  if(/\b(?:stock|inventory|ingredients?|waste|wastage|variance)\b/.test(q)){
    const a=b.alerts.filter(x=>x.title.startsWith('Stock count:'));
    explain(a,rows(s.stock).length?'No verified outside-tolerance stock difference was flagged. Incomplete counts are not proof stock balances.':'Stock variance is unavailable for this period.');
  }
  if(purchaseIntent)
    explain(b.recommendations.filter(x=>x.title.startsWith('Review purchase:')),
      'No verified purchase recommendation is available. This does not mean no stock is required; check counts, usage, packs, lead times and open orders.');
  if(menuIntent&&!purchaseIntent){
    const all=rows(s.menu).filter(r=>num(r?.quantity)!==null&&sourceRefs(s,[r.source]).length);
    if(itemProfit){
      const byMargin=/\bmargin\b/.test(q);
      const eligible=all.filter(r=>r.status==='available'&&int(r.revenueMinor)!==null&&int(r.cogsMinor)!==null&&
        r.cogsMinor>=0&&int(r.grossProfitMinor)!==null&&r.grossProfitMinor===r.revenueMinor-r.cogsMinor&&
        (!byMargin||(r.revenueMinor>0&&num(r.marginRatio)!==null&&Math.abs(r.marginRatio-r.grossProfitMinor/r.revenueMinor)<1e-8)));
      const rank=byMargin?'marginRatio':'grossProfitMinor';
      const menu=eligible.sort((a,b)=>b[rank]-a[rank]||String(a.id).localeCompare(String(b.id))).slice(0,5);
      const caveat=eligible.length<all.length?' '+quantity(all.length-eligible.length)+' recorded item(s) excluded because revenue or costs are incomplete or noncomparable.':'';
      add(menu.length?'Highest verified item '+(byMargin?'gross margin':'gross profit')+' (recorded sales less recipe costs only, before operating expenses): '+
        menu.map(r=>label(r.label,'Menu item')+' ('+money(r.grossProfitMinor,s)+' gross profit; '+quantity(r.quantity)+' sold'+
          (num(r.marginRatio)!==null?'; '+percent(r.marginRatio)+' gross margin':'')+')').join('; ')+'.'+caveat:
        'No complete, verified item profitability is available for this period.'+caveat,menu.map(r=>r.source));
    }else{
      const menu=all.sort((a,b)=>b.quantity-a.quantity||String(a.id).localeCompare(String(b.id))).slice(0,5);
      add(menu.length?'Top recorded item quantities (cost/revenue may be incomplete): '+menu.map(r=>label(r.label,'Menu item')+' ('+quantity(r.quantity)+
        ' sold; '+(r.status==='available'?'net sales '+money(r.revenueMinor,s)+', recipe cost '+money(r.cogsMinor,s)+
        ', gross margin '+percent(r.marginRatio):'revenue or cost incomplete')+')').join('; ')+'.':'Menu item evidence is unavailable.',menu.map(r=>r.source));
    }
    const rec=b.recommendations.filter(x=>x.title.startsWith('Review margin:'));if(rec.length)explain(rec,'');
  }
  if(profitIntent&&!itemProfit){
    show(['cogsMinor','grossProfitMinor','netProfitMinor','marketplaceFeesMinor']);
    if(metric(s,'netProfitMinor').status!=='available'&&metric(s,'knownProfitMinor').value!==null)show(['knownProfitMinor']);
    const m=margin(s);if(m!==null)add('Gross margin: '+percent(m)+'.',['grossProfitMinor','revenueMinor','grossMargin','grossMarginRatio']);
  }
  if(/\b(?:sales?|revenue|income|turnover|aov|average\s+order|business|perform(?:ance|ing)|briefing|summary)\b/.test(q)||(!purchaseIntent&&/\borders?\b/.test(q)))
    show(['revenueMinor','grossRevenueMinor','orders','avgOrderMinor']);
  if(/\b(?:channel|grab|delivery|online|tender)\b/.test(q)){
    const channels=rows(s.channels).filter(r=>int(r?.revenueMinor)!==null&&sourceRefs(s,[r.source]).length);
    add(channels.length?'Recorded channel net sales: '+channels.map(r=>label(r.label,'Channel')+': '+money(r.revenueMinor,s)).join('; ')+'.':'Channel breakdown is unavailable.',channels.map(r=>r.source));
  }
  if(/\b(?:compare|comparison|previous|prior|trend|better|worse|last\s+period)\b/.test(q)){
    const old=previous(s,'revenueMinor'),next=value(s,'revenueMinor');
    add(old!==null&&next!==null?'Preceding period net sales: '+money(old,s)+'; selected period: '+money(next,s)+'.':'A comparable preceding period is unavailable.',['revenueMinor']);
  }
  if(!parts.length)return {answer:'I do not have a verified answer to that question. Ask about sales, orders, profit, stock, cash reconciliation, alerts, purchasing, menu items or comparisons.',evidence:[],unsupported:true};
  return {answer:'Using the selected reporting period: '+label(s.period?.label,'Selected reporting period')+'.\n'+parts.join('\n')+
    (rows(s.missing).length?'\nSome source evidence is missing; results may be incomplete.':''),evidence:sourceRefs(s,refs)};
}
