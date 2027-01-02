import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import net from 'node:net';
import { startPlatformAuthFixture } from './platform-auth-fixture.mjs';

const data = mkdtempSync(path.join(tmpdir(), 'v5-receipt-qa-'));
const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});
const identity = await startPlatformAuthFixture();
identity.setRole('Manager');
const base = 'http://127.0.0.1:' + port + '/v5/api';
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: new URL('..', import.meta.url).pathname.replace(/\/qa\/$/, '/'),
  env: {
    ...process.env,
    PORT: String(port),
    V5_DATA_DIR: data,
    V5_KDS_ROUTING_ENABLED: '0',
    V5_REQUIRE_STAFF_ACCESS: 'false',
    PLATFORM_AUTH_INTROSPECT_URL: identity.url + '/introspect',
    PLATFORM_AUTH_SERVICE_SECRET: identity.secret,
    PLATFORM_TENANT_ID: identity.tenantId,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stderr.on('data', (b) => { output += String(b).slice(0, 500); });
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/readyz'); if (r.ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert(ready, 'API did not start: ' + output);
  const headers = { Authorization: 'Bearer ' + identity.token, 'Content-Type': 'application/json' };
  const req = async (route, body) => {
    const r = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
    const resData = await r.json();
    assert(r.ok, JSON.stringify(resData));
    return resData;
  };
  await req('/shift/open', { openingCash: 0 });
  const jpeg = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const receiptPhoto = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  await req('/shift/close', { closingCash: 0, movements: [{ direction: 'out', amount: 25, description: 'Test expense', place: 'Makro', receiptPhoto }] });
  const db = new DatabaseSync(path.join(data, 'pos.sqlite'));
  const movement = db.prepare('SELECT id FROM shift_cash_movements WHERE description=?').get('Test expense');
  assert(movement);
  const stored = db.prepare('SELECT image_jpeg FROM shift_movement_receipts WHERE movement_id=?').get(movement.id);
  assert.deepEqual(Buffer.from(stored.image_jpeg), jpeg);
  const image = await fetch(base + '/shift-expense-receipt/' + movement.id, { headers });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg);
  const bad = await fetch(base + '/shift-expense-receipt/unknown', { headers });
  assert.equal(bad.status, 404);
  db.close();
  console.log('PASS: expense camera JPEG persists transactionally with shift close; authenticated manager retrieval; missing receipt 404');
} finally {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((res) => child.once('exit', res));
    child.kill('SIGTERM');
    await exited;
  }
  await identity.close();
  rmSync(data, { recursive: true, force: true });
}
