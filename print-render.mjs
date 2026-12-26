import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
if(process.env.V5_DATA_DIR){process.env.XDG_CACHE_HOME=path.join(process.env.V5_DATA_DIR,'font-cache');mkdirSync(process.env.XDG_CACHE_HOME,{recursive:true});}
process.env.FONTCONFIG_FILE ||= fileURLToPath(new URL('./fonts/fonts.conf',import.meta.url));
import sharp from 'sharp';
import QRCode from 'qrcode';
import {fail} from './print-model.mjs';
import {receiptLanguage,receiptText} from './receipt-language.mjs';
import {deliveryFeePresentation} from './delivery-fee-presentation.mjs';
const xml=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const money=n=>'THB '+(Number(n||0)/100).toFixed(2);
const segmenter=new Intl.Segmenter('th',{granularity:'grapheme'});
export function wrap(text,limit){
 const lines=[];
 for(const part of String(text??'').split('\n')){
  const symbols=Array.from(segmenter.segment(part),entry=>entry.segment);
  while(symbols.length>limit){
   const boundary=symbols.slice(0,limit+1).lastIndexOf(' ');
   const end=boundary>0?boundary:limit;
   lines.push(symbols.splice(0,end).join(''));
   if(symbols[0]===' ')symbols.shift();
  }
  lines.push(symbols.join(''));
 }
 return lines;
}
export async function renderDocument(document,assets={}){
 const t=document.template,o=document.order,p=t.purpose,label=p.endsWith('label'),width=label?Math.round(t.width*8):(t.width===58?384:576),font=t.fontSize;
 // Immutable documents retain their saved renderer, including v1/v2 historical
 // reprints and queued jobs. V3 is a new editable customer-receipt design only.
 const airy=p==='customer'&&t.receiptLayoutVersion===3,compact=p==='customer'&&[2,3].includes(t.receiptLayoutVersion),margin=airy?(t.width===58?14:18):compact?14:16,lineHeight=Math.ceil(font*(airy?1.4:compact?1.25:1.5)),nodes=[];let y=margin;
 const locale=receiptLanguage(t),tr=label=>receiptText(locale,label),localized=locale!=='en';
 const preset=['promotional','minimalist','editorial'].includes(t.stylePreset)?t.stylePreset:'editorial';
 const sizeFor=function(scale){return Math.max(8,Math.min(48,Math.round(font*(scale||1))))};
 const text=function(value,align,size,bold,indent,family){
  size=size||font;align=align||'left';indent=indent||0;
  const limit=Math.max(5,Math.floor((width-margin*2-indent)/(size*(localized&&/[\u0e00-\u0e7f]/.test(value)?.92:.68))));
  for(const line of wrap(value,limit)){
   y+=Math.ceil(size*(airy?1.4:compact?1.25:1.45));
   const x=align==='center'?width/2:align==='right'?width-margin:margin+indent;
   const anchor=align==='center'?'middle':align==='right'?'end':'start';
   nodes.push('<text x="'+x+'" y="'+y+'" font-size="'+size+'" font-weight="'+(bold?700:400)+'" text-anchor="'+anchor+'"'+(family?' font-family="'+xml(family)+'"':'')+'>'+xml(line)+'</text>');
  }
 };
 const receipt=['customer','cashier','payment','delivery'].includes(p);
 const centered=function(value,scale,bold){text(value,receipt?'center':'left',sizeFor(scale||1),bold!==false,0)};
 // Keep a financial value together even when Thai label wrapping needs
 // an extra line. Legacy output is untouched.
 const centeredMoney=function(label,value,scale,bold){
  const translated=tr(label),size=sizeFor(scale||1),combined=translated+' '+value;
  if(localized&&Array.from(segmenter.segment(combined)).length*size*.92>width-margin*2){centered(translated,scale,bold);centered(value,scale,bold);}
  else centered(combined,scale,bold);
 };
 const rule=function(){
  y+=Math.ceil(lineHeight*(airy?.68:compact?.32:.6));
  nodes.push(preset==='minimalist'
   ? '<line x1="'+margin+'" x2="'+(width-margin)+'" y1="'+y+'" y2="'+y+'" stroke="#555" stroke-width="1"/>'
   : '<line x1="'+margin+'" x2="'+(width-margin)+'" y1="'+y+'" y2="'+y+'" stroke="#222" stroke-width="'+(preset==='promotional'?1.5:1)+'"'+(preset==='editorial'?' stroke-dasharray="5 4"':'')+'/>');
  y+=Math.ceil(lineHeight*(airy?.58:compact?.22:.45));
 };

// Price amounts retain the full original values. Wrap item names using the
 // available width after a conservative reserved price column. The fallback
 // places the amount on its own right-aligned row rather than clipping.
 const compactRow=function(name,price,{indent=0,bold=false,marker=''}={}){
  const markerWidth=marker==='box'?Math.ceil(font*.90)+6:marker==='bullet'?Math.ceil(font*.55)+7:0;
  const markerX=margin+indent,x=markerX+markerWidth;
  const span=width-margin-x,priceWidth=price?Math.max(92,Math.ceil(Array.from(segmenter.segment(String(price))).length*font*(localized?.64:.73))+12):0;
  // Keep a Thai word/label intact where possible: if it cannot fit beside
  // its price, place the amount on the next line rather than cut the word.
  const localizedThai=localized&&/[\u0e00-\u0e7f]/.test(name);
  const separate=!!price&&(span-priceWidth<font*3.4||(localizedThai&&Array.from(segmenter.segment(String(name))).length*font*.84>span-priceWidth));
  const nameSpan=span-(separate?0:priceWidth);
  // V3 uses a conservative per-grapheme bound for ordinary Latin text so
  // short names fit on 58 mm without shrinking or touching the price column.
  // Thai and other scripts retain the older wider bound; saved V2 is unchanged.
  const nameLines=value=>{
   const widthOf=s=>{if(/^[ilI.,:;!|']$/.test(s))return font*.34;if(/^[MWmw@%&]$/.test(s))return font*1.12;if(/^[A-Z0-9]$/.test(s))return font*.76;if(/^[a-z]$/.test(s))return font*.67;if(s===' ')return font*.38;if(s==='/'||s==='-'||s==='('||s===')')return font*.6;if(/^[\u0e00-\u0e7f]+$/.test(s))return font*(localized?.84:.92);return font*1.12;};
   const output=[];
   for(const part of String(value??'').split('\n')){
    const units=Array.from(segmenter.segment(part),e=>e.segment);
    while(units.length){
     let count=0,used=0;
     while(count<units.length&&(count===0||used+widthOf(units[count])<=nameSpan)){used+=widthOf(units[count]);count++;}
     if(count<units.length){const space=units.slice(0,count+1).lastIndexOf(' ');if(space>0)count=space;}
     output.push(units.splice(0,count).join(''));if(units[0]===' ')units.shift();
    }
    if(!part)output.push('');
   }
   return output;
  };
  const lines=airy?nameLines(name):wrap(name,Math.max(3,Math.floor(nameSpan/(font*.88))));
  for(let i=0;i<lines.length;i++){
   y+=lineHeight;
   if(i===0&&marker==='box'){
    const n=Math.ceil(font*.78);
    nodes.push('<rect x="'+markerX+'" y="'+Math.round(y-n+1)+'" width="'+n+'" height="'+n+'" fill="none" stroke="#111" stroke-width="1.6"/>');
   }
   if(i===0&&marker==='bullet')nodes.push('<circle cx="'+(markerX+4)+'" cy="'+Math.round(y-font*.33)+'" r="2.2" fill="#111"/>');
   nodes.push('<text x="'+x+'" y="'+y+'" font-size="'+font+'" font-weight="'+(bold?700:airy?400:500)+'">'+xml(lines[i])+'</text>');
   if(i===0&&price&&!separate)nodes.push('<text x="'+(width-margin)+'" y="'+y+'" font-size="'+font+'" font-weight="'+(bold?700:400)+'" text-anchor="end">'+xml(price)+'</text>');
  }
  if(separate)text(price,'right',font,bold,0);
 };
 const writingLine=function(labelText){
  const size=Math.min(16,font),start=margin+Math.ceil(Array.from(segmenter.segment(labelText)).length*size*(localized?.98:.72))+12;
  y+=Math.ceil(size*(airy?2.25:2.05));
  nodes.push('<text x="'+margin+'" y="'+y+'" font-size="'+size+'" font-weight="500">'+xml(labelText)+'</text>');
  nodes.push('<line x1="'+start+'" x2="'+(width-margin)+'" y1="'+(y+2)+'" y2="'+(y+2)+'" stroke="#111" stroke-width="1.4"/>');
  y+=airy?5:3;
 };

 const amount=function(labelText,value,strong){
  if(compact){
   const size=strong?sizeFor(airy?1.20:1.14):font,gap=14,available=width-margin*2;
   const measured=s=>Array.from(segmenter.segment(String(s))).length*size*(localized&&/[\u0e00-\u0e7f]/.test(s)?.98:.71);
   if(measured(labelText)+measured(value)+gap>available){text(labelText,'left',size,strong,0);text(value,'right',size,strong,0);return;}
   y+=Math.ceil(size*(airy?1.4:1.26));
   nodes.push('<text x="'+margin+'" y="'+y+'" font-size="'+size+'" font-weight="'+(strong?700:400)+'">'+xml(labelText)+'</text><text x="'+(width-margin)+'" y="'+y+'" font-size="'+size+'" font-weight="'+(strong?700:400)+'" text-anchor="end">'+xml(value)+'</text>');
   return;
  }
  y+=lineHeight*1.25;const size=strong?sizeFor(1.15):font;
  nodes.push('<text x="'+margin+'" y="'+y+'" font-size="'+size+'" font-weight="'+(strong?700:400)+'">'+xml(labelText)+'</text><text x="'+(width-margin)+'" y="'+y+'" font-size="'+size+'" font-weight="'+(strong?700:400)+'" text-anchor="end">'+xml(value)+'</text>');
 };
 const hero=function(value,scale,boxed,editorial){
  const size=sizeFor(scale||1.5),limit=Math.max(4,Math.floor((width-margin*2-20)/(size*(localized&&/[\u0e00-\u0e7f]/.test(value)?.92:editorial?.63:.66))));
  const lines=wrap(value,limit),leading=Math.ceil(size*(editorial?1.24:1.28)),pad=editorial?8:12;
  if(airy&&boxed){
   const top=y+Math.ceil(lineHeight*.5),bottom=top+pad+size+(lines.length-1)*leading+Math.ceil(size*.35)+pad;
   nodes.push('<rect x="'+(margin+8)+'" y="'+top+'" width="'+(width-2*(margin+8))+'" height="'+(bottom-top)+'" fill="none" stroke="#000" stroke-width="2"/>');
   y=top+pad+size-leading;
   for(const line of lines){y+=leading;nodes.push('<text x="'+(width/2)+'" y="'+y+'" font-size="'+size+'" font-weight="900" text-anchor="middle">'+xml(line)+'</text>');}
   y=bottom;return;
  }
  if(boxed){const h=lines.length*leading+pad*2;y+=pad;nodes.push('<rect x="'+(margin+8)+'" y="'+(y-size)+'" width="'+(width-2*(margin+8))+'" height="'+h+'" fill="none" stroke="#000" stroke-width="2"/>');}
  for(const line of lines){y+=leading;nodes.push('<text x="'+(width/2)+'" y="'+y+'" font-size="'+size+'" font-weight="'+(editorial?700:900)+'" text-anchor="middle"'+(editorial?(localized?' font-family="Noto Sans Thai,DejaVu Sans,sans-serif"':' font-family="Noto Serif Thai, Noto Serif, Georgia, serif" letter-spacing="1"'):'')+'>'+xml(line)+'</text>');}
  if(boxed)y+=pad;
 };
 const image=function(data,w,h,align){const x=compact&&align==='left'?margin:compact&&align==='right'?width-margin-w:(width-w)/2;nodes.push('<image x="'+Math.round(x)+'" y="'+y+'" width="'+w+'" height="'+h+'" href="'+xml(data)+'"/>');y+=h+(airy?8:compact?4:8)};
 const logoSize=['small','medium','large'].includes(t.logoSize)?t.logoSize:'small';
 if(t.logoAsset&&assets[t.logoAsset]){
  const a=assets[t.logoAsset],fraction={small:.16,medium:.22,large:.28}[logoSize],w=Math.min(width*fraction,90),h=Math.max(1,w*a.height/a.width);image(a.data,w,h,t.logoPosition);
 }
 if(t.businessName)centered(t.businessName,compact?(preset==='minimalist'?1.1:1.25):preset==='minimalist'?1.15:preset==='promotional'?1.55:1.7,true);
 if(!label){for(const k of ['address','phone','taxId'])if(t[k])centered(t[k],.82,false);if(t.header){rule();if(compact)centered(t.header,preset==='promotional'?1.25:1.12,true);else if(preset==='promotional')hero(t.header,1.8,true,false);else if(preset==='editorial')hero(t.header,1.7,false,true);else centered(t.header,1.2,true);}rule();}
 if(document.reprint)centered(tr('REPRINT')+' · '+document.reprint,.9,true);
 if(document.void)centered(tr('VOID — DO NOT PACK'),1.05,true);
 const externalRef=String(o.partner_reference||'').trim(),internalRef=String(o.receipt_number==null?'':o.receipt_number).trim();
 const delivery=!!externalRef;
 if(t.showOrderType!==false)centered(delivery?String(o.channel_id||'DELIVERY').toUpperCase()+' '+tr('ORDER'):p==='payment'?'PAYMENT REQUEST':p==='cashier'?'CASHIER COPY':p==='summary_label'?'ORDER SUMMARY':p==='package_label'?'PACKAGE LABEL':tr('ORDER NUMBER'),.9,true);
 const receiptReference=externalRef||internalRef||'—';
 const referenceSize=Math.max(16,Math.min(sizeFor(compact?1.8:preset==='minimalist'?2.05:2.5),Math.floor((width-margin*2)/(Array.from(segmenter.segment(receiptReference)).length*.68))));
 text(receiptReference,receipt?'center':'left',referenceSize,true);

 if(externalRef&&internalRef&&t.showInternalReceiptNumber!==false)centered(tr('Receipt #')+internalRef,.82,false);
 if(p==='payment')centered('UNPAID',1.05,true);
 centered(localized&&o.channel_id==='in-store'?tr('in-store'):o.channel_id||((localized&&['Takeaway','Dine-in'].includes(o.mode))?tr(o.mode):o.mode)||'',.82,false);
 if(t.showTime)centered(new Intl.DateTimeFormat('en-GB',{timeZone:t.timezone||'Asia/Bangkok',dateStyle:'short',timeStyle:'short'}).format(new Date(o.created_at)),.82,false);
 if(label)centered('Batch '+String(document.batchId||'PREVIEW').slice(0,8)+' · Revision '+document.revision,.82,false);
 if(document.unit){
  centered('Package '+document.sequence+' of '+document.packageCount,.95,true);centered(document.unit.quantity+' × '+document.unit.name,1,true);
  if(document.unit.parent!==document.unit.name)centered(document.unit.parent,.9,false);
  if(t.showModifiers)for(const m of document.unit.modifiers||[])centered('+ '+m.name+(m.quantity>1?' ×'+m.quantity:''),.9,false);
  if(document.unit.instructions)centered(document.unit.instructions,.9,true);
 }else if(['packing','kitchen','summary_label'].includes(p)){
  for(const line of document.packing.lines){centered((t.checkboxes?'□ ':'')+line.quantity+' × '+line.name,.95,true);for(const c of line.components)if(c.name!==line.name||line.components.length>1)centered((t.componentBoxes?'□ ':'')+c.quantity+' × '+c.name,.9,false);if(t.showModifiers)for(const m of line.modifiers)centered('+ '+m.name+(m.quantity>1?' ×'+m.quantity:''),.9,false);if(line.instructions)centered(line.instructions,.9,true);}
  if(p!=='kitchen')centered('Packages: '+document.packageCount,.9,true);
 }else{
  if(airy&&o.items.length)y+=Math.ceil(lineHeight*.55);
  for(const item of o.items){
   const mods=t.showModifiers?(item.modifiers||[]):[];
   const modTotal=mods.reduce((sum,m)=>sum+Number(m.priceMinor==null?(m.price||0):m.priceMinor)*Number(m.quantity||1),0);
   const gross=Number(item.price||0)*Number(item.quantity||1),base=Math.max(0,gross-modTotal*Number(item.quantity||1));
   const row=function(name,price,indent=0,bold=false){
    const amountSpace=price?Math.max(110,String(price).length*font*.65+16):0;
    const limit=Math.max(5,Math.floor((width-margin*2-indent-amountSpace)/(font*.68)));
    const lines=wrap(name,limit);
    for(let index=0;index<lines.length;index++){
     y+=lineHeight*1.25;
     nodes.push('<text x="'+(margin+indent)+'" y="'+y+'" font-size="'+font+'" font-weight="'+(bold?700:500)+'">'+xml(lines[index])+'</text>');
     if(index===0&&price)nodes.push('<text x="'+(width-margin)+'" y="'+y+'" font-size="'+font+'" font-weight="'+(bold?700:400)+'" text-anchor="end">'+xml(price)+'</text>');
    }
   };
   if(compact){
    const nested=Math.ceil(font*.85)+7;
    compactRow(Number(item.quantity||1)+' × '+item.name,money(base),{bold:true,marker:t.checkboxes!==false?'box':''});
    for(const m of mods){const q=Number(m.quantity||1),price=Number(m.priceMinor==null?(m.price||0):m.priceMinor)*q*Number(item.quantity||1);compactRow(m.name+(q>1?' ×'+q:''),price?money(price):'',{indent:nested,marker:'bullet'});}
    if(item.instructions)compactRow(tr('Note:')+' '+item.instructions,'',{indent:nested});
    if(Number(item.partner_discount||0)>0)compactRow(tr('Item discount'),'−'+money(item.partner_discount),{indent:nested});
    // A zero-priced modifier adds no financial breakdown, so retain the
    // main price without repeating it. Paid modifiers still show the gross.
    if(mods.length&&(!airy||mods.some(m=>Number(m.priceMinor==null?(m.price||0):m.priceMinor)!==0)))compactRow(tr('Item total'),money(gross),{indent:nested,bold:true});
    y+=Math.ceil(lineHeight*(airy?.55:.16));
   }else{
    row(Number(item.quantity||1)+' × '+item.name,money(base),0,true);
    for(const m of mods){const q=Number(m.quantity||1),price=Number(m.priceMinor==null?(m.price||0):m.priceMinor)*q*Number(item.quantity||1);row('+ '+m.name+(q>1?' ×'+q:''),price?money(price):'',12,false);}
    if(item.instructions)centered(item.instructions,.82,false);
    if(Number(item.partner_discount||0)>0)row('Item discount','−'+money(item.partner_discount),12,false);
    if(mods.length)row('Item total',money(gross),12,true);
    y+=Math.ceil(lineHeight*.35);
   }
  }
  rule();amount(tr('Subtotal'),money(o.subtotal));
  const itemDiscount=Number(o.partner_item_discount||0);
  const orderDiscount=delivery?Number(o.partner_order_discount==null?Math.max(0,Number(o.discount_total||0)-itemDiscount):o.partner_order_discount):Number(o.discount_total||0);
  if(itemDiscount)amount(tr('Item discounts'),'−'+money(itemDiscount));
  if(orderDiscount)amount(tr(delivery?'Order discount':'Discount'),'−'+money(orderDiscount));
  const fee=deliveryFeePresentation(o);
  if(fee)amount(tr('Delivery fee'),money(fee.fee));
  if(o.tax)amount(tr('Tax'),money(o.tax));
  rule();amount(tr(p==='payment'?'AMOUNT DUE':'TOTAL'),money(Number(o.total||0)-Number(o.discount_total||0)),true);rule();
  if(fee&&fee.refunded>0){amount(tr('Food refunded'),'−'+money(fee.foodRefunded));amount(tr('Delivery fee refunded'),'−'+money(fee.refunded));}
  if(o.refund_total){centeredMoney('Refunded','−'+money(o.refund_total),.95,false);centeredMoney('Net sale',money(Number(o.total||0)-Number(o.discount_total||0)-Number(o.refund_total)),1.05,true);}
  if(p!=='payment'&&t.showPayment!==false)centered(tr('Payment:')+' '+(localized&&['Cash','QR','Card'].includes(o.payment_method)?tr(o.payment_method):o.payment_method||'—'),.9,false);
  if(o.payment_method==='Cash'&&t.showCashDetails!==false){centeredMoney('Received',money(o.received),.9,false);centeredMoney('Change',money(o.change_due),.9,false);}
 }
 if(compact){if(t.signoff||t.checker){writingLine(tr('Name'));writingLine(tr('Signature'));}}
 else{if(t.signoff){if(p==='packing')centered('□ Food  □ Drinks  □ Order  □ Sealed',.9,false);centered('Packed by __________',.9,false);centered('Time __________',.9,false);}
 if(t.checker)centered('Checked by __________',.9,false);}
 if(p==='payment'&&t.paymentAsset&&assets[t.paymentAsset]){rule();centered('PAYMENT QR · Verify payment manually',.9,true);const a=assets[t.paymentAsset],size=Math.min(width-32,220);image(a.data,size,size);}
 const date=o.created_at,url=String(t.marketingUrl||'').trim(),marketing=url&&(!t.qrChannels||!t.qrChannels.length||t.qrChannels.includes(o.channel_id))&&(!t.campaignStart||date>=t.campaignStart)&&(!t.campaignEnd||date<=t.campaignEnd)&&p!=='payment';
 const safeUrl=url?(/^[a-z][a-z\d+.-]*:/i.test(url)?url:'https://'+url):'';
 const qrValue=label&&t.packageQr?JSON.stringify({order:o.id,batch:document.batchId||'preview',revision:document.revision,unit:document.unit?document.unit.id:'summary'}):marketing?safeUrl:'';
 if(marketing){rule();if(preset==='promotional')hero(t.marketingCaption||tr('THANK YOU · COME BACK SOON'),1.35,true,false);else if(preset==='editorial')hero(t.marketingCaption||tr('THANK YOU · COME BACK SOON'),1.25,false,true);else centered(t.marketingCaption||tr('THANK YOU · COME BACK SOON'),1.05,true);}
 if(qrValue){if(airy)y+=Math.ceil(lineHeight*.7);const size=Math.min(width-32,{small:160,medium:200,large:240}[t.qrSize]||200);const data=await QRCode.toDataURL(qrValue,{errorCorrectionLevel:'M',margin:4,width:size,color:{dark:'#000000',light:'#ffffff'}});image(data,size,size);if(label)centered('Package verification',.82,false);}
 if(!label&&t.footer){rule();if(preset==='promotional')hero(t.footer,airy?1.30:1.45,false,false);else if(preset==='editorial')hero(t.footer,airy?1.20:1.35,false,true);else centered(t.footer,1.1,true);}
 y+=margin;const height=label?Math.round(t.height*8):y;
 if(y>height)fail(422,'Content exceeds this label. Choose larger media or reduce text and optional fields.');
 if(height>16000)fail(422,'Receipt is too long for one print job.');
 const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'" viewBox="0 0 '+width+' '+height+'"><rect width="100%" height="100%" fill="white"/><g fill="black" font-family="Noto Sans Thai,DejaVu Sans,sans-serif">'+nodes.join('')+'</g></svg>';
 const png=await sharp(Buffer.from(svg)).flatten({background:'#fff'}).png().toBuffer();
 return {width,height,png,svg};
}
export async function encodeDocument(document,profile,assets={}){
 const r=await renderDocument(document,assets);const width=profile.language==='escpos'?(profile.width===58?384:576):Math.round(document.template.width*profile.dpi/25.4/8)*8,height=Math.round(r.height*width/r.width);
 if(document.template.width>profile.width||document.template.purpose.endsWith('label')&&document.template.height!==profile.height)fail(409,'Template dimensions do not match this printer media.');
 const raw=await sharp(r.png).resize(width,height).flatten({background:'#fff'}).greyscale().threshold(160).raw().toBuffer();const row=width/8,bits=Buffer.alloc(row*height);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++)if(raw[y*width+x]<128)bits[y*row+(x>>3)]|=128>>(x%8);
 if(profile.language==='escpos'&&profile.transport==='bluetooth'){
  if(document.template.purpose.endsWith('label'))fail(409,'Use a label printer for adhesive labels.');
  const chunks=[Buffer.from([27,64,27,97,0,27,51,24])];
  for(let top=0;top<height;top+=24){
   const columns=Buffer.alloc(width*3);
   for(let x=0;x<width;x++)for(let bit=0;bit<24&&top+bit<height;bit++){
    if(raw[(top+bit)*width+x]<128)columns[x*3+(bit>>3)]|=128>>(bit%8);
   }
   chunks.push(Buffer.from([27,42,33,width&255,width>>8]),columns,Buffer.from([10]));
  }
  chunks.push(Buffer.from([27,50,10,10]));
  if(profile.cutter)chunks.push(Buffer.from([29,86,0]));
  return Buffer.concat(chunks);
 }
 if(profile.language==='escpos'){if(document.template.purpose.endsWith('label'))fail(409,'Use a label printer for adhesive labels.');const chunks=[Buffer.from([27,64])];for(let y=0;y<height;y+=256){const h=Math.min(256,height-y);chunks.push(Buffer.from([29,118,48,0,row%256,row>>8,h%256,h>>8]),bits.subarray(y*row,(y+h)*row));}chunks.push(Buffer.from([10,10]));if(profile.cutter)chunks.push(Buffer.from([29,86,0]));return Buffer.concat(chunks);}
 if(!document.template.purpose.endsWith('label'))fail(409,'Use a receipt printer for this document.');
 if(profile.language==='zpl')return Buffer.from(`^XA^PW${width}^LL${height}^FO0,0^GFA,${bits.length},${bits.length},${row},${bits.toString('hex').toUpperCase()}^FS^XZ`);
 if(profile.language==='tspl')return Buffer.concat([Buffer.from(`SIZE ${profile.width} mm,${profile.height} mm\r\n${profile.media==='black-mark'?'BLINE':'GAP'} ${profile.gap||2} mm,0 mm\r\nDIRECTION 1\r\nCLS\r\nBITMAP 0,0,${row},${height},0,`),Buffer.from(bits.map(b=>255-b)),Buffer.from('\r\nPRINT 1,1\r\n')]);
 fail(400,'Select a supported print language.');
}
export async function normalizeAsset(data){if(typeof data!=='string'||!/^data:image\/(png|jpeg|webp);base64,/.test(data)||data.length>1400000)fail(400,'Upload a JPG, PNG or WebP smaller than 1 MB.');let img,meta;try{img=sharp(Buffer.from(data.split(',')[1],'base64'),{limitInputPixels:16000000});meta=await img.metadata();}catch{fail(400,'This image could not be read.');}if(!['png','jpeg','webp'].includes(meta.format)||!meta.width||!meta.height||meta.pages>1)fail(400,'Use a single JPG, PNG or WebP image.');const {data:png,info}=await img.rotate().resize({width:600,height:600,fit:'inside',withoutEnlargement:true}).flatten({background:'#fff'}).greyscale().png().toBuffer({resolveWithObject:true});return{data:'data:image/png;base64,'+png.toString('base64'),width:info.width,height:info.height};}
