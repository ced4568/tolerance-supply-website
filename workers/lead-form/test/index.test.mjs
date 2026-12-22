// Run: cd workers/lead-form && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { normalize, SITES } from '../src/index.js';

const SITE = 'https://tolerancesupply.com';
const env = {
  INTAKE_URL: 'https://intake.example.test/v1/tolerance/leads',
  CF_ACCESS_CLIENT_ID: 'id-test.access',
  CF_ACCESS_CLIENT_SECRET: 'secret-test',
};
const form = () => new URLSearchParams({
  name: 'Pat Machinist', company: 'Delta Tool', email: 'Pat@Example.com', phone: '662-555-0100',
  interest: 'Precision fasteners', quantity: '200 pcs', message: 'Want to see spindle uptime',
  consent: 'yes', website: '', started_at: String(Date.now() / 1000 - 30),
  business_unit: 'Axioveth Systems', source: 'Cold Calling', site: 'evil.example',
});

function req(body, { origin = SITE, method = 'POST', type = 'application/x-www-form-urlencoded' } = {}) {
  return new Request('https://worker.test/', {
    method,
    headers: { Origin: origin, 'Content-Type': type, 'CF-Connecting-IP': '203.0.113.9' },
    body: method === 'POST' ? String(body) : undefined,
  });
}

function mockIntake(status = 202) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (status === 'throw') throw new Error('network');
    return new Response('{"ok":true}', { status });
  };
  return calls;
}

function quiet() {
  const o = console.error;
  console.error = () => {};
  return () => { console.error = o; };
}

test('tolerancesupply.com form is forwarded once with the Access service token', async () => {
  const calls = mockIntake();
  const res = await worker.fetch(req(form()), env);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, env.INTAKE_URL);
  assert.equal(calls[0].init.headers['CF-Access-Client-Id'], 'id-test.access');
  assert.equal(calls[0].init.redirect, 'manual');
  const b = calls[0].body;
  assert.equal(b.site, 'tolerancesupply.com');
  assert.equal(b.company, 'Delta Tool');
  assert.equal(b.interest, 'Precision fasteners');
  assert.equal(b.email, 'pat@example.com');
  assert.deepEqual(b.extra, { quantity: '200 pcs' });
});

test('visitor cannot choose site, business unit or source', async () => {
  const calls = mockIntake();
  await worker.fetch(req(form()), env);
  const b = calls[0].body;
  assert.equal(b.site, 'tolerancesupply.com');
  assert.equal(b.business_unit, undefined);
  assert.equal(b.source, undefined);
});

test('www origin is accepted; other origins, including axioveth.com, are refused', async () => {
  mockIntake();
  assert.equal((await worker.fetch(req(form(), { origin: 'https://www.tolerancesupply.com' }), env)).status, 200);
  for (const origin of ['https://axioveth.com', 'https://shop.tolerancesupply.com', 'https://evil.test', '']) {
    assert.equal((await worker.fetch(req(form(), { origin }), env)).status, 403, origin);
  }
});

test('honeypot and too-fast fills look successful but create nothing', async () => {
  const calls = mockIntake();
  const bot = form(); bot.set('website', 'http://spam');
  assert.equal((await worker.fetch(req(bot), env)).status, 200);
  assert.equal(normalize(Object.fromEntries(form()), SITES[SITE], Number(form().get('started_at')) + 1).spam, true);
  assert.equal(calls.length, 0);
});

test('missing fields, bad email and missing consent are rejected before the intake', async () => {
  const calls = mockIntake();
  for (const [k, v] of [['name', ''], ['email', 'not-an-email'], ['message', ''], ['consent', '']]) {
    const f = form(); f.set(k, v);
    assert.equal((await worker.fetch(req(f), env)).status, 400, k);
  }
  assert.equal(calls.length, 0);
});

test('intake down, refusing or misconfigured gives a generic 503', async () => {
  const restore = quiet();
  try {
    for (const status of ['throw', 403, 500, 302]) {
      mockIntake(status);
      const res = await worker.fetch(req(form()), env);
      assert.equal(res.status, 503, String(status));
      assert.equal((await res.json()).error, 'Could not submit request');
    }
    mockIntake();
    assert.equal((await worker.fetch(req(form()), { ...env, CF_ACCESS_CLIENT_SECRET: '' })).status, 503);
  } finally { restore(); }
});

test('CORS preflight answers for the site origin only', async () => {
  const res = await worker.fetch(req('', { method: 'OPTIONS' }), env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), SITE);
});
