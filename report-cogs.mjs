// This finance-only archive has no startup migration or application write endpoint.
// Install it only through an audited offline import for a confirmed closed shift.
export const reportCogsSchema=`
 CREATE TABLE IF NOT EXISTS report_reconstructed_cogs(
  tenant_id TEXT NOT NULL, shift_id TEXT NOT NULL REFERENCES shifts(id),
  order_item_id TEXT NOT NULL REFERENCES order_items(id), quantity INTEGER NOT NULL CHECK(quantity>0),
  recipe_id TEXT NOT NULL, per_item_cost_minor INTEGER NOT NULL CHECK(per_item_cost_minor>=0),
  method TEXT NOT NULL CHECK(method='linked-recipe-retrospective'),
  calculated_at TEXT NOT NULL, loaded_by TEXT NOT NULL,
  PRIMARY KEY(tenant_id,shift_id,order_item_id)
 ) STRICT;
 CREATE TRIGGER IF NOT EXISTS report_reconstructed_cogs_no_update BEFORE UPDATE ON report_reconstructed_cogs
 BEGIN SELECT RAISE(ABORT,'Reconstructed reporting costs are immutable'); END;
`;
export function reportingCostOverlay(db,user,hasSnapshots=true){
 const enabled=hasSnapshots&&Boolean(user?.tenantId)&&Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='report_reconstructed_cogs'").get());
 const join=enabled?`LEFT JOIN report_reconstructed_cogs e ON e.tenant_id=? AND e.shift_id=o.shift_id AND e.order_item_id=oi.id AND e.quantity=oi.quantity AND e.method='linked-recipe-retrospective' AND coalesce(c.complete,0)<>1 AND EXISTS(SELECT 1 FROM shifts target WHERE target.id=e.shift_id AND target.closed_at IS NOT NULL)`:'';
 return {join,args:enabled?[user.tenantId]:[],per:enabled?'CASE WHEN e.order_item_id IS NOT NULL THEN e.per_item_cost_minor ELSE c.per_item_cost_minor END':'c.per_item_cost_minor',total:enabled?'CASE WHEN e.order_item_id IS NOT NULL THEN e.per_item_cost_minor*oi.quantity ELSE c.total_cost_minor END':'c.total_cost_minor',complete:enabled?'CASE WHEN e.order_item_id IS NOT NULL THEN 1 ELSE c.complete END':'c.complete',estimated:enabled?'CASE WHEN e.order_item_id IS NOT NULL THEN 1 ELSE 0 END':'0'};
}
