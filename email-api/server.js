// Connects the website's signup box and /email-preferences page to HubSpot subscription types.
// Runs as its own Render web service so the HubSpot token never reaches the browser.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const NEWSLETTER = 'Monthly newsletter';
// Names must match the subscription types in HubSpot and the checkboxes on /email-preferences.
export const CATEGORIES = ['Product announcements', 'Blog and insights', NEWSLETTER, 'Promotions', 'Working session follow-ups', 'Events and webinars'];
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://www.constructwise.ai,https://constructwise.ai').split(',');

async function hubspot(path, { method = 'GET', body, ok = [] } = {}) {
  const res = await fetch((process.env.HUBSPOT_BASE || 'https://api.hubapi.com') + path, {
    method,
    headers: { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok && !ok.includes(res.status)) throw new Error(`HubSpot ${method} ${path.split('/statuses/')[0]} -> ${res.status}`);
  return res.ok ? res.json().catch(() => ({})) : {};
}

async function subscriptionIds() {
  const { results = [] } = await hubspot('/communication-preferences/v4/definitions');
  return new Map(results.filter((d) => d.isActive !== false).map((d) => [d.name, Number(d.id)]));
}

function setStatus(email, subscriptionId, statusState) {
  return hubspot(`/communication-preferences/v4/statuses/${encodeURIComponent(email)}`, {
    method: 'POST',
    body: {
      subscriptionId,
      statusState,
      channel: 'EMAIL',
      legalBasis: 'CONSENT_WITH_NOTICE',
      legalBasisExplanation: statusState === 'SUBSCRIBED' ? 'Signed up on constructwise.ai' : 'Opted out on constructwise.ai',
    },
  });
}

// The only route that turns email ON: someone typed their address into the signup box.
export async function subscribe(email) {
  const id = (await subscriptionIds()).get(NEWSLETTER);
  if (!id) throw new Error(`No subscription type named ${NEWSLETTER}`);
  // 409 means the contact already exists, which is fine.
  await hubspot('/crm/v3/objects/contacts', { method: 'POST', body: { properties: { email } }, ok: [409] });
  await setStatus(email, id, 'SUBSCRIBED');
}

// Preferences only ever turns email OFF. Anyone can type any address here, and the boxes start ticked,
// so a ticked box must never re-subscribe someone who opted out.
export async function preferences(email, keep, unsubscribeAll) {
  if (unsubscribeAll || keep.length === 0) {
    await hubspot(`/communication-preferences/v4/statuses/${encodeURIComponent(email)}/unsubscribe-all?channel=EMAIL`, { method: 'POST' });
    return;
  }
  const ids = await subscriptionIds();
  for (const name of CATEGORIES) {
    if (keep.includes(name)) continue;
    if (!ids.has(name)) throw new Error(`No subscription type named ${name}`);
    await setStatus(email, ids.get(name), 'UNSUBSCRIBED');
  }
}

const hits = new Map();
function limited(ip, now = Date.now()) {
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 10;
}

export async function handle(req, res) {
  const origin = req.headers.origin;
  const headers = { 'Content-Type': 'application/json', Vary: 'Origin' };
  if (ORIGINS.includes(origin)) Object.assign(headers, { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
  const send = (status, data) => { res.writeHead(status, headers); res.end(JSON.stringify(data)); };

  if (req.url === '/health') return send(200, { ok: true });
  if (req.method === 'OPTIONS') return send(204, {});
  if (req.method !== 'POST' || !['/subscribe', '/preferences'].includes(req.url)) return send(404, { error: 'Not found' });
  if (!ORIGINS.includes(origin)) return send(403, { error: 'Forbidden' });
  if (limited(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0])) return send(429, { error: 'Too many requests' });

  let body;
  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 4000) return send(413, { error: 'Too large' });
    }
    body = JSON.parse(raw);
  } catch { return send(400, { error: 'Bad request' }); }

  const email = String(body?.email || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email)) return send(400, { error: 'Enter a complete email address' });

  try {
    if (req.url === '/subscribe') await subscribe(email);
    else {
      if (!body.unsubscribeAll && !Array.isArray(body.categories)) return send(400, { error: 'Bad request' });
      await preferences(email, body.categories || [], body.unsubscribeAll === true);
    }
    send(200, { ok: true });
  } catch (err) {
    console.error(err.message);
    send(502, { error: 'Could not save' });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (!process.env.HUBSPOT_TOKEN) console.warn('HUBSPOT_TOKEN is not set; requests will fail.');
  createServer(handle).listen(process.env.PORT || 10000, () => console.log('email api listening'));
}
