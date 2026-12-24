// Only display text. Never alter the canonical product object or order payload.
export function translatedName(rows,language,kind,id,original){
 if(language==='en'||!Array.isArray(rows))return original;
 return rows.find(row=>row.kind===kind&&row.id===id&&row.locale===language&&row.sourceName===original&&typeof row.label==='string'&&row.label.trim())?.label||original;
}
