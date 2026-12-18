import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { handle, CATEGORIES } from './server.js';

let api, fake, base, calls = [];
const listen = (s) => new Promise((r) => s.listen(0, () => r(`http://127.0.0.1:${s.address().port}`)));

before(async () => {
  fake = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    calls.push([req.method, req.url, raw && JSON.parse(raw)]);
    if (req.url.endsWith('/definitions')) return res.end(JSON.stringify({ results: CATEGORIES.map((name, i) => ({ id: String(i + 1), name, isActive: true })) }));
    if (req.url.endsWith('/contacts')) res.statusCode = 409;
    res.end('{}');
  });
  process.env.HUBSPOT_BASE = await listen(fake);
  api = createServer(handle);
  base = await listen(api);
});
after(() => { api.close(); fake.close(); });

let n = 0;
const post = (path, body, origin = 'https://www.constructwise.ai') => {
  calls = [];
  return fetch(base + path, { method: 'POST', headers: { Origin: origin, 'x-forwarded-for': `10.0.0.${n++}` }, body: JSON.stringify(body) });
};
const writes = () => calls.filter(([, u]) => u.includes('/statuses/'));

test('signup subscribes to the newsletter only, even for an existing contact', async () => {
  assert.equal((await post('/subscribe', { email: 'A@Example.com' })).status, 200);
  assert.deepEqual(writes().map(([, , b]) => [b.subscriptionId, b.statusState]), [[3, 'SUBSCRIBED']]);
});

test('preferences never subscribes; unticked types are turned off', async () => {
  assert.equal((await post('/preferences', { email: 'a@example.com', categories: CATEGORIES.slice(0, 3) })).status, 200);
  assert.deepEqual(writes().map(([, , b]) => [b.subscriptionId, b.statusState]), [[4, 'UNSUBSCRIBED'], [5, 'UNSUBSCRIBED'], [6, 'UNSUBSCRIBED']]);
});

test('unsubscribe all', async () => {
  assert.equal((await post('/preferences', { email: 'a@example.com', unsubscribeAll: true })).status, 200);
  assert.match(writes()[0][1], /a%40example\.com\/unsubscribe-all\?channel=EMAIL$/);
});

test('rejects other sites and bad input without calling HubSpot', async () => {
  assert.equal((await post('/subscribe', { email: 'a@example.com' }, 'https://evil.test')).status, 403);
  assert.equal((await post('/subscribe', { email: 'nope' })).status, 400);
  assert.equal((await post('/preferences', { email: 'a@example.com' })).status, 400);
  assert.equal(calls.length, 0);
});
