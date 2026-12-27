import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {procurementRollbackReadiness} from '../scripts/procurement-rollback-check.mjs';
test('read-only older runtime rollback gate is clear before activation and fails closed on durable mapped records even after link disabled',()=>{
 const db=new DatabaseSync(':memory:');
 assert.equal(procurementRollbackReadiness(db).safeToUsePreProcurementBinary,true);
 db.exec("CREATE TABLE stock_procurement_links(active INTEGER); CREATE TABLE stock_requisition_items(pack_snapshot_json TEXT); CREATE TABLE stock_purchase_line_terms(terms_json TEXT); CREATE TABLE stock_count_attribution_events(active INTEGER); CREATE TABLE order_item_cost_snapshots(components_json TEXT);");
 assert.equal(procurementRollbackReadiness(db).safeToUsePreProcurementBinary,true);
 db.exec("INSERT INTO stock_procurement_links VALUES(1);");assert.equal(procurementRollbackReadiness(db).safeToUsePreProcurementBinary,false);
 db.exec("UPDATE stock_procurement_links SET active=0;");assert.equal(procurementRollbackReadiness(db).safeToUsePreProcurementBinary,true);
 db.exec("INSERT INTO stock_requisition_items VALUES('{\"stock_procurement\":{\"version\":1}}');INSERT INTO stock_purchase_line_terms VALUES('{}');INSERT INTO stock_count_attribution_events VALUES(0);INSERT INTO order_item_cost_snapshots VALUES('[{\"stock_attribution\":{\"version\":1}}]');");
 db.exec("PRAGMA query_only=ON");const out=procurementRollbackReadiness(db);assert.equal(out.safeToUsePreProcurementBinary,false);assert.deepEqual(out.counts,{activeLinks:0,mappedRequests:1,mappedPurchases:1,attributionEvents:1,taggedSales:1});assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_requisition_items').get().n,1);
 db.close();
});
