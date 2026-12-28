// Preparatory writer compatibility check. Does not authorize rolling deployment.
import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
const modules=['fraud-finance.mjs','drawer-control.mjs','shift-reconciliation.mjs','stock-control.mjs'];
const sources=Object.fromEntries([...modules,'purchasing.mjs'].map(name=>[name,readFileSync(new URL('../'+name,import.meta.url),'utf8')]));
const selected=Object.create(null);
for(const name of modules){
 const declarations=[...sources[name].matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(\w+)\(([^()]+)\)\s+VALUES\s*\(([?\s,]+)\)/ig)];
 const wanted=["fraud_sale_attribution","fraud_finance_policy","fraud_money_movement_intents","fraud_payment_corrections","fraud_shift_openings","fraud_shift_cash_counts","fraud_drawer_print_permits","fraud_drawer_claims","fraud_drawer_delivery_reports","fraud_drawer_sensor_events","shift_reconciliation_audit","shift_reconciliations","stock_audit","stock_movements","stock_shift_waste_closures","stock_closing_purchase_policies","stock_item_policies","stock_count_entries","stock_variance_snapshots","stock_schedule_items","stock_schedules","stock_purchases","stock_purchase_lines","stock_receipts","purchasing_price_history","stock_variance_reviews"];
 for(const m of declarations)if(wanted.includes(m[1]))(selected[m[1]]??=[]).push({name,sql:m[0],columns:m[2].split(',').map(s=>s.trim()),arity:m[3].match(/\?/g).length});
}
test('durable writers use explicit columns and prepare on fresh schema with nullable expansion',()=>{
 for(const name of modules)assert.equal([...sources[name].matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+\w+\s+VALUES\s*\(/ig)].length,0,name);
 const expected=["fraud_sale_attribution","fraud_finance_policy","fraud_money_movement_intents","fraud_payment_corrections","fraud_shift_openings","fraud_shift_cash_counts","fraud_drawer_print_permits","fraud_drawer_claims","fraud_drawer_delivery_reports","fraud_drawer_sensor_events","shift_reconciliation_audit","shift_reconciliations","stock_audit","stock_movements","stock_shift_waste_closures","stock_closing_purchase_policies","stock_item_policies","stock_count_entries","stock_variance_snapshots","stock_schedule_items","stock_schedules","stock_purchases","stock_purchase_lines","stock_receipts","purchasing_price_history","stock_variance_reviews"];
 assert.deepEqual(Object.keys(selected).sort(),expected.sort());
 let prepared=0;
 const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:false});
 try{
  db.exec('PRAGMA foreign_keys=OFF');
  for(const [table,statements] of Object.entries(selected)){
   const ddl=Object.values(sources).map(s=>{const i=s.indexOf('CREATE TABLE IF NOT EXISTS '+table+'(');return i<0?null:s.slice(i,s.indexOf(';',i)+1)}).find(Boolean);
   assert.ok(ddl,'missing source DDL '+table);db.exec(ddl);
   const cols=db.prepare('PRAGMA table_info('+table+')').all().map(r=>r.name);
   db.exec('ALTER TABLE '+table+' ADD COLUMN rolling_fixture_probe TEXT');
   for(const statement of statements){
    assert.equal(statement.arity,statement.columns.length,statement.name+':'+table);
    assert.equal(new Set(statement.columns).size,statement.columns.length);
    assert.ok(statement.columns.every(c=>cols.includes(c)),'legacy column projection '+table);
    // Compiling the original positional shape fails on expanded schema; the
    // compatible writer explicitly names its existing fields. Actual writes
    // and durability are exercised by the separate existing feature fixtures.
    assert.ok(db.prepare(statement.sql));prepared++;
    assert.throws(()=>db.prepare('INSERT INTO '+table+' VALUES('+Array(cols.length).fill('?').join(',')+')'),/column/i);
   }
  }
  assert.ok(prepared>=29,'expected at least 29 proven writer occurrences');
 }finally{db.close()}
});

