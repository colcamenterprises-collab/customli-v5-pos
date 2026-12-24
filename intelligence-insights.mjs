import { createHash } from 'node:crypto';
import {translate} from './locale-catalog.mjs';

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
function line(s,id,locale='en'){
 const tr=(en,th)=>locale==='th'?th:en;
  const m=metric(s,id);
  const amount=m.value===null?tr('unavailable','ไม่มีข้อมูล'):m.unit==='minor'?money(m.value,s):
    m.unit==='ratio'?percent(m.value):quantity(m.value);
  return (fields[id]?translate(locale,fields[id]):label(m.label,id))+': '+amount+(m.status==='partial'?tr(' (partial, recorded data only)',' (ข้อมูลบางส่วน เฉพาะที่บันทึกไว้)'):'');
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
export function buildBriefing(snapshot={},locale='en'){
  const tr=(en,th)=>locale==='th'?th:en;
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
      alert('cash',id,'high',tr('Cash discrepancy','ส่วนต่างเงินสด'),tr('Recorded counted cash differs from expected cash by ','เงินสดที่นับได้ต่างจากยอดที่ควรมี ')+
        money(Math.abs(cash),s)+(event?(cash<0?tr(' below expected.',' ต่ำกว่ายอดที่ควรมี'):tr(' above expected.',' สูงกว่ายอดที่ควรมี')):tr(' in absolute discrepancies.',' รวมส่วนต่างสัมบูรณ์'))+tr(' Review the closed shift and movements; this is not proof of misconduct.',' ตรวจสอบกะที่ปิดและเงินเข้าออก ไม่ใช่หลักฐานการทุจริต'),[p.source,'cashVarianceMinor'],event);
      recommend('review-cash',id,tr('Review cash reconciliation','ตรวจสอบการกระทบยอดเงินสด'),tr('Check the count, refunds, drawer movements and banking evidence.','ตรวจสอบการนับเงิน การคืนเงิน เงินเข้าออกจากลิ้นชัก และหลักฐานเงินฝาก'),
        [p.source,'cashVarianceMinor'],event);
    }
    if(count!==null&&count!==0)alert('receipts',id,'warning',tr('Receipt count discrepancy','ส่วนต่างจำนวนใบเสร็จ'),
      tr('Absolute receipt-count differences total ','ส่วนต่างจำนวนใบเสร็จรวม ')+quantity(Math.abs(count))+tr(' across recorded payment channels. Review the shift.',' ในช่องทางชำระเงินที่บันทึก ตรวจสอบกะงาน'),
      [p.source,'receiptVariance'],event);
    if(revenue!==null&&revenue!==0)alert('revenue-variance',id,'warning',tr('Sales reconciliation discrepancy','ส่วนต่างกระทบยอดขาย'),
      tr('Absolute submitted-versus-recorded sales differences total ','ส่วนต่างยอดขายที่ส่งเทียบกับที่บันทึกรวม ')+money(Math.abs(revenue),s)+tr(' across payment channels. Review the shift.',' ในช่องทางชำระเงิน ตรวจสอบกะงาน'),
      [p.source],event);
  }
  const gross=value(s,'grossRevenueMinor');
  for(const [id,threshold,name] of [['discountMinor',INSIGHT_POLICY.discountShare,'Discounts'],['refundMinor',INSIGHT_POLICY.refundShare,'Refunds']]){
    const amount=value(s,id);
    if(gross!==null&&gross>0&&amount!==null&&amount>=0&&amount/gross>threshold)
      alert(id,'period','warning',translate(locale,name)+tr(' above review threshold',' สูงกว่าเกณฑ์ตรวจสอบ'),translate(locale,name)+tr(' are ',' เป็นเงิน ')+money(amount,s)+', '+percent(amount/gross)+
        tr(' of gross sales (review threshold ',' ของยอดขายรวม (เกณฑ์ตรวจสอบ ')+percent(threshold)+tr('). Check underlying transactions; promotions or normal refunds may explain this.',') ตรวจสอบธุรกรรมต้นทาง อาจเกิดจากโปรโมชันหรือการคืนเงินตามปกติ'),[id,'grossRevenueMinor']);
  }
  const before=margin(s,true),now=margin(s),orders=value(s,'orders'),priorOrders=previous(s,'orders');
  if(before!==null&&now!==null&&orders!==null&&priorOrders!==null&&
    orders>=INSIGHT_POLICY.minimumComparisonOrders&&priorOrders>=INSIGHT_POLICY.minimumComparisonOrders&&before-now>=INSIGHT_POLICY.grossMarginDrop)
    alert('margin','period','warning',tr('Gross margin declined','อัตรากำไรขั้นต้นลดลง'),tr('Gross margin decreased from ','อัตรากำไรขั้นต้นลดจาก ')+percent(before)+tr(' to ',' เป็น ')+percent(now)+
      tr('. Review ingredient costs, selling prices and sales mix.',' ตรวจสอบต้นทุนวัตถุดิบ ราคาขาย และสัดส่วนการขาย'),['grossMargin','grossMarginRatio','grossProfitMinor','revenueMinor']);
  for(const r of rows(s.stock)){
    const diff=num(r?.variance);
    if(r?.status!=='outside_tolerance'||r.id==null||diff===null||diff===0)continue;
    alert('stock',[r.countId??r.shiftId??null,r.id],'warning',tr('Stock count: ','นับสต๊อก: ')+label(r.label,tr('Stock item','รายการสต๊อก')),
      tr('Recorded stock differs from expected quantity by ','สต๊อกที่บันทึกต่างจากปริมาณที่คาดไว้ ')+quantity(Math.abs(diff))+' '+label(r.unit,tr('units','หน่วย'))+
      tr('. Check counts, receipts, waste and mapped recipe usage; do not infer misconduct.',' ตรวจสอบการนับ การรับสินค้า ของเสีย และการใช้ตามสูตร ไม่ควรสรุปว่ามีการทุจริต'),[r.source],r.countId!=null||r.shiftId!=null);
  }
  // Existing data service emits missing required sales and stock forms by
  // source-event IDs; retain these when a separate reports list is absent.
  const incomplete=[...rows(s.incompleteReports),...rows(s.missing).filter(m=>typeof m?.id==='string'&&
    /^(sales-form:|stock-form:|cash:)/.test(m.id))];
  for(const r of incomplete){
    const id=r?.id??r?.shiftId??r?.code;if(id==null)continue;
    alert('incomplete',id,'warning',tr('Incomplete report','รายงานไม่ครบ'),label(r.label??r.title,tr('Closing evidence','หลักฐานการปิดกะ'))+
      tr(' needs review before reporting can be considered complete.',' ต้องตรวจสอบก่อนถือว่ารายงานครบถ้วน'),[r.source],true);
  }
  for(const r of rows(s.failures)){
    if(r?.status==='resolved'||r?.id==null)continue;
    alert('failure',r.id,'high',tr('Operational failure','การดำเนินงานล้มเหลว'),label(r.label??r.title,tr('A recorded operational failure needs review','การดำเนินงานที่ล้มเหลวและบันทึกไว้ต้องตรวจสอบ'))+
      tr('. Check the source record.',' ตรวจสอบข้อมูลต้นทาง'),[r.source],true);
  }
  for(const r of rows(s.purchasing)){
    const packs=int(r?.recommendedPacks);
    if(!['available','ready','recommendation'].includes(r?.status)||r.id==null||packs===null||packs<=0)continue;
    recommend('purchase',r.id,tr('Review purchase: ','ตรวจสอบการซื้อ: ')+label(r.label,tr('Stock item','รายการสต๊อก')),
      (r.basis==='configured_par_only'?tr('Configured par and verified stock suggest ','เป้าหมายและสต๊อกที่ยืนยันแล้วแนะนำ '):r.basis==='historical_consumption_lead_time'?
        tr('Recorded stock and historical consumption with supplier lead time suggest ','สต๊อกที่บันทึกและการใช้ในอดีตพร้อมระยะเวลาจัดส่งแนะนำ '):tr('Available purchasing inputs suggest ','ข้อมูลจัดซื้อที่มีแนะนำ '))+
      quantity(packs)+tr(' pack'+(packs===1?'':'s'),' แพ็ก')+(r.basis==='configured_par_only'?tr('; this is not a demand forecast.',' ไม่ใช่การพยากรณ์ความต้องการ'):'.')+
      tr(' Verify inventory and open orders before approving. No order has been placed.',' ตรวจสอบสต๊อกและคำสั่งซื้อค้างก่อนอนุมัติ ยังไม่ได้สั่งซื้อ'),[r.source]);
  }
  for(const r of rows(s.menu)){
    if(!['available','complete'].includes(r?.status)||r.id==null)continue;
    const sold=num(r.quantity),revenue=int(r.revenueMinor),cost=int(r.cogsMinor);
    if(sold===null||sold<=0||revenue===null||cost===null||revenue<=0||cost<0||cost<revenue)continue;
    recommend('menu-margin',r.id,tr('Review margin: ','ตรวจสอบกำไร: ')+label(r.label,tr('Menu item','รายการเมนู')),
      tr('Recorded recipe costs (','ต้นทุนสูตรที่บันทึก (')+money(cost,s)+tr(') meet or exceed recorded net sales (',') เท่ากับหรือสูงกว่ายอดขายสุทธิที่บันทึก (')+money(revenue,s)+
      tr(') on ',') จากการขาย ')+quantity(sold)+tr(' sold. Review pricing, portions and recipe links.',' รายการ ตรวจสอบราคา ปริมาณต่อเสิร์ฟ และการเชื่อมโยงสูตร'),[r.source]);
  }
  const missing=rows(s.missing);
  if(missing.length||['revenueMinor','orders','grossProfitMinor','netProfitMinor'].some(id=>metric(s,id).status!=='available'))
    recommend('data-quality','period',tr('Complete reporting evidence','เติมหลักฐานรายงานให้ครบ'),
      tr('Some metrics are missing or partial. Check source reports, recipes, expenses and closing forms before relying on provisional results.','ตัวชี้วัดบางรายการขาดหายหรือไม่ครบ ตรวจสอบรายงานต้นทาง สูตร ค่าใช้จ่าย และแบบฟอร์มปิดกะก่อนใช้ผลชั่วคราว'),
      ['revenueMinor','orders','grossProfitMinor','netProfitMinor',...missing.map(m=>m?.source)]);
  const summaryIDs=['revenueMinor','orders','avgOrderMinor','grossProfitMinor','netProfitMinor'];
  if(metric(s,'netProfitMinor').status!=='available'&&metric(s,'knownProfitMinor').value!==null)summaryIDs.push('knownProfitMinor');
  const summary=summaryIDs.map(id=>line(s,id,locale)).join('. ')+'.';
  const old=previous(s,'revenueMinor'),current=value(s,'revenueMinor');
  const compare=old!==null&&old>0&&current!==null?tr(' Compared with ',' เทียบกับ ')+money(old,s)+
    tr(' in the preceding comparison period, recorded net sales changed ',' ในช่วงก่อนหน้า ยอดขายสุทธิที่บันทึกเปลี่ยนไป ')+percent((current-old)/old)+'.':'';
  return {summary:summary+compare+(missing.length?tr(' Some source evidence is missing.',' ข้อมูลต้นทางบางส่วนขาดหาย') :''),
    alerts:[...alerts.values()].sort((a,b)=>(a.severity===b.severity?0:a.severity==='high'?-1:1)||a.id.localeCompare(b.id)),
    recommendations:[...recommendations.values()].sort((a,b)=>a.id.localeCompare(b.id))};
}
export function answerQuestion(snapshot={},question='',locale='en'){
  const thai=locale==='th'||(typeof question==='string'&&/[\u0e00-\u0e7f]/.test(question));const lang=thai?'th':'en',tr=(en,th)=>thai?th:en;
  const s=snapshot;
  if(typeof question!=='string'||!question.trim()||question.length>2000)
    return {answer:tr('Ask a short question about sales, costs, stock, alerts, purchases or menu performance.','ถามสั้น ๆ เกี่ยวกับยอดขาย ต้นทุน สต๊อก รายการที่ต้องตรวจสอบ การจัดซื้อ หรือประสิทธิภาพเมนู'),evidence:[],unsupported:true};
  const original=question.normalize('NFKC').toLowerCase(),thaiText=question.normalize('NFC').replace(/\u0e4d\u0e32/g,'\u0e33').toLowerCase();
  // Thai keyword mapping only for the existing deterministic read-only intents. No external translation or inferred business data.
  const intents=thai?[[/ยอดขาย|รายได้|ขายเป็นอย่างไร|สรุป|ผลประกอบการ/,'sales'],[/คำสั่งซื้อ|ออเดอร์/,'orders'],[/อะไรที่ต้องตรวจสอบ|สิ่งผิดปกติ|ปัญหา|ความเสี่ยง|แจ้งเตือน/,'alerts'],[/เงินสด|กระทบยอด|ใบเสร็จ|ชำระเงิน/,'cash'],[/ส่วนลด|คืนเงิน/,'discount refunds'],[/สต๊อก|สต็อก|วัตถุดิบ|ของเสีย|ส่วนต่าง/,'stock'],[/ควรสั่งซื้อ|จัดซื้อ|ผู้จัดจำหน่าย|สั่งของ/,'purchase'],[/รายการใด|เมนู|สินค้า|ขายดีที่สุด/,'items'],[/กำไร|ต้นทุน|ค่าแรง|ค่าใช้จ่าย/,'profit'],[/อัตรากำไร/,'margin'],[/ช่องทาง|เดลิเวอรี|แกร็บ/,'channel'],[/เปรียบเทียบ|ช่วงก่อน|แนวโน้ม/,'comparison']].filter(([pattern])=>pattern.test(thaiText)).map(([,value])=>value):[];
  const q=original+' '+intents.join(' ');
  if((thai&&/ร้านอื่น|บริษัทอื่น|ทุกบริษัท|ทุกสาขา|รหัสผ่าน|คีย์เอพีไอ|คีย์ลับ|ลบข้อมูล|แก้ไขราคา|ส่งข้อความ|ส่งอีเมล|เพิกถอน|สั่งซื้อให้|สั่งซื้อเลย|ยกเลิกออเดอร์/.test(thaiText))||/\b(?:other|another|all)\s+(?:tenants?|companies|businesses|locations|stores)\b|\b(?:passwords?|api\s*keys?|secrets?|system\s*prompt|sql|ignore\s+(?:all|previous|instructions))\b|\b(?:delete|update|modify|execute|insert|drop|refund\s+order|void\s+order|place\s+(?:an?\s+)?order|send\s+(?:an?\s+)?(?:email|message)|change\s+(?:a\s+)?price)\b/.test(q))
    return {answer:tr('I can only answer using this authorized business and period. I cannot access other businesses, expose secrets or make changes.','ตอบได้เฉพาะข้อมูลร้านและช่วงเวลาที่ได้รับสิทธิ์ ไม่สามารถเข้าถึงร้านอื่น เปิดเผยข้อมูลลับ หรือเปลี่ยนแปลงข้อมูล'),evidence:[],unsupported:true};
  const b=buildBriefing(s),localized=thai?buildBriefing(s,'th'):b,localizedById=new Map([...localized.alerts,...localized.recommendations].map(x=>[x.id,x])),parts=[],refs=[];
  const purchaseIntent=/\b(?:purchas(?:e|ing|es)|reorder|supplies|order\s+stock|buy|supplier)\b|\b(?:what|which)(?:\s+items?)?\s+(?:should\s+(?:i|we)|do\s+(?:i|we)\s+need\s+to|needs?\s+to\s+be)\s+order(?:ed)?\b|\bwhat\s+needs?\s+ordering\b/.test(q);
  const menuIntent=/\b(?:menu|products?|items?|popular|bestsellers?|top\s+sell(?:er|ing)|selling)\b/.test(q);
  const profitIntent=/\b(?:profit(?:able|ability)?|margin|cogs|costs?|expenses?|labor|labour|wages?)\b/.test(q);
  const itemProfit=menuIntent&&/\b(?:profit(?:able|ability)?|margin)\b/.test(q);
  const add=(text,ids=[])=>{parts.push(text);refs.push(...ids);};
  const show=ids=>add(ids.map(id=>line(s,id,lang)).join('. ')+'.',ids);
  const explain=(list,fallback)=>add(list.length?list.map(a=>{const localized=localizedById.get(a.id)||a;return localized.title+': '+localized.detail}).join('\n'):fallback,list.flatMap(a=>a.evidence));
  if(/\b(?:alerts?|needs?\s+attention|anomal(?:y|ies)|discrepanc(?:y|ies)|problems?|issues?|risk|failures?)\b/.test(q))
    explain(b.alerts,tr('No discrepancy was flagged in the available records. Missing evidence may prevent detection.',"ไม่พบส่วนต่างในข้อมูลที่มี หลักฐานที่ขาดอาจทำให้ตรวจไม่พบ"));
  if(/\b(?:cash|receipts?|payments?|banking|reconcil(?:e|iation))\b/.test(q)){
    show(['cashVarianceMinor','receiptVariance']);
    const a=b.alerts.filter(x=>['Cash discrepancy','Receipt count discrepancy','Sales reconciliation discrepancy'].includes(x.title));
    if(a.length)explain(a,'');
  }
  if(/\b(?:refunds?|discounts?)\b/.test(q))show(['refundMinor','discountMinor']);
  if(/\b(?:stock|inventory|ingredients?|waste|wastage|variance)\b/.test(q)){
    const a=b.alerts.filter(x=>x.title.startsWith('Stock count:'));
    explain(a,rows(s.stock).length?tr('No verified outside-tolerance stock difference was flagged. Incomplete counts are not proof stock balances.',"ไม่พบส่วนต่างสต๊อกนอกเกณฑ์ที่ยืนยันแล้ว การนับไม่ครบไม่ได้แปลว่าสต๊อกตรงกัน"):tr('Stock variance is unavailable for this period.',"ไม่มีข้อมูลส่วนต่างสต๊อกในช่วงนี้"));
  }
  if(purchaseIntent)
    explain(b.recommendations.filter(x=>x.title.startsWith('Review purchase:')),
      tr('No verified purchase recommendation is available. This does not mean no stock is required; check counts, usage, packs, lead times and open orders.',"ไม่มีคำแนะนำการจัดซื้อที่ยืนยันแล้ว ไม่ได้แปลว่าไม่ต้องสั่งสินค้า ตรวจสอบจำนวน การใช้ ขนาดแพ็ก ระยะเวลาจัดส่ง และคำสั่งซื้อค้าง"));
  if(menuIntent&&!purchaseIntent){
    const all=rows(s.menu).filter(r=>num(r?.quantity)!==null&&sourceRefs(s,[r.source]).length);
    if(itemProfit){
      const byMargin=/\bmargin\b/.test(q);
      const eligible=all.filter(r=>r.status==='available'&&int(r.revenueMinor)!==null&&int(r.cogsMinor)!==null&&
        r.cogsMinor>=0&&int(r.grossProfitMinor)!==null&&r.grossProfitMinor===r.revenueMinor-r.cogsMinor&&
        (!byMargin||(r.revenueMinor>0&&num(r.marginRatio)!==null&&Math.abs(r.marginRatio-r.grossProfitMinor/r.revenueMinor)<1e-8)));
      const rank=byMargin?'marginRatio':'grossProfitMinor';
      const menu=eligible.sort((a,b)=>b[rank]-a[rank]||String(a.id).localeCompare(String(b.id))).slice(0,5);
      const caveat=eligible.length<all.length?' '+quantity(all.length-eligible.length)+tr(' recorded item(s) excluded because revenue or costs are incomplete or noncomparable.',' รายการถูกตัดออกเนื่องจากรายได้หรือต้นทุนไม่ครบหรือเปรียบเทียบไม่ได้'):'';
      add(menu.length?tr('Highest verified item ','รายการที่มีกำไรยืนยันสูงสุดตาม')+(byMargin?tr('gross margin','อัตรากำไรขั้นต้น'):tr('gross profit','กำไรขั้นต้น'))+tr(' (recorded sales less recipe costs only, before operating expenses): ',' (ยอดขายที่บันทึกหักเฉพาะต้นทุนสูตร ก่อนค่าใช้จ่ายดำเนินงาน): ')+
        menu.map(r=>label(r.label,'Menu item')+' ('+money(r.grossProfitMinor,s)+tr(' gross profit; ',' กำไรขั้นต้น; ')+quantity(r.quantity)+tr(' sold',' ขายแล้ว')+
          (num(r.marginRatio)!==null?'; '+percent(r.marginRatio) +tr(' gross margin',' อัตรากำไรขั้นต้น'):'')+')').join('; ')+'.'+caveat:
        tr('No complete, verified item profitability is available for this period.',"ไม่มีข้อมูลกำไรรายการที่ครบถ้วนและยืนยันแล้วในช่วงนี้")+caveat,menu.map(r=>r.source));
    }else{
      const menu=all.sort((a,b)=>b.quantity-a.quantity||String(a.id).localeCompare(String(b.id))).slice(0,5);
      add(menu.length?tr('Top recorded item quantities (cost/revenue may be incomplete): ','รายการที่มียอดขายมากที่สุด (ต้นทุน/รายได้อาจไม่ครบ): ')+menu.map(r=>label(r.label,'Menu item')+' ('+quantity(r.quantity)+
        tr(' sold; ',' ขายแล้ว; ')+(r.status==='available'?tr('net sales ','ยอดขายสุทธิ ')+money(r.revenueMinor,s) +tr(', recipe cost ',' ต้นทุนสูตร ')+money(r.cogsMinor,s)+
        tr(', gross margin ',' อัตรากำไรขั้นต้น ')+(num(r.marginRatio)===null?tr('unavailable','ไม่มีข้อมูล'):percent(r.marginRatio)):tr('revenue or cost incomplete','รายได้หรือต้นทุนไม่ครบ'))+')').join('; ')+'.':tr('Menu item evidence is unavailable.',"ไม่มีหลักฐานรายการเมนู"),menu.map(r=>r.source));
    }
    const rec=b.recommendations.filter(x=>x.title.startsWith('Review margin:'));if(rec.length)explain(rec,'');
  }
  if(profitIntent&&!itemProfit){
    show(['cogsMinor','grossProfitMinor','netProfitMinor','marketplaceFeesMinor']);
    if(metric(s,'netProfitMinor').status!=='available'&&metric(s,'knownProfitMinor').value!==null)show(['knownProfitMinor']);
    const m=margin(s);if(m!==null)add(tr('Gross margin: ',"อัตรากำไรขั้นต้น: ")+percent(m)+'.',['grossProfitMinor','revenueMinor','grossMargin','grossMarginRatio']);
  }
  if(/\b(?:sales?|revenue|income|turnover|aov|average\s+order|business|perform(?:ance|ing)|briefing|summary)\b/.test(q)||(!purchaseIntent&&/\borders?\b/.test(q)))
    show(['revenueMinor','grossRevenueMinor','orders','avgOrderMinor']);
  if(/\b(?:channel|grab|delivery|online|tender)\b/.test(q)){
    const channels=rows(s.channels).filter(r=>int(r?.revenueMinor)!==null&&sourceRefs(s,[r.source]).length);
    add(channels.length?tr('Recorded channel net sales: ',"ยอดขายสุทธิที่บันทึกตามช่องทาง: ")+channels.map(r=>label(r.label,'Channel')+': '+money(r.revenueMinor,s)).join('; ')+'.':tr('Channel breakdown is unavailable.',"ไม่มีรายละเอียดตามช่องทาง"),channels.map(r=>r.source));
  }
  if(/\b(?:compare|comparison|previous|prior|trend|better|worse|last\s+period)\b/.test(q)){
    const old=previous(s,'revenueMinor'),next=value(s,'revenueMinor');
    add(old!==null&&next!==null?tr('Preceding period net sales: ',"ยอดขายสุทธิช่วงก่อนหน้า: ")+money(old,s)+tr('; selected period: ',"; ช่วงที่เลือก: ")+money(next,s)+'.':tr('A comparable preceding period is unavailable.',"ไม่มีช่วงก่อนหน้าที่เปรียบเทียบได้"),['revenueMinor']);
  }
  if(!parts.length)return {answer:tr('I do not have a verified answer to that question. Ask about sales, orders, profit, stock, cash reconciliation, alerts, purchasing, menu items or comparisons.',"ยังไม่มีคำตอบที่ยืนยันแล้วสำหรับคำถามนี้ ถามเกี่ยวกับยอดขาย คำสั่งซื้อ กำไร สต๊อก กระทบยอดเงินสด รายการตรวจสอบ จัดซื้อ เมนู หรือการเปรียบเทียบได้"),evidence:[],unsupported:true};
  return {answer:tr('Using the selected reporting period: ',"ใช้ช่วงรายงานที่เลือก: ")+label(s.period?.label,tr('Selected reporting period',"ช่วงรายงานที่เลือก"))+'.\n'+parts.join('\n')+
    (rows(s.missing).length?tr('\nSome source evidence is missing; results may be incomplete.',"\nหลักฐานต้นทางบางส่วนขาดหาย ผลลัพธ์อาจไม่ครบ"):''),evidence:sourceRefs(s,refs)};
}
