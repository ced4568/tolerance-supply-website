// tolerancesupply.com quote request form (Shopify theme): forwards to the CDAA lead intake (tolerance slot, BU Tolerance Supply).
// service (core-01) through Cloudflare Access with a service token. The intake service creates the ERPNext CRM Lead
// and sets the Business Unit and lead source itself; nothing the visitor sends can change them.
// Secrets (wrangler secret put, never vars): CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET.
// Var INTAKE_URL: the intake hostname for this environment (see wrangler.jsonc).

const MAX_BODY_BYTES = 16 * 1024;
const INTAKE_TIMEOUT_MS = 10000;
const MIN_FILL_SECONDS = 3;
const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]+\.[^\s@<>]{2,}$/;
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
const GENERIC_ERROR = 'Could not submit request';

// Per-origin form mapping. The site is decided by the Origin header, never by the form body.
export const SITES = {
  'https://tolerancesupply.com': {
    site: 'tolerancesupply.com',
    honeypot: 'website',
    company: 'company',
    interest: ['interest'],
    extra: ['quantity'],
    startedAt: 'started_at',
  },
};
SITES['https://www.tolerancesupply.com'] = SITES['https://tolerancesupply.com'];

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function clean(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_RE, '').trim().slice(0, maxLen);
}

function pick(body, keys, maxLen) {
  for (const k of keys) {
    const v = clean(body[k], maxLen);
    if (v) return v;
  }
  return '';
}

// Returns { lead } (payload for the intake service), { spam: true } or { error }.
export function normalize(body, cfg, nowSeconds = Date.now() / 1000) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid request' };
  if (clean(body[cfg.honeypot], 500)) return { spam: true };
  if (cfg.startedAt) {
    const started = Number(body[cfg.startedAt]);
    if (Number.isFinite(started) && nowSeconds - started < MIN_FILL_SECONDS) return { spam: true };
  }
  const lead = {
    name: clean(body.name, 200),
    email: clean(body.email, 254).toLowerCase(),
    phone: clean(body.phone, 40),
    company: clean(body[cfg.company], 200),
    interest: pick(body, cfg.interest, 200),
    message: clean(body.message, 4000),
    page: clean(body.page, 200),
    site: cfg.site,
    consent: body.consent === true || ['on', 'yes', 'true'].includes(body.consent),
    extra: {},
  };
  for (const k of cfg.extra) {
    const v = clean(body[k], 500);
    if (v) lead.extra[k] = v;
  }
  if (!lead.name || !lead.email || !lead.message) return { error: 'Missing required fields' };
  if (!EMAIL_RE.test(lead.email)) return { error: 'Invalid email address' };
  if (!lead.consent) return { error: 'Consent is required' };
  return { lead };
}

async function readBody(request) {
  const type = request.headers.get('Content-Type') || '';
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { tooLarge: true };
  if (type.includes('application/json')) return { body: JSON.parse(raw) };
  if (type.includes('application/x-www-form-urlencoded')) return { body: Object.fromEntries(new URLSearchParams(raw)) };
  return { unsupported: true };
}

async function isRateLimited(request, env) {
  if (!env.CONTACT_LIMITER) return false;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { success } = await env.CONTACT_LIMITER.limit({ key: ip });
  return !success;
}

// Forwards to the intake service. Returns the HTTP status the visitor should get.
async function forward(lead, request, env) {
  if (!(env.INTAKE_URL || '').startsWith('https://') || !env.CF_ACCESS_CLIENT_ID || !env.CF_ACCESS_CLIENT_SECRET) {
    console.error('Contact form misconfigured: INTAKE_URL or the Access service token is missing');
    return 503;
  }
  const payload = { ...lead, visitor_ip: request.headers.get('CF-Connecting-IP') || '' };
  try {
    const res = await fetch(env.INTAKE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID,
        'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET,
      },
      body: JSON.stringify(payload),
      redirect: 'manual', // Access answers a login redirect if the token is wrong; never follow it
      signal: AbortSignal.timeout(INTAKE_TIMEOUT_MS),
    });
    if (res.status === 202 || res.status === 200) return 200;
    if (res.status === 400 || res.status === 429) return res.status;
    console.error('Intake refused or failed', res.status);
    return 503;
  } catch (err) {
    console.error('Intake unreachable', err && err.name);
    return 503;
  }
}

const MESSAGES = { 400: 'Please check the form and try again.', 429: 'Too many requests', 503: GENERIC_ERROR };

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cfg = SITES[origin];
    if (!cfg) return json({ ok: false, error: 'Forbidden' }, 403, {});
    const headers = corsHeaders(origin);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405, headers);
    if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) {
      return json({ ok: false, error: 'Request too large' }, 413, headers);
    }
    if (await isRateLimited(request, env)) return json({ ok: false, error: 'Too many requests' }, 429, headers);

    let parsed;
    try {
      parsed = await readBody(request);
    } catch {
      return json({ ok: false, error: 'Invalid request' }, 400, headers);
    }
    if (parsed.tooLarge) return json({ ok: false, error: 'Request too large' }, 413, headers);
    if (parsed.unsupported) return json({ ok: false, error: 'Unsupported content type' }, 415, headers);

    const { lead, spam, error } = normalize(parsed.body, cfg);
    if (spam) return json({ ok: true }, 200, headers); // bots see success and learn nothing
    if (error) return json({ ok: false, error }, 400, headers);

    const status = await forward(lead, request, env);
    if (status === 200) return json({ ok: true }, 200, headers);
    return json({ ok: false, error: MESSAGES[status] || GENERIC_ERROR }, status, headers);
  },
};
