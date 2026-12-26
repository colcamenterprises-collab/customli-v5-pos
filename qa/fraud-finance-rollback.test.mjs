import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateFraudFinance,fraudFinanceEnabled} from '../fraud-finance.mjs';
const db=new DatabaseSync(':memory:');
db.exec('CREATE TABLE orders(id TEXT PRIMARY KEY);CREATE TABLE shifts(id TEXT PRIMARY KEY);CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY);CREATE TABLE shift_movement_receipts(movement_id TEXT PRIMARY KEY);');
const off={PLATFORM_TENANT_ID:'t',PLATFORM_LOCATION_ID:'l'},on={...off,V5_FRAUD_FINANCE_SCOPE:'t/l',V5_FRAUD_FINANCE_CURRENCY:'THB'};
migrateFraudFinance(db,off);assert.equal(fraudFinanceEnabled(off),false);
migrateFraudFinance(db,off); // empty additive migration is backward compatible
migrateFraudFinance(db,on);
db.prepare('INSERT INTO fraud_finance_policy VALUES(?,?,?,?,?,?,?)').run('t','l',0,0,0,0,1);
assert.throws(()=>migrateFraudFinance(db,off),/compatible scope/);
assert.throws(()=>migrateFraudFinance(db,{...on,PLATFORM_LOCATION_ID:'other',V5_FRAUD_FINANCE_SCOPE:'t/other'}),/compatible scope/);
assert.throws(()=>fraudFinanceEnabled({...on,V5_FRAUD_FINANCE_CURRENCY:''}),/THB denomination policy/);
migrateFraudFinance(db,on);
console.log('PASS empty additive disabled migration; durable policy marker blocks compatible-binary config downgrade or wrong scope, wrong currency denies; exact scope restart works. Older rollback controller still independently required.');
