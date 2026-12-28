// Synthetic acceptance only: no tenant records, no live paths, no stock mapping mutation.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel} from '../food-model.mjs';
import {migratePurchasing} from '../purchasing.mjs';
import {migrateRecipeCosting,handleRecipeCosting} from '../recipe-costing.mjs';
import {migrateSaleCosts,snapshotSaleCost} from '../sales-costs.mjs';
import {migrateReporting,handleReporting} from '../reporting.mjs';
import {migrateSalesChannels} from '../sales-channels.mjs';
import {consumptionFromSnapshots,purchasePackBase,toBase} from '../stock-math.mjs';

test('meal deals across midnight use all base and modifier portions; ambiguous manual units stay unknown',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec(`
CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT UNIQUE,role TEXT,salt TEXT,password_hash TEXT,active INTEGER DEFAULT 1);
CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,category TEXT,price INTEGER,active INTEGER);
CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT);
CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER,closing_cash INTEGER,expected_cash INTEGER,variance INTEGER);
CREATE TABLE orders(id TEXT PRIMARY KEY,receipt_number INTEGER,shift_id TEXT,created_at TEXT,mode TEXT,table_name TEXT,subtotal INTEGER,tax INTEGER,total INTEGER,payment_method TEXT,received INTEGER,change_due INTEGER,refund_total INTEGER,status TEXT,idempotency_key TEXT);
CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,product_id TEXT,name TEXT,price INTEGER,quantity INTEGER);
CREATE TABLE refunds(id TEXT PRIMARY KEY,order_id TEXT,item_id TEXT,quantity INTEGER,amount INTEGER,reason TEXT,created_at TEXT,requested_by TEXT,approved_by TEXT);
CREATE TABLE payment_corrections(id TEXT PRIMARY KEY,order_id TEXT,previous_method TEXT,new_method TEXT,reason TEXT,created_at TEXT,approved_by TEXT);
CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY,shift_id TEXT,direction TEXT,amount INTEGER,description TEXT,place TEXT,recorded_by TEXT,created_at TEXT);
CREATE TABLE modifier_options(id TEXT PRIMARY KEY,name TEXT);
CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);
INSERT INTO products VALUES('set','Fixture Meal Deal','Meals',22000,1),('manual','Fixture Manual Meal','Meals',22000,1),('loaded','Fixture Loaded Fries','Sides',16000,1),('sweet','Fixture Sweet Fries','Sides',15000,1);
INSERT INTO modifier_options VALUES('remove-lettuce','No Salad'),('extra-cheese','Extra Cheese'),('drink','Cola');
  `);
  migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);migrateSaleCosts(db);migrateReporting(db);migrateSalesChannels(db);
  db.exec(`
INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,each_quantity,each_unit,updated_at) VALUES
('fries','Fixture French Fries 7mm','g',2,'kg',9900,1,'each','2026-12-01'),
('fries-each','Fixture French Fries 7mm','each',1,'each',9900,1,'each','2026-12-01'),
('bun','Fixture Rolls','each',1,'each',800,1,'each','2026-12-01'),
('beef','Fixture Beef','g',1,'kg',30000,1,'each','2026-12-01'),
('cheese','Fixture Cheese','each',84,'each',34900,1,'each','2026-12-01'),
('lettuce','Fixture Lettuce','g',1,'kg',8000,1,'each','2026-12-01'),
('cola','Fixture Cola','ml',6,'each',7900,325,'ml','2026-12-01');
INSERT INTO food_modifier_removal_ingredients VALUES('remove-lettuce','lettuce');
INSERT INTO food_modifier_ingredients VALUES('extra-cheese','cheese',1),('drink','cola',325);
INSERT INTO shifts VALUES('target','2026-12-26T11:00:00Z','2026-12-26T20:00:00Z',0,0,0,0),('other','2026-12-27T11:00:00Z','2026-12-27T20:00:00Z',0,0,0,0);
  `);
  const owner={id:'owner',role:'Owner',tenantId:'fixture-tenant',permissions:new Set(['operations.recipes','operations.costing','reporting.items'])};
  const recipe=(id,lines)=>{
   const res={writeHead(status){this.status=status},end(body){this.data=JSON.parse(body)}};
   handleRecipeCosting(new URL('http://localhost/v5/api/recipe-costing'),'POST',res,db,owner,{name:id+' recipe',status:'Approved',yieldQuantity:1,lines});
   assert.equal(res.status,201,JSON.stringify(res.data));db.prepare('INSERT INTO recipe_menu_links VALUES(?,?)').run(res.data.recipe.id,id);return res.data.recipe;
  };
  const ingredient=(itemId,quantity,unitUsed)=>({itemId,quantity,unitUsed,lineType:'ingredient'});
  const manual=(manualName,quantity)=>({manual:true,manualName,quantity,unitUsed:'g',lineType:'ingredient',manualPackQuantity:2,manualPackUnit:'kg',manualPackCostMinor:9900});
  recipe('set',[ingredient('fries',150,'g'),ingredient('bun',1,'each'),ingredient('beef',90000,'mg'),ingredient('cheese',1,'each'),ingredient('lettuce',20,'g')]);
  const manualRecipe=recipe('manual',[manual('Fixture French Fries 7mm',150)]);
  recipe('loaded',[manual('Fixture French Fries',200)]);
  recipe('sweet',[manual('Fixture Sweet Potato Fries',300)]);
  // Exact title cannot authorize g-to-each stock identity.
  db.prepare('INSERT INTO food_manual_recipe_stock_links VALUES(?,?,?)').run(manualRecipe.lines[0].id,'fries-each','g');
  let sequence=0;
  const sale=(line,product,qty,shift,at,modifiers=[])=>{
   const p=db.prepare('SELECT * FROM products WHERE id=?').get(product);
   db.prepare('INSERT INTO orders(id,receipt_number,shift_id,created_at,mode,subtotal,total,discount_total,payment_method,status,channel_id,refund_total) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('order-'+line,++sequence,shift,at,'Takeaway',p.price*qty,p.price*qty,0,'Cash','paid','in-store',0);
   db.prepare('INSERT INTO order_items(id,order_id,product_id,name,price,quantity,category,discount_amount) VALUES(?,?,?,?,?,?,?,?)').run(line,'order-'+line,product,p.name,p.price,qty,p.category,0);
   for(const [option,name] of modifiers)db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?)').run(line,option,name,1);
   snapshotSaleCost(db,line,product,qty);
  };
  sale('before','set',22,'target','2026-12-26T13:00:00Z',[['remove-lettuce','No Salad'],['extra-cheese','Extra Cheese'],['drink','Cola']]);
  sale('after','set',28,'target','2026-12-26T18:00:00Z',[['drink','Cola']]);
  sale('manual-unit','manual',1,'target','2026-12-26T18:10:00Z');
  sale('loaded','loaded',3,'target','2026-12-26T18:15:00Z');
  sale('sweet','sweet',3,'target','2026-12-26T18:20:00Z');
  sale('unrelated','set',1,'other','2026-12-27T13:00:00Z');
  const snapshots=db.prepare('SELECT * FROM order_item_cost_snapshots ORDER BY order_item_id').all();
  const known=snapshots.filter(r=>['before','after'].includes(r.order_item_id));
  for(const [id,qty] of [['fries',7500],['bun',50],['beef',4500],['cheese',72],['lettuce',560],['cola',16250]])assert.equal(consumptionFromSnapshots(known,id).quantity,qty,id);
  const manualRow=snapshots.find(r=>r.order_item_id==='manual-unit');
  const component=JSON.parse(manualRow.components_json)[0];assert.equal(component.ingredient_id,null);assert.match(component.issue,/unit mismatch/);
  assert.equal(consumptionFromSnapshots([...known,manualRow],'fries').quantity,null);
  assert.equal(consumptionFromSnapshots([...known,manualRow],'fries').knownQuantity,7500);
  assert.equal(purchasePackBase(db.prepare("SELECT * FROM food_ingredients WHERE id='fries'").get()),2000);
  const cola=db.prepare("SELECT * FROM food_ingredients WHERE id='cola'").get();assert.equal(toBase(cola,1,'each'),325);assert.equal(purchasePackBase(cola),1950);
  assert.throws(()=>toBase(db.prepare("SELECT * FROM food_ingredients WHERE id='fries-each'").get(),150,'g'),/incompatible/);
  const report=()=>{const res={writeHead(status){this.status=status},end(body){this.data=JSON.parse(body)}};handleReporting(new URL('http://localhost/v5/api/reports?type=ingredients&shiftId=target'),'GET',res,db,owner);assert.equal(res.status,200);return res.data;};
  const result=report(),fries=result.data.find(r=>r.name==='Fixture French Fries 7mm');
  assert.equal(fries.quantity_used,7650);assert.equal(fries.linked_quantity_used,7500);assert.equal(fries.unlinked_quantity_used,150);assert.equal(fries.identity_status,'mixed');
  assert.equal(result.data.find(r=>r.name==='Fixture French Fries').quantity_used,600);
  assert.equal(result.data.find(r=>r.name==='Fixture Sweet Potato Fries').quantity_used,900);
  assert.equal(result.usage_coverage.sale_lines,5);assert.equal(result.usage_coverage.unlinked_lines,3);
  db.exec("UPDATE food_ingredients SET pack_cost_minor=99999 WHERE id='fries'");
  assert.deepEqual(report(),result,'historical report does not recalculate from changed prices');
  assert.deepEqual(db.prepare('SELECT * FROM order_item_cost_snapshots ORDER BY order_item_id').all(),snapshots,'historical snapshots immutable');
 }finally{db.close()}
});
