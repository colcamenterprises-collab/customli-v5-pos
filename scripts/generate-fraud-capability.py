#!/usr/bin/env python3
import hashlib,json,pathlib,re,sys
FILES = ('server.mjs', 'staff-app-access.mjs', 'platform-auth-client.mjs', 'migrate-tenant-scoping.mjs', 'fraud-audit.mjs', 'fraud-finance.mjs', 'fraud-finance-reconcile.mjs', 'fraud-exceptions.mjs', 'fraud-kitchen-stock.mjs', 'grok-fraud-monitor.mjs', 'manual-stock-link-review.mjs', 'drawer-control.mjs', 'cleared-tickets.mjs', 'ticket-journal.mjs', 'approvals.mjs', 'phase1-order.mjs', 'stock-control.mjs', 'stock-math.mjs', 'sales-costs.mjs', 'reporting.mjs', 'print-model.mjs', 'print-render.mjs', 'print-service.mjs', 'payment-request.jsx', 'src.jsx', 'fraud-finance-ui.jsx', 'cleared-ticket-client.mjs', 'ticket-journal-client.mjs', 'native-bluetooth.mjs', 'native-print-queue.mjs', 'native-storage.mjs', 'scripts/build-android.mjs', 'android-v5/app/src/main/java/io/customli/pos/ThermalPrinterPlugin.java', 'android-v5/app/src/main/java/io/customli/pos/EscPosRasterGuard.java', 'scripts/release-gate.py', 'package.json', 'package-lock.json', '.github/workflows/pos-release-gate.yml', 'scripts/generate-fraud-capability.py', 'qa/cleared-ticket-client.test.mjs', 'qa/cleared-tickets.http.test.mjs', 'qa/cleared-tickets.e2e.mjs', 'qa/ticket-journal-client.test.mjs', 'qa/ticket-journal.http.test.mjs', 'qa/ticket-journal.e2e.mjs', 'qa/fraud-audit.test.mjs', 'qa/fraud-drawer-control.test.mjs', 'qa/fraud-kitchen-stock.test.mjs', 'qa/fraud-finance-reconcile.test.mjs', 'qa/fraud-finance-rollback.test.mjs', 'qa/fraud-finance-portable.http.test.mjs', 'qa/manual-stock-link-review.test.mjs', 'qa/fraud-exceptions.test.mjs', 'qa/grok-fraud-monitor.test.mjs', 'qa/native-drawer.test.mjs', 'qa/native-bluetooth.test.mjs', 'android-v5/asset-contract.test.mjs', 'closing-waste-client.mjs', 'closing-waste.jsx', 'closing-waste.module.css', 'locale-catalog.mjs', 'locale-ui.jsx', 'select.jsx', 'qa/closing-waste-client.test.mjs', 'qa/shift-submitted.e2e.mjs', 'qa/stock-control.test.mjs', 'purchasing.mjs', 'purchasing-authority-reference.mjs', 'scripts/build-purchasing-authority-reference.mjs', 'qa/purchasing-authority-reference.test.mjs')
if len(sys.argv)!=2:raise SystemExit("Usage: generate-fraud-capability.py <exact tested runtime>")
root=pathlib.Path(sys.argv[1]);source=root/"CUSTOMLI_V5_SOURCE_COMMIT"
if not source.is_file() or source.is_symlink():raise SystemExit("Invalid source marker")
commit=source.read_text(encoding="ascii").strip()
if not re.fullmatch("[0-9a-f]{40}",commit):raise SystemExit("Invalid source marker")
pins={}
for name in FILES:
 p=root/name
 if not p.is_file() or p.is_symlink() or p.resolve(strict=True)!=root.resolve(strict=True)/name:raise SystemExit("Unsafe or missing fraud source: "+name)
 pins[name]=hashlib.sha256(p.read_bytes()).hexdigest()
profile=hashlib.sha256(json.dumps(pins,sort_keys=True,separators=(",",":")).encode()).hexdigest()
record={"schema":1,"fraud_marker_versions":[1],"profile":profile,"source_commit":commit,"files":pins}
with (root/"CUSTOMLI_V5_FRAUD_CAPABILITY.json").open("x",encoding="utf8") as f:json.dump(record,f,sort_keys=True,separators=(",",":"));f.write("\n")
