import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import net from 'node:net';
import http from 'node:http';

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

async function startMultiRoleAuth(tenantId, roleAccounts) {
  const secret = 'qa-discount-checkout-secret-0123456789';
  const byToken = new Map(Object.entries(roleAccounts).map(([role, a]) => [a.token, { ...a, role }]));
  const server = http.createServer(async (req, res) => {
    let body = {};
    if (req.method === 'POST') {
      let raw = '';
      for await (const part of req) raw += part;
      try { body = JSON.parse(raw || '{}'); } catch {}
    }
    const json = (s, v) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.method === 'POST' && req.url === '/api/auth/introspect') {
      if (req.headers['x-platform-auth-secret'] !== secret) return json(403, { message: 'Forbidden' });
      const acct = byToken.get(body.token);
      if (!acct) return json(401, { message: 'Invalid session' });
      return json(200, {
        id: acct.id,
        email: acct.role.toLowerCase() + '@example.test',
        displayName: 'QA ' + acct.role,
        memberships: [{ tenantId, role: acct.role }],
      });
    }
    return json(404, { message: 'Not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth';
  return { url, secret, close: () => new Promise((r) => server.close(r)) };
}

test('checkout enforces cashier permissions, manager PIN, role restriction and audit identity', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'v5-discount-test-'));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port + '/v5/api';
  const tenantId = randomUUID();
  const tokens = {};
  for (const role of ['Owner', 'Manager', 'Cashier']) {
    tokens[role] = { id: randomUUID(), token: randomBytes(32).toString('base64url') };
  }
  const identity = await startMultiRoleAuth(tenantId, tokens);
  const child = spawn(process.execPath, ['--no-warnings', 'server.mjs'], {
    cwd: new URL('..', import.meta.url).pathname.replace(/\/qa\/$/, '/'),
    env: {
      ...process.env,
      V5_DATA_DIR: dir,
      PORT: String(port),
      V5_KDS_ROUTING_ENABLED: '0',
      V5_REQUIRE_STAFF_ACCESS: 'false',
      PLATFORM_AUTH_INTROSPECT_URL: identity.url + '/introspect',
      PLATFORM_AUTH_SERVICE_SECRET: identity.secret,
      PLATFORM_TENANT_ID: tenantId,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', (b) => { output += String(b).slice(0, 500); });
  t.after(async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((res) => child.once('exit', res));
      child.kill('SIGTERM');
      await exited;
    }
    await identity.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let ready = false;
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(base + '/readyz'); if (r.ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(ready, 'Isolated server did not start: ' + output.slice(0, 300));
  const db = new DatabaseSync(path.join(dir, 'pos.sqlite'));
  const now = new Date().toISOString();
  for (const role of ['Owner', 'Manager', 'Cashier']) {
    const salt = randomBytes(8).toString('hex');
    db.prepare('INSERT INTO users(id,username,role,salt,password_hash) VALUES(?,?,?,?,?)').run(
      tokens[role].id, role.toLowerCase(), role, salt, scryptSync('isolated-qa-password', salt, 64).toString('hex')
    );
  }
  const manager = tokens.Manager, pin = '468215', psalt = randomBytes(8).toString('hex');
  db.prepare('INSERT INTO manager_pins(user_id,salt,pin_hash,failed_attempts) VALUES(?,?,?,0)').run(manager.id, psalt, scryptSync(pin, psalt, 64).toString('hex'));
  db.prepare('INSERT INTO shifts(id,opened_at,opening_cash) VALUES(?,?,?)').run(randomUUID(), now, 250000);
  const fixtureProductId = randomUUID();
  db.prepare('INSERT INTO products(id,name,category,price,active) VALUES(?,?,?,?,1)').run(fixtureProductId, 'Isolated QA Burger', 'Burgers', 12000);
  const product = db.prepare('SELECT id,price FROM products WHERE id=? AND active=1').get(fixtureProductId);
  assert.ok(product);
  const make = (name, mode) => {
    const id = randomUUID();
    db.prepare('INSERT INTO discount_catalog(id,name,kind,value,active,created_by,created_at,updated_at,access_mode) VALUES(?,?,?,?,1,?,?,?,?)').run(id, name, 'percent', 1000, tokens.Owner.id, now, now, mode);
    return id;
  };
  const unrestricted = make('Cashier Ok', 'cashier'), protectedId = make('PIN Needed', 'manager_pin'), restricted = make('Owner Only', 'manager_only');
  const api = async (role, endpoint, body) => {
    const r = await fetch(base + endpoint, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + tokens[role].token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, data: await r.json() };
  };
  const attempt = (discountId, approval, extra = {}) => ({
    idempotencyKey: randomUUID(), items: [{ productId: product.id, quantity: 1 }], paymentMethod: 'QR', mode: 'Takeaway', discountId, ...(approval ? { approval } : {}), ...extra,
  });
  const visible = await api('Cashier', '/discount-catalog');
  assert.equal(visible.status, 200);
  assert.ok(visible.data.some((d) => d.id === unrestricted));
  assert.ok(visible.data.some((d) => d.id === protectedId));
  assert.ok(!visible.data.some((d) => d.id === restricted));
  let r = await api('Cashier', '/orders', attempt(unrestricted));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.discount_total, Math.round(product.price * 0.1));
  let row = db.prepare('SELECT staff_id,approved_by FROM discounts WHERE order_id=?').get(r.data.id);
  assert.equal(row.staff_id, tokens.Cashier.id);
  assert.equal(row.approved_by, tokens.Cashier.id);
  r = await api('Cashier', '/orders', attempt(protectedId)); assert.equal(r.status, 403);
  r = await api('Cashier', '/orders', attempt(protectedId, { managerId: manager.id, pin: '000000' })); assert.equal(r.status, 403);
  r = await api('Cashier', '/orders', attempt(protectedId, { managerId: manager.id, pin })); assert.equal(r.status, 201, JSON.stringify(r.data));
  row = db.prepare('SELECT staff_id,approved_by FROM discounts WHERE order_id=?').get(r.data.id);
  assert.equal(row.staff_id, tokens.Cashier.id);
  assert.equal(row.approved_by, manager.id);
  r = await api('Cashier', '/orders', attempt(restricted)); assert.equal(r.status, 403);
  r = await api('Cashier', '/orders', attempt(restricted, { managerId: manager.id, pin })); assert.equal(r.status, 403);
  r = await api('Manager', '/orders', attempt(restricted)); assert.equal(r.status, 201);
  r = await api('Owner', '/orders', attempt(restricted)); assert.equal(r.status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 4);
  db.close();
});
