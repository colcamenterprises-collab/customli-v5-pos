import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { startPlatformAuthFixture } from './qa/platform-auth-fixture.mjs';

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

test('Approved discounts are server-enforced without manager PIN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v5-discounts-'));
  const port = await freePort();
  const identity = await startPlatformAuthFixture();
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url).pathname,
    env: {
      ...process.env,
      V5_DATA_DIR: dir,
      PORT: String(port),
      V5_DEMO_SEED: '1',
      V5_KDS_ROUTING_ENABLED: '0',
      V5_REQUIRE_STAFF_ACCESS: 'false',
      PLATFORM_AUTH_INTROSPECT_URL: identity.url + '/introspect',
      PLATFORM_AUTH_SERVICE_SECRET: identity.secret,
      PLATFORM_TENANT_ID: identity.tenantId,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stderr.on('data', (b) => { output += String(b).slice(0, 500); });
  const req = async (route, method = 'GET', data) => {
    const r = await fetch('http://127.0.0.1:' + port + '/v5/api' + route, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + identity.token },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/v5/api/readyz');
        if (r.ok) { ready = true; break; }
      } catch {}
      if (proc.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(ready, 'API started: ' + output);
    identity.setRole('Manager');
    let r = await req('/discount-catalog', 'POST', { name: 'Member', kind: 'percent', value: 1000 });
    assert.equal(r.status, 403);
    identity.setRole('Owner');
    r = await req('/discount-catalog', 'POST', { name: 'Member', kind: 'percent', value: 1000 });
    assert.equal(r.status, 201, JSON.stringify(r));
    const id = r.body.id;
    r = await req('/products');
    const product = r.body[0];
    assert.ok(product, 'seeded product present');
    r = await req('/shift/open', 'POST', { openingCash: 0 });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r));
    const base = { idempotencyKey: randomUUID(), items: [{ productId: product.id, quantity: 1 }], paymentMethod: 'QR', mode: 'Takeaway' };
    r = await req('/orders', 'POST', { ...base, discountAmount: 1, discountReason: 'custom' });
    assert.equal(r.status, 400);
    r = await req('/orders', 'POST', { ...base, idempotencyKey: randomUUID(), discountId: id });
    assert.equal(r.status, 201, JSON.stringify(r));
    assert.equal(r.body.discount_total, Math.round(product.price * 0.1));
    r = await req('/discount-catalog/' + id, 'PATCH', { active: false });
    assert.equal(r.status, 200);
    r = await req('/orders', 'POST', { ...base, idempotencyKey: randomUUID(), discountId: id });
    assert.equal(r.status, 400);
  } finally {
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((res) => proc.once('exit', res));
      proc.kill('SIGTERM');
      await exited;
    }
    await identity.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
