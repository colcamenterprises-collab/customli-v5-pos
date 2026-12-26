import assert from 'node:assert/strict';import {test} from 'node:test';import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel,handleFoodModel} from '../food-model.mjs';import {migratePurchasing} from '../purchasing.mjs';import {migrateRecipeCosting,handleRecipeCosting} from '../recipe-costing.mjs';
import {migrateSaleCosts,snapshotSaleCost} from '../sales-costs.mjs';
import {consumptionFromSnapshots} from '../stock-math.mjs';
function db(){const d=new DatabaseSync(':memory:');d.exec('PRAGMA foreign_keys=ON;CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER);');migrateFoodModel(d);migratePurchasing(d);migrateRecipeCosting(d);return d}
const owner={id:'owner',tenantId:'recipe-test-tenant',role:'Owner',permissions:new Set(['operations.recipes','operations.costing'])};
function call(d,path,method='GET',body={},user=owner){const res={writeHead(status){this.status=status},end(s){this.data=JSON.parse(s)}};handleRecipeCosting(new URL('http://localhost/v5/api/recipe-costing'+path),method,res,d,user,body);return res}
test('purchasing costs and multiple menu links recalculate, existing sales snapshots stay immutable',()=>{
 const d=db();d.exec("INSERT INTO products(id,name,active,price) VALUES('one','Single',1,17000),('two','Set',1,25000);CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,per_item_cost_minor INTEGER)");
 d.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('beef','Beef','g',1,'kg',30000,'2026-11-19'),('box','Box','each',100,'each',10000,'2026-11-19')");
 const body={name:'Burger',status:'Approved',yieldQuantity:1,yieldUnit:'burger',targetPriceMinor:19000,lines:[{itemId:'beef',quantity:90,unitUsed:'g',lineType:'ingredient',wastePercent:5},{itemId:'box',quantity:1,unitUsed:'each',lineType:'packaging'}]};
 const saved=call(d,'','POST',body);assert.equal(saved.status,201);const id=saved.data.recipe.id;d.prepare('INSERT INTO recipe_menu_links(recipe_id,product_id) VALUES(?,?),(?,?)').run(id,'one',id,'two');assert.equal(call(d,'/'+id).data.recipe.menu_items.length,2);assert.equal(saved.data.recipe.cost_per_serve_minor,2942);
 d.exec("INSERT INTO order_items(id) VALUES('old');INSERT INTO order_item_cost_snapshots VALUES('old',2935)");d.exec("UPDATE food_ingredients SET pack_cost_minor=40000 WHERE id='beef'");
 assert.equal(call(d,'/'+id).data.recipe.cost_per_serve_minor,3889);assert.equal(d.prepare("SELECT per_item_cost_minor FROM order_item_cost_snapshots WHERE order_item_id='old'").get().per_item_cost_minor,2935);
 assert.equal(call(d,'/'+id,'PATCH',{...body,lines:[{...body.lines[0],unitUsed:'ml'}]}).status,400);
 assert.equal(call(d,'','GET',{}, {id:'staff',role:'Cashier'}).status,403);
  assert.equal(call(d,'','GET',{}, {id:'manager',role:'Manager',permissions:new Set(['operations.recipes','operations.costing'])}).status,200);
});
test('recipe preparation, cooking and special instructions survive save and reload',()=>{
 const d=db();
 const body={name:'Chicken fillet burger',yieldQuantity:1,preparationInstructions:'Prepare the fresh vegetables.',cookingInstructions:'Cook chicken to the approved time.',specialNotes:'Use the allergen-safe station.',lines:[{manual:true,manualName:'Chicken fillet',lineType:'ingredient',quantity:100,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:19900}]};
 const saved=call(d,'','POST',body);assert.equal(saved.status,201);
 const id=saved.data.recipe.id;
 assert.equal(saved.data.recipe.preparation_instructions,body.preparationInstructions);
 assert.equal(saved.data.recipe.cooking_instructions,body.cookingInstructions);
 assert.equal(saved.data.recipe.special_notes,body.specialNotes);
 const reopened=call(d,'/'+id).data.recipe;
 assert.equal(reopened.preparation_instructions,body.preparationInstructions);
 assert.equal(reopened.cooking_instructions,body.cookingInstructions);
 assert.equal(reopened.special_notes,body.specialNotes);
 const changed=call(d,'/'+id,'PATCH',{...body,preparationInstructions:'Updated prep.'});
 assert.equal(changed.status,200);assert.equal(changed.data.recipe.preparation_instructions,'Updated prep.');
});
test('recipe edits preserve menu links and active-only toggles work',()=>{
 const d=db();d.exec("INSERT INTO products VALUES('linked','Linked menu item',1,10000)");
 const body={name:'Linked recipe',status:'Approved',yieldQuantity:1,lines:[{manual:true,manualName:'Trial cheese',lineType:'ingredient',quantity:1,unitUsed:'each',manualPackQuantity:1,manualPackUnit:'each',manualPackCostMinor:1000}]};
 const created=call(d,'','POST',body);assert.equal(created.status,201);const id=created.data.recipe.id;d.prepare('INSERT INTO recipe_menu_links(recipe_id,product_id) VALUES(?,?)').run(id,'linked');
 const links=()=>d.prepare('SELECT product_id FROM recipe_menu_links WHERE recipe_id=?').all(id).map(x=>x.product_id);
 assert.deepEqual(links(),['linked']);
 const omitted=call(d,'/'+id,'PATCH',{...body,productIds:undefined,name:'Edited linked recipe'});assert.equal(omitted.status,200);assert.deepEqual(links(),['linked']);
 const changed=call(d,'/'+id,'PATCH',{...body,productIds:[]});assert.equal(changed.status,409);assert.deepEqual(links(),['linked']);
 const legacyStatus=call(d,'/'+id,'PATCH',{...body,status:'Draft'});assert.equal(legacyStatus.status,200,'Legacy status does not block linked recipe edits');
 const inactive=call(d,'/'+id,'PATCH',{active:false});assert.equal(inactive.status,200,'Active-only toggle saves without full recipe fields');assert.equal(inactive.data.recipe.active,0);assert.deepEqual(links(),['linked']);
 const active=call(d,'/'+id,'PATCH',{active:true});assert.equal(active.status,200);assert.equal(active.data.recipe.active,1);assert.deepEqual(links(),['linked']);
 d.close();
});
test('nested import is atomic and retains historical values separately',()=>{
 const d=db();d.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('bun','Bun','each',12,'each',12000,'2026-11-19')");
 const row={name:'Meal',yieldQuantity:1,lines:[{itemId:'bun',lineType:'ingredient',quantity:1,unitUsed:'each'}],historical:{id:'73',totalCost:'9.99',version:'4',createdAt:'2025-01-01'}};
 const proposed=call(d,'/import','POST',{records:[row]});assert.equal(proposed.status,200);assert.equal(call(d,'').data.recipes.length,0);
 const bad=call(d,'/import','POST',{records:[row],confirm:true,expected:[]});assert.equal(bad.status,409);
 const result=call(d,'/import','POST',{records:[row],confirm:true,expected:proposed.data.proposals});assert.equal(result.status,200);assert.equal(result.data.discrepancies[0].differenceMinor,1);
 assert.equal(call(d,'').data.recipes[0].historical.id,'73');assert.notEqual(call(d,'').data.recipes[0].id,'73');
});
test('checkout snapshots use purchasing and packaging cost for every linked menu item',()=>{
 const d=db();d.exec("CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO products VALUES('set','Set',1,22000);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('beef','Beef','g',1,'kg',30000,'2026-11-19'),('box','Box','each',100,'each',10000,'2026-11-19')");
 migrateSaleCosts(d);
 const created=call(d,'','POST',{name:'Set recipe',status:'Approved',yieldQuantity:1,lines:[{itemId:'beef',lineType:'ingredient',quantity:90,unitUsed:'g'},{itemId:'box',lineType:'packaging',quantity:1,unitUsed:'each'}]});assert.equal(created.status,201);d.prepare('INSERT INTO recipe_menu_links(recipe_id,product_id) VALUES(?,?)').run(created.data.recipe.id,'set');
 d.exec("INSERT INTO order_items VALUES('sale-1'),('sale-2')");snapshotSaleCost(d,'sale-1','set',1);
 assert.equal(d.prepare("SELECT per_item_cost_minor FROM order_item_cost_snapshots WHERE order_item_id='sale-1'").get().per_item_cost_minor,2800);
 d.exec("UPDATE food_ingredients SET pack_cost_minor=40000 WHERE id='beef'");snapshotSaleCost(d,'sale-2','set',1);
 const costs=d.prepare('SELECT per_item_cost_minor FROM order_item_cost_snapshots ORDER BY order_item_id').all().map(x=>x.per_item_cost_minor);
 assert.deepEqual(costs,[2800,3700]);
});
test('sale-time modifier removals reduce stock usage and additions increase it',()=>{
 const d=db();d.exec("CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO products VALUES('burger','Burger',1,10000);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('pickle','Pickles','g',1000,'g',1000,'2026-11-20'),('cheese','Cheese','g',1000,'g',2000,'2026-11-20');INSERT INTO modifier_options VALUES('no-pickle'),('extra-cheese')");
 migrateSaleCosts(d);
 const recipe=call(d,'','POST',{name:'Burger',status:'Approved',yieldQuantity:1,lines:[{itemId:'pickle',lineType:'ingredient',quantity:10,unitUsed:'g'}]});assert.equal(recipe.status,201);d.prepare('INSERT INTO recipe_menu_links(recipe_id,product_id) VALUES(?,?)').run(recipe.data.recipe.id,'burger');
 d.exec("INSERT INTO order_items VALUES('sale-line');INSERT INTO order_item_modifiers VALUES('sale-line','no-pickle','No pickles',1),('sale-line','extra-cheese','Extra cheese',1);INSERT INTO food_modifier_ingredients VALUES('no-pickle','pickle',-10),('extra-cheese','cheese',15)");
 snapshotSaleCost(d,'sale-line','burger',2);
 const sale=d.prepare('SELECT order_item_id,quantity,complete,reason,components_json FROM order_item_cost_snapshots WHERE order_item_id=?').get('sale-line');
 assert.equal(sale.complete,1);
 assert.equal(consumptionFromSnapshots([sale],'pickle').quantity,0);
 assert.equal(consumptionFromSnapshots([sale],'cheese').quantity,30);
});
test('a case of bottles costs accurately by bottle or volume without changing pack details',()=>{
 const d=db();d.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,each_quantity,each_unit,units_per_pack,updated_at) VALUES('water','Water case','ml',12,'each',14400,600,'ml',12,'2026-11-19')");
 const saved=call(d,'','POST',{name:'Drink set',yieldQuantity:1,lines:[{itemId:'water',lineType:'ingredient',quantity:1,unitUsed:'each'}]});assert.equal(saved.status,201);assert.equal(saved.data.recipe.total_cost_minor,1200);
 const updated=call(d,'/'+saved.data.recipe.id,'PATCH',{name:'Drink set',yieldQuantity:1,lines:[{itemId:'water',lineType:'ingredient',quantity:300,unitUsed:'ml'}]});assert.equal(updated.status,200);assert.equal(updated.data.recipe.total_cost_minor,600);
 const pack=d.prepare("SELECT pack_quantity,units_per_pack,each_quantity,each_unit FROM food_ingredients WHERE id='water'").get();assert.deepEqual({...pack},{pack_quantity:12,units_per_pack:12,each_quantity:600,each_unit:'ml'});
});
test('legacy food-model edits cannot create or change menu links and preserve existing links',()=>{
 const d=db();d.exec("INSERT INTO products VALUES('old','Old item',1,10000),('new','New item',1,10000);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('bun','Bun','each',10,'each',10000,'2026-11-19')");
 const request=(path,method,body)=>{const res={writeHead(status){this.status=status},end(payload){this.data=JSON.parse(payload)}};handleFoodModel(new URL('http://localhost/v5/api/food-model'+path),method,res,d,owner,body);return res};
 const blockedCreate=request('/recipes','POST',{name:'Bun recipe',yieldQuantity:1,productId:'old',components:[{ingredientId:'bun',quantity:1}]});assert.equal(blockedCreate.status,409);
 const original=request('/recipes','POST',{name:'Bun recipe',yieldQuantity:1,components:[{ingredientId:'bun',quantity:1}]});assert.equal(original.status,200);
 const recipeId=original.data.recipe.id;
 d.prepare('UPDATE food_recipes SET status=? WHERE id=?').run('Approved',recipeId);d.prepare('UPDATE food_recipes SET product_id=? WHERE id=?').run('old',recipeId);d.prepare('INSERT INTO recipe_menu_links(recipe_id,product_id) VALUES(?,?)').run(recipeId,'old');
 const blockedChange=request('/recipes/'+recipeId,'PATCH',{name:'Bun recipe',yieldQuantity:1,productId:'new',components:[{ingredientId:'bun',quantity:1}]});assert.equal(blockedChange.status,409);
 assert.equal(request('/recipes/'+recipeId,'PATCH',{name:'Bun recipe',yieldQuantity:1,components:[{ingredientId:'bun',quantity:1}]}).status,200);
 assert.deepEqual(d.prepare('SELECT product_id FROM recipe_menu_links WHERE recipe_id=?').all(recipeId).map(x=>x.product_id),['old']);
});

test('bulk bacon purchase costs a recipe portion measured in milligrams without changing its quantity',()=>{
 const d=db();d.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('bacon','Bacon','g',1,'kg',30000,'2026-11-20')");
 const input={name:'Bacon burger',yieldQuantity:1,lines:[{itemId:'bacon',lineType:'ingredient',quantity:30000,unitUsed:'mg'}]};
 const created=call(d,'','POST',input);assert.equal(created.status,201);assert.equal(created.data.recipe.cost_per_serve_minor,900);
 const id=created.data.recipe.id;assert.equal(created.data.recipe.lines[0].quantity_base,30);
 d.exec("UPDATE food_ingredients SET pack_quantity=2 WHERE id='bacon'");
 const changed=call(d,'/'+id).data.recipe;assert.equal(changed.cost_per_serve_minor,450);assert.equal(changed.lines[0].quantity,30000);assert.equal(changed.lines[0].unit_used,'mg');
 assert.equal(d.prepare('SELECT quantity FROM food_recipe_components WHERE recipe_id=?').get(id).quantity,30);
});

test('trial recipe costs manual ingredients without purchasing records and later links a chosen item',()=>{
 const d=db();d.exec("INSERT INTO products VALUES('pineapple-burger','Pineapple Burger',1,18000);CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,per_item_cost_minor INTEGER)");
 const trial={name:'Pineapple test',status:'Draft',yieldQuantity:1,productIds:[],lines:[{manual:true,manualName:'Pineapple rings',manualBrand:'Trial',manualSupplier:'Local market',lineType:'ingredient',quantity:1,unitUsed:'each',wastePercent:10,manualPackQuantity:6,manualPackUnit:'each',manualEachQuantity:1,manualEachUnit:'each',manualPackCostMinor:6000,notes:'Test portion'}]};
 assert.equal(call(d,'','POST',{...trial,productIds:['pineapple-burger']}).status,409);
 const saved=call(d,'','POST',trial);assert.equal(saved.status,201);const id=saved.data.recipe.id;
 assert.equal(saved.data.recipe.cost_per_serve_minor,1111);assert.equal(saved.data.recipe.lines[0].cost_source,'manual estimate');
 assert.equal(d.prepare('SELECT COUNT(*) AS n FROM food_ingredients').get().n,0);
 assert.equal(d.prepare('SELECT COUNT(*) AS n FROM manual_recipe_cost_lines').get().n,1);
 assert.equal(d.prepare('SELECT COUNT(*) AS n FROM food_recipe_components').get().n,0);
 assert.equal(call(d,'/'+id).data.recipe.lines[0].name,'Pineapple rings');
 const legacyRead=(path,method='GET',body={})=>{const res={writeHead(status){this.status=status},end(payload){this.data=JSON.parse(payload)}};handleFoodModel(new URL('http://localhost/v5/api/food-model'+path),method,res,d,owner,body);return res};
 const legacyCost=legacyRead('/recipes/'+id);assert.equal(legacyCost.status,200);assert.equal(legacyCost.data.recipe.cost_per_serve_minor,1111);assert.equal(legacyCost.data.recipe.cost_status,'calculated');assert.equal(legacyCost.data.recipe.has_manual_lines,true);
 assert.equal(legacyRead('/menu-costing').data.linked_recipes.length,0);
 migrateRecipeCosting(d);assert.equal(d.prepare('SELECT COUNT(*) AS n FROM manual_recipe_cost_lines').get().n,1);
 d.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('pineapple','Pineapple rings','each',6,'each',7200,'2026-11-20')");
 const legacy={writeHead(status){this.status=status},end(payload){this.data=JSON.parse(payload)}};handleFoodModel(new URL('http://localhost/v5/api/food-model/recipes/'+id),'PATCH',legacy,d,owner,{name:'Pineapple test',yieldQuantity:1,components:[{ingredientId:'pineapple',quantity:1}]});assert.equal(legacy.status,409);
 const linked=call(d,'/'+id,'PATCH',{...trial,status:'Approved',lines:[{itemId:'pineapple',lineType:'ingredient',quantity:1,unitUsed:'each',wastePercent:10}]});
 assert.equal(linked.status,200);assert.equal(linked.data.recipe.cost_per_serve_minor,1333);
 assert.equal(d.prepare('SELECT COUNT(*) AS n FROM manual_recipe_cost_lines').get().n,0);
 assert.equal(d.prepare('SELECT COUNT(*) AS n FROM food_recipe_components').get().n,1);
});
test('direct recipe publishing is disabled for draft and approved recipes',()=>{
 const d=db();d.exec("ALTER TABLE products ADD COLUMN category TEXT;CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT,active INTEGER);INSERT INTO categories VALUES('burgers','Burgers',1)");
 const input={name:'Pineapple trial',yieldQuantity:1,lines:[{manual:true,manualName:'Pineapple rings',lineType:'ingredient',quantity:1,unitUsed:'each',manualPackQuantity:6,manualPackUnit:'each',manualPackCostMinor:6000}]};
 const created=call(d,'','POST',input);assert.equal(created.status,201);const id=created.data.recipe.id;
 const res={writeHead(status){this.status=status},end(payload){this.data=JSON.parse(payload)}};
 handleFoodModel(new URL('http://localhost/v5/api/food-model/recipes/'+id+'/publish'),'POST',res,d,owner,{name:'Pineapple Burger',category:'Burgers',priceMinor:18000});
 assert.equal(res.status,410);assert.equal(call(d,'/'+id).data.recipe.cost_per_serve_minor,1000);assert.equal(call(d,'/'+id,'PATCH',{...input,status:'Approved'}).status,200);handleFoodModel(new URL('http://localhost/v5/api/food-model/recipes/'+id+'/publish'),'POST',res,d,owner,{name:'Pineapple Burger',category:'Burgers',priceMinor:18000});assert.equal(res.status,410);assert.equal(d.prepare('SELECT COUNT(*) AS n FROM products').get().n,0);
});
test('manual costing rejects mismatched units, missing prices and unauthorized access',()=>{
 const d=db(),base={name:'Trial',yieldQuantity:1,lines:[{manual:true,manualName:'Sauce',lineType:'ingredient',quantity:20,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:10000}]};
 assert.equal(call(d,'','POST',base).status,201);
 assert.equal(call(d,'','POST',{...base,name:'Bad unit',lines:[{...base.lines[0],unitUsed:'ml'}]}).status,400);
 assert.equal(call(d,'','POST',{...base,name:'No price',lines:[{...base.lines[0],manualPackCostMinor:null}]}).status,400);
 assert.equal(call(d,'','POST',{...base,name:'No name',lines:[{...base.lines[0],manualName:''}]}).status,400);
 assert.equal(call(d,'','POST',{...base,name:'Denied'}, {id:'cashier',role:'Cashier'}).status,403);
 assert.equal(d.prepare('SELECT COUNT(*) AS n FROM manual_recipe_cost_lines').get().n,1);
});
test('manual trial cost is snapshotted for past sales',()=>{
 const d=db();d.exec("CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO products VALUES('trial','Trial burger',1,18000)");
 migrateSaleCosts(d);
 const body={name:'Trial burger',status:'Approved',yieldQuantity:1,lines:[{manual:true,manualName:'Pineapple',lineType:'ingredient',quantity:1,unitUsed:'each',manualPackQuantity:6,manualPackUnit:'each',manualPackCostMinor:6000}]};
 assert.equal(call(d,'','POST',body).status,201);
 const recipeId=d.prepare("SELECT id FROM food_recipes WHERE name='Trial burger'").get().id;d.prepare('INSERT INTO recipe_menu_links(recipe_id,product_id) VALUES(?,?)').run(recipeId,'trial');
 d.exec("INSERT INTO order_items VALUES('sale-1'),('sale-2')");snapshotSaleCost(d,'sale-1','trial',1);
 const id=d.prepare("SELECT id FROM food_recipes WHERE name='Trial burger'").get().id;
 assert.equal(call(d,'/'+id,'PATCH',{...body,lines:[{...body.lines[0],manualPackCostMinor:7200}]}).status,200);
 snapshotSaleCost(d,'sale-2','trial',1);
 assert.deepEqual(d.prepare('SELECT per_item_cost_minor FROM order_item_cost_snapshots ORDER BY order_item_id').all().map(x=>x.per_item_cost_minor),[1000,1200]);
});
test('mixed manual ingredient, purchasing item and manual packaging keep entered order and recost',()=>{
 const d=db();d.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('bacon','Bacon','g',1,'kg',30000,'2026-11-20')");
 const manual=(name,type,cost)=>({manual:true,manualName:name,lineType:type,quantity:1,unitUsed:'each',manualPackQuantity:6,manualPackUnit:'each',manualPackCostMinor:cost});
 const input={name:'Mixed trial',yieldQuantity:1,lines:[manual('Pineapple','ingredient',6000),{itemId:'bacon',lineType:'ingredient',quantity:30000,unitUsed:'mg'},manual('Trial box','packaging',3000)]};
 const created=call(d,'','POST',input);assert.equal(created.status,201);assert.equal(created.data.recipe.total_cost_minor,2400);
 assert.deepEqual(created.data.recipe.lines.map(x=>x.name),['Pineapple','Bacon','Trial box']);
 assert.equal(d.prepare('SELECT count(*) AS n FROM food_ingredients').get().n,1);
 d.exec("UPDATE food_ingredients SET pack_cost_minor=40000 WHERE id='bacon'");
 const current=call(d,'/'+created.data.recipe.id).data.recipe;
 assert.equal(current.total_cost_minor,2700);assert.deepEqual(current.lines.map(x=>x.name),['Pineapple','Bacon','Trial box']);
 const legacy={writeHead(status){this.status=status},end(payload){this.data=JSON.parse(payload)}};handleFoodModel(new URL('http://localhost/v5/api/food-model/recipes/'+created.data.recipe.id),'GET',legacy,d,owner,{});assert.equal(legacy.status,200);assert.equal(legacy.data.recipe.total_cost_minor,2700);assert.equal(legacy.data.recipe.has_manual_lines,true);
});

test('independent catalogue persists measured portions and isolates catalogue reads',()=>{const d=db();const line={manual:true,manualName:'Cheese',lineType:'ingredient',quantity:2,unitUsed:'each',manualPackQuantity:1,manualPackUnit:'kg',manualEachQuantity:10,manualEachUnit:'g',manualPackCostMinor:35000};const body={name:'Cheese burger',yieldQuantity:1,lines:[line]};assert.equal(call(d,'','POST',body,{...owner,tenantId:undefined}).status,403);const saved=call(d,'','POST',body);assert.equal(saved.status,201);assert.equal(saved.data.recipe.cost_per_serve_minor,700);assert.equal(call(d,'','POST',{...body,name:'Double cheese'}).status,201);assert.equal(call(d,'/ingredients').data.ingredients.length,1);assert.equal(call(d,'/ingredients','GET',{}, {...owner,tenantId:'other'}).data.ingredients.length,0);assert.equal(d.prepare('SELECT count(*) AS n FROM food_ingredients').get().n,0);d.close()});

test('manual food ingredient yield loss is rounded to minor currency units',()=>{const d=db();const line={manual:true,manualName:'Cheese',lineType:'ingredient',quantity:20,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:35000,wastePercent:5};const body={name:'Waste test',yieldQuantity:1,lines:[line]};const saved=call(d,'','POST',body);assert.equal(saved.status,201);assert.equal(saved.data.recipe.cost_per_serve_minor,737);assert.equal(call(d,'','POST',{...body,name:'Invalid waste',lines:[{...line,wastePercent:100}]}).status,400);d.close()});
test('purchasing-backed ingredient yield loss uses the usable fraction',()=>{const d=db();d.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('cheese','Cheese','g',1,'kg',35000,'2026-11-20')");const line={itemId:'cheese',lineType:'ingredient',quantity:20,unitUsed:'g',wastePercent:5};const saved=call(d,'','POST',{name:'Purchased cheese yield test',yieldQuantity:1,lines:[line]});assert.equal(saved.status,201);assert.equal(saved.data.recipe.cost_per_serve_minor,737);assert.equal(call(d,'','POST',{name:'Invalid purchased waste',yieldQuantity:1,lines:[{...line,wastePercent:100}]}).status,400);d.close()});
test('snapshot records dimension of base quantity, and old each labels cannot determine that dimension',()=>{
 const d=db();d.exec("INSERT INTO products VALUES('cans','Four cans',1,10000);CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT, option_id TEXT, option_name TEXT, quantity INTEGER);INSERT INTO order_items VALUES('v'),('m');INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,each_quantity,each_unit,updated_at) VALUES('can','Mystery Can','ml',1,'each',1000,325,'ml','2026-12-16')");
 migrateSaleCosts(d);
 const saved=call(d,'','POST',{name:'Four cans',yieldQuantity:1,status:'Approved',lines:[{itemId:'can',quantity:4,unitUsed:'each',lineType:'ingredient'}]});
 assert.equal(saved.status,201);
 d.prepare("INSERT INTO recipe_menu_links VALUES(?,'cans')").run(saved.data.recipe.id);
 snapshotSaleCost(d,'v','cans',1);
 d.exec("UPDATE food_ingredients SET base_unit='g',each_unit='g' WHERE id='can'");
 snapshotSaleCost(d,'m','cans',1);
 const get=id=>JSON.parse(d.prepare("SELECT components_json FROM order_item_cost_snapshots WHERE order_item_id=?").get(id).components_json)[0];
 const volume=get('v'),mass=get('m');
 assert.equal(volume.stock_base_per_item,1300);assert.equal(mass.stock_base_per_item,1300);
 assert.equal(volume.stock_unit,'ml');assert.equal(mass.stock_unit,'g');
 const oldFormat=c=>({...c,stock_unit:c.unit});
 assert.deepEqual(oldFormat(volume),oldFormat(mass));
 assert.equal(get('v').stock_unit,'ml');
});
test('unmapped and unsupported negative modifiers retain provenance without hiding a mapped additive',()=>{
 const d=db();d.exec("CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY,name TEXT);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO products VALUES('burger','Burger',1,10000);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('patty','Patty','g',1000,'g',1000,'2026-11-20'),('bacon','Bacon','g',1000,'g',2000,'2026-11-20');INSERT INTO order_items VALUES('sale')");
 migrateSaleCosts(d);
 const saved=call(d,'','POST',{name:'Burger',yieldQuantity:1,lines:[{itemId:'patty',lineType:'ingredient',quantity:90,unitUsed:'g'}]});assert.equal(saved.status,201);d.prepare("INSERT INTO recipe_menu_links VALUES(?,'burger')").run(saved.data.recipe.id);
 d.exec("INSERT INTO modifier_options(id,name) VALUES('missing','Missing'),('remove','No bacon'),('extra','Extra bacon');INSERT INTO order_item_modifiers VALUES('sale','missing','Missing',1),('sale','remove','No bacon',1),('sale','extra','Extra bacon',2);INSERT INTO food_modifier_ingredients VALUES('remove','bacon',-1),('extra','bacon',15)");
 snapshotSaleCost(d,'sale','burger',3);
 const row=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='sale'").get();
 const mods=JSON.parse(row.components_json).filter(c=>c.line_type==='modifier');
 assert.equal(row.complete,0);assert.equal(row.total_cost_minor,null);
 const get=option=>mods.find(c=>c.option_id===option);
 assert.equal(get('missing').stock_base_per_item,null);assert.equal(get('remove').stock_base_per_item,null);
 assert.equal(get('extra').stock_base_per_item,30);assert.equal(get('extra').option_quantity,2);
 assert.equal(consumptionFromSnapshots([row],'bacon').quantity,null);
 d.exec("INSERT INTO order_items VALUES('capped');INSERT INTO modifier_options(id,name) VALUES('first','Less patty'),('second','Even less patty');INSERT INTO order_item_modifiers VALUES('capped','first','Less patty',1),('capped','second','Even less patty',1);INSERT INTO food_modifier_ingredients VALUES('first','patty',-60),('second','patty',-40)");
 snapshotSaleCost(d,'capped','burger',1);
 const capped=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='capped'").get();
 const reductions=JSON.parse(capped.components_json).filter(c=>c.line_type==='modifier');
 assert.equal(reductions.find(c=>c.option_id==='first').stock_base_per_item,-60);
 assert.equal(reductions.find(c=>c.option_id==='second').stock_base_per_item,null);
 assert.equal(capped.complete,0);assert.equal(consumptionFromSnapshots([capped],'patty').quantity,null);

});
test('sale snapshots price a 325 ml modifier as one of six from a ฿79 pack',()=>{
 const d=db();
 d.exec("INSERT INTO products VALUES('burger','Burger',1,10000);CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO order_items VALUES('sale');INSERT INTO modifier_options VALUES('drink');INSERT INTO order_item_modifiers VALUES('sale','drink','Drink',1);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,each_quantity,each_unit,updated_at) VALUES('cola','Cola','ml',6,'each',7900,325,'ml','2026-12-17'),('patty','Patty','g',1,'kg',1000,1,'each','2026-12-17')");
 migrateSaleCosts(d);
 const saved=call(d,'','POST',{name:'Burger',yieldQuantity:1,lines:[{itemId:'patty',lineType:'ingredient',quantity:100,unitUsed:'g'}]});
 assert.equal(saved.status,201);
 d.prepare("INSERT INTO recipe_menu_links VALUES(?,'burger')").run(saved.data.recipe.id);
 d.exec("INSERT INTO food_modifier_ingredients VALUES('drink','cola',325)");
 snapshotSaleCost(d,'sale','burger',1);
 const row=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='sale'").get();
 assert.equal(row.complete,1);assert.equal(row.total_cost_minor,1417);
 const cola=JSON.parse(row.components_json).find(x=>x.option_id==='drink');
 assert.equal(cola.cost_minor,1317);assert.equal(cola.stock_base_per_item,325);assert.equal(cola.stock_unit,'ml');
});
test('exact option recipe, manual canonical parent removal and explicit re-add coexist',()=>{
 const d=db();d.exec("INSERT INTO products VALUES('burger','Burger',1,10000);CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO order_items VALUES('sale');INSERT INTO modifier_options VALUES('actual'),('similar'),('remove');INSERT INTO order_item_modifiers VALUES('sale','actual','Same label',2),('sale','remove','No Bacon',3);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('bacon','Bacon','g',1,'kg',1000,'2026-12-18'),('beef','Beef','g',1,'kg',1000,'2026-12-18')");
 migrateSaleCosts(d);
 const parent=call(d,'','POST',{name:'Burger',yieldQuantity:2,lines:[{manual:true,manualName:'House Bacon Alias',lineType:'ingredient',quantity:40,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:1000}]});
 const option=call(d,'','POST',{name:'Patty option',yieldQuantity:1,lines:[{itemId:'beef',lineType:'ingredient',quantity:90,unitUsed:'g'}]});
 assert.equal(parent.status,201);assert.equal(option.status,201);
 d.prepare("INSERT INTO recipe_menu_links VALUES(?,'burger')").run(parent.data.recipe.id);
 d.prepare("INSERT INTO food_modifier_recipe_links VALUES('actual',?)").run(option.data.recipe.id);
 d.exec("INSERT INTO food_manual_recipe_stock_links SELECT id,'bacon','g' FROM manual_recipe_cost_lines;INSERT INTO food_modifier_removal_ingredients VALUES('remove','bacon');INSERT INTO food_modifier_ingredients VALUES('actual','bacon',5)");
 snapshotSaleCost(d,'sale','burger',2);
 const row=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='sale'").get();
 const lines=JSON.parse(row.components_json);
 assert.equal(row.complete,1);assert.equal(lines.find(c=>c.source_name==='House Bacon Alias').name,'Bacon');assert.equal(lines.find(c=>c.component_source==='remove_parent').stock_base_per_item,-20);
 assert.equal(consumptionFromSnapshots([row],'bacon').quantity,20);
 assert.equal(consumptionFromSnapshots([row],'beef').quantity,360);
 assert.equal(row.total_cost_minor,380);
 d.exec("INSERT INTO order_items VALUES('partial');INSERT INTO order_item_modifiers VALUES('partial','remove','No Bacon',1)");
 const originalMapping=d.prepare("SELECT manual_line_id FROM food_manual_recipe_stock_links").get().manual_line_id;
 const edit=call(d,'/'+parent.data.recipe.id,'PATCH',{name:'Burger',yieldQuantity:2,lines:[{manual:true,manualName:'House Bacon Alias',lineType:'ingredient',quantity:40,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:1000},{manual:true,manualName:'Unmapped Water',lineType:'ingredient',quantity:10,unitUsed:'ml',manualPackQuantity:1,manualPackUnit:'L',manualPackCostMinor:1000}]});
 assert.equal(edit.status,200);
 assert.equal(d.prepare("SELECT id FROM manual_recipe_cost_lines WHERE name='House Bacon Alias'").get().id,originalMapping);
 assert.equal(d.prepare("SELECT manual_line_id FROM food_manual_recipe_stock_links").get().manual_line_id,originalMapping);
 snapshotSaleCost(d,'partial','burger',1);
 const partial=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='partial'").get();
 const deduction=JSON.parse(partial.components_json).find(c=>c.component_source==='remove_parent');
 assert.equal(deduction.stock_base_per_item,-20);assert.match(deduction.issue,/coverage is incomplete/);
 assert.equal(consumptionFromSnapshots([partial],'bacon').quantity,null);
 const duplicate={manual:true,manualName:'House Bacon Alias',lineType:'ingredient',quantity:40,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:1000};
 assert.equal(call(d,'/'+parent.data.recipe.id,'PATCH',{name:'Burger',yieldQuantity:2,lines:[duplicate,duplicate]}).status,200);
 assert.equal(d.prepare("SELECT COUNT(*) n FROM food_manual_recipe_stock_links").get().n,0);
 d.exec("DROP TABLE food_manual_recipe_stock_links;DROP TABLE food_modifier_removal_ingredients;DROP TABLE food_modifier_recipe_links;INSERT INTO order_items VALUES('legacy')");
 snapshotSaleCost(d,'legacy','burger',1);
 assert.equal(d.prepare("SELECT complete FROM order_item_cost_snapshots WHERE order_item_id='legacy'").get().complete,1);
});

test('multiple verified removals reconcile to the rounded batch parent and preserve other components',()=>{
 const d=db();
 d.exec("INSERT INTO products VALUES('burger','Burger',1,10000);CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO order_items VALUES('both'),('one');INSERT INTO modifier_options VALUES('no-a'),('no-b');INSERT INTO order_item_modifiers VALUES('both','no-a','No A',1),('both','no-b','No B',1),('one','no-a','No A',1);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('a','A','g',1,'g',101,'2026-12-18'),('b','B','g',1,'g',101,'2026-12-18')");
 migrateSaleCosts(d);
 const saved=call(d,'','POST',{name:'Burger',yieldQuantity:2,lines:[{itemId:'a',lineType:'ingredient',quantity:1,unitUsed:'g'},{itemId:'b',lineType:'ingredient',quantity:1,unitUsed:'g'}]});
 assert.equal(saved.status,201);
 d.prepare("INSERT INTO recipe_menu_links VALUES(?,'burger')").run(saved.data.recipe.id);
 d.exec("INSERT INTO food_modifier_removal_ingredients VALUES('no-a','a'),('no-b','b')");
 snapshotSaleCost(d,'both','burger',1);snapshotSaleCost(d,'one','burger',1);
 const read=id=>d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id=?").get(id);
 assert.equal(read('both').complete,1);assert.equal(read('both').total_cost_minor,0);
 assert.equal(consumptionFromSnapshots([read('both')],'a').quantity,0);
 assert.equal(read('one').total_cost_minor,51);
 assert.equal(consumptionFromSnapshots([read('one')],'b').quantity,0.5);
});

test('shared removal option: fully identified parent absence is an explicit zero, present target reduces exact ID, unlinked and ambiguous parents remain unknown',()=>{
 const d=db();d.exec("CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO modifier_options VALUES('no-lettuce');INSERT INTO products VALUES('absent','Single',1,10000),('present','Double',1,10000),('unknown','Manual',1,10000),('ambiguous','Duplicate ID',1,10000);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('meat','Meat','g',1,'kg',20000,'2026-12-18'),('lettuce','Lettuce','g',1,'kg',8000,'2026-12-18'),('other-lettuce','Lettuce','g',1,'kg',9000,'2026-12-18')");
 migrateSaleCosts(d);d.exec("INSERT INTO food_modifier_removal_ingredients VALUES('no-lettuce','lettuce')");
 const meat={itemId:'meat',lineType:'ingredient',quantity:90,unitUsed:'g'},lettuce={itemId:'lettuce',lineType:'ingredient',quantity:20,unitUsed:'g'};
 const manual={manual:true,manualName:'Unknown ingredient',lineType:'ingredient',quantity:10,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:1000};
 for(const [id,lines] of [['absent',[meat]],['present',[meat,lettuce]],['unknown',[meat,manual]],['ambiguous',[meat,{...lettuce,itemId:'other-lettuce'}]]]){
  const created=call(d,'','POST',{name:id+' recipe',yieldQuantity:1,status:'Approved',lines});assert.equal(created.status,201);
  d.prepare('INSERT INTO recipe_menu_links VALUES(?,?)').run(created.data.recipe.id,id);
  d.prepare('INSERT INTO order_items VALUES(?)').run('sale-'+id);d.prepare("INSERT INTO order_item_modifiers VALUES(?,'no-lettuce','No Lettuce',1)").run('sale-'+id);
  snapshotSaleCost(d,'sale-'+id,id,1);
 }
 const snap=id=>d.prepare('SELECT * FROM order_item_cost_snapshots WHERE order_item_id=?').get('sale-'+id);
 const removal=id=>JSON.parse(snap(id).components_json).find(c=>c.component_source==='remove_parent');
 assert.equal(snap('absent').complete,1);assert.equal(snap('absent').per_item_cost_minor,1800);
 assert.equal(removal('absent').stock_base_per_item,0);assert.equal(removal('absent').cost_minor,0);
 assert.equal(removal('absent').removal_outcome,'not_present_in_complete_parent');
 assert.equal(snap('present').complete,1);assert.equal(snap('present').per_item_cost_minor,1800);
 assert.equal(removal('present').stock_base_per_item,-20);assert.equal(removal('present').cost_minor,-160);
 assert.equal(snap('unknown').complete,0);assert.equal(removal('unknown').stock_base_per_item,null);
 assert.equal(snap('ambiguous').complete,0);assert.equal(removal('ambiguous').stock_base_per_item,null);
 d.close();
});
test('future manual stock link is explicit, not inferred from exact title; mismatch cannot map or reprice old/current recipe',()=>{
 const d=db();d.exec("CREATE TABLE order_items(id TEXT PRIMARY KEY);CREATE TABLE modifier_options(id TEXT PRIMARY KEY);CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);INSERT INTO products VALUES('meal','Meal',1,10000);INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('correct','Test ingredient 8mm','g',2,'kg',21000,'2026-12-18'),('wrong-unit','Test ingredient 8mm','each',1,'each',900,'2026-12-18')");
 migrateSaleCosts(d);
 const body={name:'Manual fries',yieldQuantity:1,status:'Approved',lines:[{manual:true,manualName:'Test ingredient 8mm',lineType:'ingredient',quantity:125,unitUsed:'g',manualPackQuantity:2,manualPackUnit:'kg',manualPackCostMinor:8000}]};
 const created=call(d,'','POST',body);assert.equal(created.status,201);
 const recipeId=created.data.recipe.id,manualId=created.data.recipe.lines[0].id;
 d.prepare('INSERT INTO recipe_menu_links VALUES(?,?)').run(recipeId,'meal');
 d.exec("INSERT INTO order_items VALUES('before'),('mismatch'),('after'),('after-edit')");
 snapshotSaleCost(d,'before','meal',1);
 const prior=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='before'").get();
 assert.equal(JSON.parse(prior.components_json)[0].ingredient_id,null,'no title-matching link');
 const originalCost=prior.per_item_cost_minor;assert.equal(originalCost,500);
 d.prepare('INSERT INTO food_manual_recipe_stock_links VALUES(?,?,?)').run(manualId,'wrong-unit','g');snapshotSaleCost(d,'mismatch','meal',1);
 const mismatch=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='mismatch'").get();
 assert.equal(JSON.parse(mismatch.components_json)[0].ingredient_id,null);assert.match(JSON.parse(mismatch.components_json)[0].issue,/unit mismatch/);
 assert.equal(mismatch.per_item_cost_minor,originalCost);
 d.prepare('UPDATE food_manual_recipe_stock_links SET ingredient_id=? WHERE manual_line_id=?').run('correct',manualId);
 snapshotSaleCost(d,'after','meal',1);
 const after=d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='after'").get();
 assert.equal(JSON.parse(after.components_json)[0].ingredient_id,'correct');assert.equal(JSON.parse(after.components_json)[0].stock_base_per_item,125);assert.equal(after.per_item_cost_minor,originalCost);
 assert.equal(call(d,'/'+recipeId).data.recipe.cost_per_serve_minor,originalCost);
 d.exec("UPDATE food_ingredients SET pack_cost_minor=29999 WHERE id='correct'");snapshotSaleCost(d,'after-edit','meal',1);assert.equal(d.prepare("SELECT per_item_cost_minor FROM order_item_cost_snapshots WHERE order_item_id='after-edit'").get().per_item_cost_minor,originalCost);
 assert.deepEqual(d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='before'").get(),prior);
 assert.deepEqual(d.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='mismatch'").get(),mismatch);
 d.close();
});
