// Customer receipt presentation. Keep tenant strings and financial amounts untouched.
const th=Object.freeze({
 'REPRINT':'พิมพ์ซ้ำ','VOID — DO NOT PACK':'ยกเลิก — ห้ามบรรจุ','ORDER NUMBER':'เลขที่คำสั่งซื้อ','ORDER':'คำสั่งซื้อ',
 'Receipt #':'เลขที่ใบเสร็จ #','Note:':'หมายเหตุ:','Item discount':'ส่วนลดรายการ','Item total':'รวมรายการ',
 'Subtotal':'ยอดรวมก่อนส่วนลด','Item discounts':'ส่วนลดรายการ','Order discount':'ส่วนลดคำสั่งซื้อ','Discount':'ส่วนลด','Tax':'ภาษี','TOTAL':'ยอดสุทธิ',
 'Delivery fee':'ค่าจัดส่ง','Delivery fee refunded':'คืนค่าจัดส่ง','Food refunded':'คืนค่าอาหาร','Refunded':'คืนเงิน','Net sale':'ยอดขายสุทธิ','Payment:':'ชำระเงิน:','Received':'รับเงิน','Change':'เงินทอน','Name':'ชื่อ','Signature':'ลายเซ็น',
 'THANK YOU · COME BACK SOON':'ขอบคุณ · แล้วพบกันใหม่','Cash':'เงินสด','QR':'QR','Card':'บัตร','in-store':'หน้าร้าน','Takeaway':'ซื้อกลับบ้าน','Dine-in':'ทานที่ร้าน'
});
export const receiptLanguagePacks=Object.freeze({th});
export function receiptLanguage(template){return template.purpose==='customer'&&template.receiptLayoutVersion===3&&Object.hasOwn(receiptLanguagePacks,template.receiptLocale)?template.receiptLocale:'en'}
export function receiptText(locale,label){return receiptLanguagePacks[locale]?.[label]??label}
