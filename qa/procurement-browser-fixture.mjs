// Disposable paired UI fixture backed by actual purchasing + stock handlers.
// Local loopback only. Do not import into the production server.
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel} from '../food-model.mjs';
import {migratePurchasing,handlePurchasing} from '../purchasing.mjs';
import {migrateRecipeCosting,costRecipe} from '../recipe-costing.mjs';
import {migrateStockControl,handleStockControl} from '../stock-control.mjs';
import {migrateLanguagePolicy} from '../language-policy.mjs';
import {migrateMenuTranslations} from '../menu-translations.mjs';
const tenant='procurement-qa',location='qa-location';
export async function startProcurementBrowserFixture(port=0){
 if(process.env.PLATFORM_TENANT_ID&&process.env.PLATFORM_TENANT_ID!==tenant)throw Error('Refusing to run fixture with configured tenant');
 process.env.PLATFORM_TENANT_ID=tenant;process.env.PLATFORM_LOCATION_ID=location;process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=JSON.stringify([tenant,location]);
 const db=new DatabaseSync(':memory:');
 const owner={id:'owner',role:'Owner',tenantId:tenant,device:{locationId:location},permissions:new Set(['operations.stock.configure','operations.purchasing','operations.stock.requisition','operations.stock.count','operations.stock.purchase','operations.stock.receive','operations.stock.history','operations.stock.approve'])};
 const staff={id:'staff',role:'Cashier',tenantId:tenant,device:{locationId:location},permissions:new Set(['operations.stock.requisition','operations.stock.count','operations.stock.receive'])};
 const manager={...owner,id:'manager',role:'Manager'}; // can manage ordinary purchasing, no procurement ownership
 const seed=()=>{
  db.exec("PRAGMA foreign_keys=ON;CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER);CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_groups(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_options(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER);CREATE TABLE orders(id TEXT PRIMARY KEY,created_at TEXT,status TEXT);CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT);");
  migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);migrateStockControl(db);migrateLanguagePolicy(db);migrateMenuTranslations(db);
  db.exec("ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT;INSERT INTO purchasing_suppliers(id,name) VALUES('makro','Makro');INSERT INTO shifts VALUES('closed','2026-12-24T10:00:00Z','2026-12-24T20:00:00Z',0);");
  const cat=db.prepare("SELECT id FROM purchasing_categories WHERE name='Beverages'").get()?.id;
  const add=(id,name,pack,packUnit,each,eachUnit,base,price,sku,ownerId,brand)=>db.prepare('INSERT INTO food_ingredients(id,name,brand,base_unit,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor,supplier_id,supplier_sku,category_id,updated_at,active,tenant_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)').run(id,name,brand,base,pack,packUnit,each,eachUnit,price,'makro',sku,cat,'2026-12-24',ownerId);
  add('coke-stock','Coke Zero',6,'each',1,'each','each',8400,'',tenant,'Coke');
  add('coke-offer','Coke Zero supplier 325ml',6,'each',325,'ml','ml',8100,'946082',null,'');
  add('different','Distinct drink',6,'each',325,'ml','ml',8500,'DISTINCT',tenant,'Another brand');
  add('bun-count','Burger Buns',1,'each',1,'each','each',800,'BUN',tenant,'Bakery');
  add('bun-recipe','Burger Bun recipe',1,'each',1,'each','each',800,'',tenant,'Bakery');
  db.exec("INSERT INTO stock_item_policies(tenant_id,location_id,item_id,count_enabled,frequency,count_unit,updated_at) VALUES('procurement-qa','qa-location','bun-count',1,'daily','each','2026-12-24')");
  db.exec("INSERT INTO food_recipes(id,name,yield_quantity,packaging_cost_minor,waste_percent,updated_at) VALUES('recipe','Drink',1,0,0,'2026-12-24'),('bun-recipe-cost','Burger',1,0,0,'2026-12-24');INSERT INTO recipe_cost_lines(id,recipe_id,item_id,line_type,quantity,unit_used,waste_percent) VALUES('r1','recipe','coke-stock','ingredient',1,'each',0),('r2','bun-recipe-cost','bun-recipe','ingredient',1,'each',0);");
 };
 seed();
 const summary=()=>({links:db.prepare('SELECT * FROM stock_procurement_links ORDER BY source_item_id').all(),attributions:db.prepare('SELECT * FROM stock_count_attribution_events ORDER BY effective_at').all(),reqs:db.prepare('SELECT * FROM stock_requisitions ORDER BY created_at').all(),lines:db.prepare('SELECT * FROM stock_requisition_items ORDER BY item_id').all(),purchases:db.prepare('SELECT * FROM stock_purchases').all(),purchaseLines:db.prepare('SELECT * FROM stock_purchase_lines').all(),receipts:db.prepare('SELECT * FROM stock_receipts').all(),movements:db.prepare('SELECT * FROM stock_movements').all(),recipeCost:costRecipe(db,db.prepare('SELECT * FROM food_recipes WHERE id=?').get('recipe')).cost_per_serve_minor,ingredientCost:db.prepare("SELECT pack_cost_minor FROM food_ingredients WHERE id='coke-stock'").get().pack_cost_minor,priceHistoryCount:db.prepare('SELECT COUNT(*) n FROM purchasing_price_history').get().n});
 const json=(res,status,body)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(body))};
 const server=http.createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,PATCH,DELETE,OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type,X-QA-Role');
  if(req.method==='OPTIONS'){res.statusCode=204;res.end();return}
  try{
   const url=new URL(req.url,'http://127.0.0.1');
   if(url.pathname==='/__fixture/status')return json(res,200,summary());
   if(url.pathname==='/__fixture/arm'&&req.method==='POST'){if(url.searchParams.get('enabled')==='1')process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=JSON.stringify([tenant,location]);else delete process.env.V5_PROCUREMENT_ACTIVATION_SCOPE;return json(res,200,{ok:true})}
   if(url.pathname==='/__fixture/change-price'&&req.method==='POST'){db.prepare("UPDATE food_ingredients SET pack_cost_minor=9900 WHERE id='coke-offer'").run();return json(res,200,{ok:true})}
   if(url.pathname==='/__fixture/change-pack'&&req.method==='POST'){db.prepare("UPDATE food_ingredients SET pack_quantity=? WHERE id='coke-offer'").run(Number(url.searchParams.get('n')||12));return json(res,200,{ok:true})}
   if(url.pathname==='/__fixture/archive-canonical'&&req.method==='POST'){db.prepare("UPDATE food_ingredients SET active=0 WHERE id='coke-stock'").run();return json(res,200,{ok:true})}
   const role=req.headers['x-qa-role'],user=role==='owner'?owner:role==='manager'?manager:role==='staff'?staff:null;
   if(!user)return json(res,403,{message:'QA fixture role required'});
   let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{};
   if(url.pathname.startsWith('/purchasing'))return handlePurchasing(url,req.method,res,db,user,body);
   if(url.pathname.startsWith('/stock-control'))return handleStockControl(url,req.method,res,db,user,body);
   return json(res,404,{message:'QA fixture endpoint not found'});
  }catch(e){json(res,500,{message:e.message})}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve)});
 return {url:'http://127.0.0.1:'+server.address().port,summary,close:()=>new Promise(resolve=>server.close(()=>{db.close();resolve()}))};
}
