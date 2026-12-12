import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateExpenses,handleExpenses} from './expenses.mjs';

test('imported shift history is owner-only, tenant-scoped and excluded from cash and expense totals',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec("CREATE TABLE shifts(id TEXT PRIMARY KEY, opened_at TEXT); CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY, shift_id TEXT, amount INTEGER, description TEXT, place TEXT, created_at TEXT, direction TEXT); INSERT INTO shifts VALUES('s','2026-01-01T23:30:00Z'); INSERT INTO shift_cash_movements VALUES('m','s',15000,'Milk','Shop','2026-01-02T01:00:00Z','out')");
  migrateExpenses(db);
  const get=(role,tenantId,from='2026-01-01',to='2026-01-31')=>{
   let payload; handleExpenses({db,p:'/expenses',url:new URL('http://local/expenses?from='+from+'&to='+to),method:'GET',user:{role,tenantId,permissions:new Set(['operations.expenses'])},res:{},send:(_,status,data)=>{assert.equal(status,200);payload=data;return true}});
   return payload;
  };
  const before=get('Owner','local');
  db.exec("INSERT INTO historic_shift_expenses VALUES('local','old-1','2026-01-02','f',0,'Food','Shop','Milk',15000,1),('local','old-2','2026-01-02','f2',1,'Wages','','Wage',24000,0),('another','old-1','2026-01-02','g',0,'Food','Shop','Other',30000,0)");
  const after=get('Owner','local');
  assert.deepEqual(after.totals,before.totals);
  assert.deepEqual(after.shift,before.shift);
  assert.equal(after.legacy_shift_history.rows.length,2);
  assert.equal(after.legacy_shift_history.rows[0].possible_pos_match,1);
  assert.equal(after.legacy_shift_history.rows[1].form_archived,1);
  assert.equal(get('Owner','local','2026-02-01','2026-02-28').legacy_shift_history.rows.length,0);
  assert.equal(get('Owner','another').legacy_shift_history.rows[0].description,'Other');
  assert.equal(get('Owner','unconfigured').legacy_shift_history,undefined);
  assert.equal(get('Manager','local').legacy_shift_history,undefined);
  assert.equal(get('Owner',undefined).legacy_shift_history,undefined);
 }finally{db.close()}
});
