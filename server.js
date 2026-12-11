// whop-cf-bridge — ClickFunnels 2.0 webhooks -> Whop Ads Events API
//
// Flow:  CF workspace webhook (invoice paid / order completed)
//        -> POST /cf/<licensee-slug>
//        -> map each paid line item to a Whop event (purchase / bump_x / oto_x / downsell)
//        -> POST https://api.whop.com/api/v1/events  (one call per product, deduped)
//
// Config: env LICENSEES = JSON (see licensees.example.json). Keys never live in the repo.

const express = require('express');
const crypto = require('crypto');

const WHOP_EVENTS_URL = process.env.WHOP_EVENTS_URL || 'https://api.whop.com/api/v1/events';
const TIKTOK_EVENTS_URL = process.env.TIKTOK_EVENTS_URL || 'https://business-api.tiktok.com/open_api/v1.3/event/track/';
const TIKTOK_TEST_CODE = process.env.TIKTOK_TEST_CODE || '';
const DRY_RUN = process.env.DRY_RUN === '1';
const PORT = process.env.PORT || 3900;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';

// ---------- licensee config ----------
function loadLicensees() {
  let raw = process.env.LICENSEES;
  if (!raw) {
    try { raw = require('fs').readFileSync(__dirname + '/licensees.local.json', 'utf8'); } catch { raw = '{}'; }
  }
  const cfg = JSON.parse(raw);
  for (const [slug, l] of Object.entries(cfg)) {
    if (!l.account_id || !l.api_key) throw new Error(`licensee ${slug}: account_id + api_key required`);
    l.products = l.products || [];
  }
  return cfg;
}
let LICENSEES = loadLicensees();

// ---------- helpers ----------
const slugify = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

// CF payloads accepted by CF for event type -> we accept any of these
const PAID_EVENTS = new Set([
  'one-time-order.invoice.paid',
  'orders/invoice.paid',
  'one-time-order.completed',
  'order.completed',
]);
// CF contact events -> one Whop `lead` event (opt-in tracking, no value)
const LEAD_EVENTS = new Set(['contact.created', 'contact.identified']);

// Pick the product mapping rule for a line item.
// Rule shape: { match: "22 niches" | ["22 niches","niches"], product_id?: 123, event: "bump_22_niches", value?: 14.95 }
function findRule(licensee, item) {
  const name = (item.name || '').toLowerCase();
  for (const r of licensee.products) {
    if (r.product_id && (r.product_id === item.product_id || r.product_id === item.variant_id)) return r;
    const pats = Array.isArray(r.match) ? r.match : (r.match ? [r.match] : []);
    if (pats.some(p => name.includes(String(p).toLowerCase()))) return r;
  }
  return null;
}

// Normalise a CF line item (order line items and invoice line items differ slightly)
function normaliseItem(li) {
  const qty = num(li.quantity) || 1;
  const unit = num(li.products_price?.amount ?? li.price?.amount ?? li.unit_amount ?? li.amount);
  const total = li.total_amount != null ? num(li.total_amount) : unit * qty;
  return {
    id: li.id,
    name: li.products_variant?.name || li.original_product?.name || li.product?.name || li.name || '',
    product_id: li.original_product?.id || li.product?.id || li.product_id || null,
    variant_id: li.products_variant?.id || li.variant_id || null,
    quantity: qty,
    unit,
    total: total || unit,
    currency: (li.products_price?.currency || li.currency || 'usd').toLowerCase(),
  };
}

function extractContact(data) {
  const c = data.contact || data.order?.contact || {};
  return {
    email: c.email_address || data.email_address || data.email || '',
    first_name: c.first_name || '',
    last_name: c.last_name || '',
    phone: c.phone_number || data.phone_number || '',
    external_id: c.id ? String(c.id) : (data.contact_id ? String(data.contact_id) : ''),
  };
}

// ---------- attribution (Whop needs anonymous_id + landing URL to credit an ad) ----------
// CF contact payloads carry `visits` (first_visit / last_visit / last_visit_with_utm: landing_page, ip,
// user_agent, utm_*) and `custom_attributes` (hidden form field `whop_visitor_id` = Whop _wuid cookie).
// We remember what we saw on contact events so later order events (which may carry less) still get it.
const attrCache = new Map(); // contact_id -> { anonymous_id, url, ip, ua, utm, ts }
const ATTR_TTL_MS = 28 * 24 * 3600 * 1000;
function cacheAttr(id, a) { if (!id || !a) return; attrCache.set(String(id), { ...a, ts: Date.now() }); if (attrCache.size > 50000) attrCache.delete(attrCache.keys().next().value); }
function cachedAttr(id) { const a = attrCache.get(String(id || '')); if (!a) return null; if (Date.now() - a.ts > ATTR_TTL_MS) { attrCache.delete(String(id)); return null; } return a; }
function qs(url, key) { try { return new URL(url).searchParams.get(key) || ''; } catch { return ''; } }
function extractAttribution(data) {
  const c = data.contact || data.order?.contact || data;
  const ca = c.custom_attributes || data.custom_attributes || {};
  const v = c.visits || data.visits || {};
  const visit = v.last_visit_with_utm || v.first_visit || v.last_visit || null;
  const a = {
    anonymous_id: String(ca.whop_visitor_id || ca.whop_wuid || '').trim(),
    url: String(ca.whop_page_url || visit?.landing_page || '').trim(),
    ip: visit?.ip || '',
    ua: visit?.user_agent || '',
    utm: visit ? { utm_source: visit.utm_source, utm_medium: visit.utm_medium, utm_campaign: visit.utm_campaign, utm_term: visit.utm_term, utm_content: visit.utm_content } : {},
  };
  if (a.anonymous_id && !/^wuid_/.test(a.anonymous_id)) a.anonymous_id = '';
  const id = c.id || data.contact_id;
  const prev = cachedAttr(id);
  const merged = prev ? { anonymous_id: a.anonymous_id || prev.anonymous_id, url: a.url || prev.url, ip: a.ip || prev.ip, ua: a.ua || prev.ua, utm: Object.keys(a.utm).some(k => a.utm[k]) ? a.utm : prev.utm } : a;
  if (merged.anonymous_id || merged.url) cacheAttr(id, merged);
  return merged;
}
function applyAttribution(whop, a) {
  if (!a) return whop;
  if (a.anonymous_id) whop.user.anonymous_id = a.anonymous_id;
  if (a.url) whop.url = a.url;
  const ctx = {};
  if (a.ip) ctx.ip_address = a.ip;
  if (a.ua) ctx.user_agent = a.ua;
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) if (a.utm?.[k]) ctx[k] = a.utm[k];
  const fbclid = qs(a.url, 'fbclid'); if (fbclid) ctx.fbclid = fbclid;
  if (Object.keys(ctx).length) whop.context = ctx;
  return whop;
}

// Turn a CF webhook body into a list of Whop event bodies
function buildEvents(licensee, body) {
  const data = body.data || {};
  const orderId = data.order_id || (data.subject_type === 'Order' ? data.id : null) || data.order?.id || data.id;
  const items = (data.line_items || []).map(normaliseItem);
  const contact = extractContact(data);
  const attr = extractAttribution(data);
  const out = [];
  for (const it of items) {
    const rule = findRule(licensee, it);
    const eventName = rule?.event || slugify(it.name) || 'unknown_product';
    const value = rule?.value != null ? num(rule.value) : it.total;
    if (rule?.skip) continue;
    if (!(value > 0)) continue; // Whop rejects purchase events with value <= 0
    const key = `${orderId}-${it.variant_id || it.product_id || slugify(it.name)}`;
    out.push({
      dedupe_key: `${licensee.account_id}:${key}`,
      whop: {
        account_id: licensee.account_id,
        event_name: eventName,
        event_id: `cf-${key}`,
        action_source: 'website',
        value,
        currency: it.currency || 'usd',
        user: {
          email: contact.email,
          first_name: contact.first_name,
          last_name: contact.last_name,
          phone: contact.phone,
          external_id: contact.external_id,
        },
      },
      meta: { order_id: orderId, product: it.name, cf_event: body.event_type, attributed: !!(attr.anonymous_id || attr.url) },
    });
    applyAttribution(out[out.length - 1].whop, attr);
  }
  return out;
}

function buildLeadEvent(licensee, body) {
  const data = body.data || {};
  const contact = extractContact(data);
  if (!contact.email) return null;
  const cid = data.id || body.subject_id || contact.external_id || slugify(contact.email);
  const attr = extractAttribution({ ...data, contact_id: cid });
  const key = `lead-${cid}`;
  const ev = {
    dedupe_key: `${licensee.account_id}:${key}`,
    whop: {
      account_id: licensee.account_id,
      event_name: licensee.lead_event || 'lead',
      event_id: `cf-${key}`,
      action_source: 'website',
      user: { email: contact.email, first_name: contact.first_name, last_name: contact.last_name, phone: contact.phone, external_id: contact.external_id },
    },
    meta: { contact_id: cid, cf_event: body.event_type, attributed: !!(attr.anonymous_id || attr.url) },
  };
  applyAttribution(ev.whop, attr);
  return ev;
}

// ---------- dedupe (in-memory; Whop event_id is the durable guard) ----------
const seen = new Map(); // key -> ts
const SEEN_TTL_MS = 7 * 24 * 3600 * 1000;
function alreadySent(key) {
  const ts = seen.get(key);
  if (ts && Date.now() - ts < SEEN_TTL_MS) return true;
  return false;
}
function markSent(key) { seen.set(key, Date.now()); if (seen.size > 50000) { const k = seen.keys().next().value; seen.delete(k); } }

// ---------- giveaway forwarder (ffc-giveaway) ----------
// Forwards lead + purchase events to the Creator Gear Giveaway app so referrals get credited.
// Payload: {type, email, first_name, last_name, ref (CF custom attribute giveaway_ref), order_id, product, value, event}
const GIVEAWAY_HOOK_URL = process.env.GIVEAWAY_HOOK_URL || '';
const GIVEAWAY_HOOK_SECRET = process.env.GIVEAWAY_HOOK_SECRET || '';
const GIVEAWAY_SLUG = process.env.GIVEAWAY_SLUG || 'michael';
function giveawayRef(data) {
  const c = data.contact || data.order?.contact || data;
  const ca = c.custom_attributes || data.custom_attributes || {};
  let ref = String(ca.giveaway_ref || ca.gw_ref || ca.ref || '').trim();
  if (!ref) {
    // fallback: the share link lands the friend on the case-study page with ?ref=CODE; CF records that landing URL per contact
    const v = c.visits || data.visits || {};
    for (const visit of [v.last_visit_with_utm, v.first_visit, v.last_visit]) {
      const r = visit?.landing_page ? qs(visit.landing_page, 'ref') : '';
      if (r) { ref = r; break; }
    }
  }
  return ref.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}
async function forwardToGiveaway(payload) {
  if (!GIVEAWAY_HOOK_URL) return null;
  try {
    const r = await fetch(GIVEAWAY_HOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hook-secret': GIVEAWAY_HOOK_SECRET }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, ...j };
  } catch (e) { return { error: String(e.message || e) }; }
}

// ---------- recent log for debugging ----------
const recent = [];
function logEvent(entry) { recent.unshift({ ts: new Date().toISOString(), ...entry }); if (recent.length > 200) recent.pop(); console.log(JSON.stringify(entry)); }

async function postToWhop(apiKey, whopBody) {
  if (DRY_RUN) return { status: 200, text: 'DRY_RUN', dry: true };
  const res = await fetch(WHOP_EVENTS_URL, {
    method: 'POST',
    headers: { 'Authorization': apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(whopBody),
  });
  const text = await res.text();
  return { status: res.status, text };
}

// ---------- supabase (our own clean CF sales/lead ledger) ----------
// Fire-and-forget: never blocks the Whop response or CF retry logic. Dedupe_key unique -> CF retries never double-insert.
function saveToSupabase(rows) {
  if (!SUPABASE_URL || !SUPABASE_KEY || !rows.length) return;
  fetch(`${SUPABASE_URL}/rest/v1/cf_events`, {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'resolution=ignore-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
  }).then(async r => { if (!r.ok) console.log(JSON.stringify({ supabase_error: r.status, text: (await r.text()).slice(0, 200) })); })
    .catch(e => console.log(JSON.stringify({ supabase_error: String(e.message || e) })));
}
const sbRow = (slug, kind, ev, eventType) => ({
  funnel: slug, kind, event_type: eventType,
  order_id: ev.meta.order_id || null, contact_id: ev.meta.contact_id || null,
  email: ev.whop?.user?.email || null, product: ev.meta.product || null,
  event_name: ev.whop?.event_name || null,
  value: (ev.whop && ev.whop.value != null) ? ev.whop.value : null,
  currency: ev.whop?.currency || null, attributed: !!ev.meta.attributed,
  dedupe_key: ev.dedupe_key || null,
});

// ---------- TikTok Events API (server-side CompletePayment, like Meta CAPI) ----------
// Enabled per-licensee via config: licensee.tiktok = { pixel_id, access_token, event? }.
// Fires one CompletePayment per paid order with the FULL order value + SHA-256-hashed email/phone.
// Fire-and-forget: never affects the Whop post or CF retry status.
const sha256 = v => { const s = String(v == null ? '' : v).trim().toLowerCase(); return s ? crypto.createHash('sha256').update(s).digest('hex') : undefined; };
const sha256phone = v => { let s = String(v == null ? '' : v).replace(/[^\d+]/g, ''); if (!s) return undefined; if (!s.startsWith('+')) s = '+' + s; return crypto.createHash('sha256').update(s).digest('hex'); };

function buildTikTokEvent(licensee, body, events) {
  const tt = licensee.tiktok; if (!tt || !tt.pixel_id || !tt.access_token) return null;
  const data = body.data || {};
  const orderId = data.order_id || (data.subject_type === 'Order' ? data.id : null) || data.order?.id || data.id;
  const contact = extractContact(data);
  const attr = extractAttribution({ ...data, contact_id: data.id || data.contact_id });
  const value = events.reduce((s, ev) => s + num(ev.whop.value), 0);
  if (!(value > 0)) return null;
  const currency = (events[0]?.whop.currency || 'usd').toUpperCase();
  const contents = events.map(ev => ({ content_id: ev.meta.product ? slugify(ev.meta.product) : (ev.whop.event_name || 'product'), content_type: 'product', content_name: ev.meta.product || ev.whop.event_name }));
  const user = {};
  const em = sha256(contact.email); if (em) user.email = em;
  const ph = sha256phone(contact.phone); if (ph) user.phone = ph;
  const ext = sha256(contact.external_id); if (ext) user.external_id = ext;
  if (attr.ip) user.ip = attr.ip;
  if (attr.ua) user.user_agent = attr.ua;
  const ttclid = qs(attr.url, 'ttclid'); if (ttclid) user.ttclid = ttclid;
  const ca = (data.contact?.custom_attributes || data.custom_attributes || {});
  const ttp = ca.ttp || ca.tiktok_ttp || ca._ttp; if (ttp) user.ttp = String(ttp);
  const ev = {
    event: tt.event || 'CompletePayment',
    event_time: Math.floor(Date.now() / 1000),
    event_id: `cf-tt-${orderId}`,
    user,
    properties: { currency, value: Math.round(value * 100) / 100, contents },
  };
  if (attr.url) ev.page = { url: attr.url };
  return { pixel_id: tt.pixel_id, access_token: tt.access_token, event: ev, dedupe_key: `tt:${tt.pixel_id}:${orderId}`, meta: { order_id: orderId, value, email: contact.email } };
}

async function postToTikTok(pkg) {
  if (DRY_RUN) return { status: 200, text: 'DRY_RUN', dry: true };
  const payload = { event_source: 'web', event_source_id: pkg.pixel_id, data: [pkg.event] };
  if (TIKTOK_TEST_CODE) payload.test_event_code = TIKTOK_TEST_CODE;
  const res = await fetch(TIKTOK_EVENTS_URL, { method: 'POST', headers: { 'Access-Token': pkg.access_token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const text = await res.text();
  return { status: res.status, text };
}

function fireTikTok(slug, licensee, body, events) {
  if (!licensee.tiktok) return;
  const pkg = buildTikTokEvent(licensee, body, events);
  if (!pkg || alreadySent(pkg.dedupe_key)) return;
  postToTikTok(pkg).then(r => {
    // TikTok returns 200 with a JSON body; code:0 = success, code!=0 = rejected
    let code = null; try { code = JSON.parse(r.text).code; } catch {}
    if (r.status >= 200 && r.status < 300 && (code === 0 || code == null)) markSent(pkg.dedupe_key);
    logEvent({ slug, tiktok: { status: r.status, code, resp: String(r.text).slice(0, 300), order_id: pkg.meta.order_id, value: pkg.meta.value, email: pkg.meta.email } });
  }).catch(e => logEvent({ slug, tiktok_error: String(e.message || e) }));
}

// ---------- app ----------
const app = express();
app.use(express.json({ limit: '2mb' }));

app.get('/health', (req, res) => res.json({ ok: true, licensees: Object.keys(LICENSEES).length, dry_run: DRY_RUN }));

// FCC Done-For-You Product Pack (public permalink)
const PACK_PDF = __dirname + '/public/fcc-product-pack.pdf';
function servePack(disposition) {
  return (req, res) => {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="FCC-Product-Pack.pdf"`);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(PACK_PDF, (err) => { if (err) res.status(404).send('pack not found'); });
  };
}
app.get('/pack', servePack('inline'));
app.get('/pack.pdf', servePack('inline'));
app.get('/pack/download', servePack('attachment'));

const rawRecent = [];
app.post('/cf/:slug', async (req, res) => {
  const licensee = LICENSEES[req.params.slug];
  if (!licensee) return res.status(404).json({ error: 'unknown licensee' });
  const body = req.body || {};
  const eventType = body.event_type || '';
  rawRecent.unshift({ ts: new Date().toISOString(), slug: req.params.slug, event_type: eventType, data: body.data }); if (rawRecent.length > 30) rawRecent.pop();

  if (LEAD_EVENTS.has(eventType)) {
    const ev = buildLeadEvent(licensee, body);
    if (!ev) { logEvent({ slug: req.params.slug, cf_event: eventType, action: 'no_email' }); return res.status(200).json({ ok: true, ignored: 'no_email' }); }
    saveToSupabase([sbRow(req.params.slug, 'lead', ev, eventType)]);
    if (alreadySent(ev.dedupe_key)) { logEvent({ slug: req.params.slug, cf_event: eventType, action: 'dedupe_skip', contact_id: ev.meta.contact_id }); return res.status(200).json({ ok: true, events: [{ ...ev.meta, event: ev.whop.event_name, action: 'dedupe_skip' }] }); }
    try {
      const r = await postToWhop(licensee.api_key, ev.whop);
      const ok = r.status >= 200 && r.status < 300;
      if (ok) markSent(ev.dedupe_key);
      const out = { ...ev.meta, event: ev.whop.event_name, email: ev.whop.user.email, whop_status: r.status, whop_resp: r.text.slice(0, 300), body: DRY_RUN ? ev.whop : undefined };
      if (req.params.slug === GIVEAWAY_SLUG) forwardToGiveaway({ type: 'lead', email: ev.whop.user.email, first_name: ev.whop.user.first_name, last_name: ev.whop.user.last_name, ref: giveawayRef(body.data || {}), cf_event: eventType }).then(g => { if (g) logEvent({ slug: req.params.slug, giveaway: g, email: ev.whop.user.email, type: 'lead' }); });
      logEvent({ slug: req.params.slug, cf_event: eventType, contact_id: ev.meta.contact_id, sent: [out] });
      return res.status(r.status >= 500 ? 500 : 200).json({ ok: r.status < 500, events: [out] });
    } catch (e) {
      logEvent({ slug: req.params.slug, cf_event: eventType, error: String(e.message || e) });
      return res.status(500).json({ ok: false, error: String(e.message || e) });
    }
  }

  if (!PAID_EVENTS.has(eventType)) {
    logEvent({ slug: req.params.slug, cf_event: eventType, action: 'ignored' });
    return res.status(200).json({ ok: true, ignored: eventType });
  }
  // invoice events: only act on paid invoices; order events: only completed/paid
  const st = (body.data?.status || body.data?.billing_status || '').toLowerCase();
  if (st && !['paid', 'completed', 'succeeded', 'active'].includes(st)) {
    logEvent({ slug: req.params.slug, cf_event: eventType, action: 'ignored_status', status: st });
    return res.status(200).json({ ok: true, ignored_status: st });
  }

  const events = buildEvents(licensee, body);
  saveToSupabase(events.map(ev => sbRow(req.params.slug, 'purchase', ev, eventType)));
  const results = [];
  let retryable = false;
  for (const ev of events) {
    if (alreadySent(ev.dedupe_key)) { results.push({ ...ev.meta, event: ev.whop.event_name, action: 'dedupe_skip' }); continue; }
    try {
      const r = await postToWhop(licensee.api_key, ev.whop);
      const ok = r.status >= 200 && r.status < 300;
      if (ok) markSent(ev.dedupe_key);
      if (r.status >= 500) retryable = true;
      results.push({ ...ev.meta, event: ev.whop.event_name, value: ev.whop.value, email: ev.whop.user.email, whop_status: r.status, whop_resp: r.text.slice(0, 300), body: DRY_RUN ? ev.whop : undefined });
    } catch (e) {
      retryable = true;
      results.push({ ...ev.meta, event: ev.whop.event_name, error: String(e.message || e) });
    }
  }
  logEvent({ slug: req.params.slug, cf_event: eventType, order_id: events[0]?.meta.order_id, sent: results });
  if (req.params.slug === GIVEAWAY_SLUG) for (const ev of events) forwardToGiveaway({ type: 'purchase', event: ev.whop.event_name, email: ev.whop.user.email, first_name: ev.whop.user.first_name, last_name: ev.whop.user.last_name, ref: giveawayRef(body.data || {}), order_id: ev.meta.order_id, product: ev.meta.product, value: ev.whop.value, cf_event: eventType }).then(g => { if (g) logEvent({ slug: req.params.slug, giveaway: g, email: ev.whop.user.email, type: 'purchase', order_id: ev.meta.order_id }); });
  fireTikTok(req.params.slug, licensee, body, events); // server-side CompletePayment, fire-and-forget
  // 500 makes ClickFunnels retry (1s,15s,1m,5m,15m,1h,12h,24h); 200 = done
  res.status(retryable ? 500 : 200).json({ ok: !retryable, events: results });
});

app.get('/admin/recent', (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(403).end();
  res.json(recent);
});
// ---------- unsubscribe (nurture emails) ----------
// GET /unsub?e=<email> -> forwards to a Zapier catch hook (env UNSUB_HOOK_URL) which adds the email to the
// "FFC Buyer Log Table"; the nurture zap's existing Find+Filter then stops every further email. Shows a plain page.
const UNSUB_HOOK_URL = process.env.UNSUB_HOOK_URL || '';
const unsubRecent = [];
app.get('/unsub', async (req, res) => {
  const email = String(req.query.e || req.query.email || '').trim().toLowerCase();
  const ok = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
  let forwarded = false;
  if (ok && UNSUB_HOOK_URL) {
    try { const r = await fetch(UNSUB_HOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, source: 'nurture-unsub', ts: new Date().toISOString() }) }); forwarded = r.ok; } catch {}
  }
  unsubRecent.unshift({ ts: new Date().toISOString(), email: ok ? email : null, forwarded }); if (unsubRecent.length > 200) unsubRecent.pop();
  console.log(JSON.stringify({ unsub: email, forwarded }));
  res.set('Content-Type', 'text/html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title></head>
<body style="margin:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;"><div style="max-width:520px;margin:60px auto;background:#fff;border-radius:10px;padding:36px 32px;color:#1f2937;">
<h2 style="margin:0 0 12px;">${ok ? "You're unsubscribed" : 'Something went wrong'}</h2>
<p style="line-height:1.6;margin:0;">${ok ? `<strong>${email.replace(/[<>&]/g,'')}</strong> won't get any more emails from this sequence.` : 'That unsubscribe link is missing an email address. Reply to the email with STOP and we will remove you.'}</p>
</div></body></html>`);
});
app.get('/admin/unsubs', (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(403).end();
  res.json(unsubRecent);
});

// ---------- email click tracker (nurture emails) ----------
// GET /c?e=<email>&n=<emailNumber> -> logs the click to Supabase (cf_events, kind=email_click) then 302s to
// the PLAIN landing page. Deliberately redirects to a param-free /join4 so Hyros' last-click attribution
// stays on the AD, never the email. This is our OWN insight layer (which emails drive sales), separate from Hyros.
const clickRecent = [];
app.get('/c', (req, res) => {
  const email = String(req.query.e || '').trim().toLowerCase();
  const n = String(req.query.n || '').replace(/[^0-9]/g, '') || '0';
  const ok = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
  if (ok) {
    saveToSupabase([{
      funnel: 'ffc-optin', kind: 'email_click', event_type: 'click',
      email, event_name: 'email_' + n, order_id: null, contact_id: null,
      product: null, value: null, currency: null, attributed: false,
      dedupe_key: `click:${n}:${email}`,
    }]);
  }
  clickRecent.unshift({ ts: new Date().toISOString(), email: ok ? email : null, n }); if (clickRecent.length > 300) clickRecent.pop();
  console.log(JSON.stringify({ email_click: email, n }));
  res.redirect(302, 'https://go.facelessreelslab.com/join4');
});
app.get('/admin/clicks', (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(403).end();
  res.json(clickRecent);
});

// ---------- send + open tracking (nurture emails) ----------
// /sent?e=&n= : server-to-server ping fired by the workflow after each Gmail send (logs a send).
// /o?e=&n=    : 1x1 tracking pixel embedded in each email body (logs an open). Open rate is rough
//              (Apple Mail Privacy + Gmail image proxy pre-fetch the pixel) — treat as directional.
const _evRow = (kind, et, email, n) => ({ funnel: 'ffc-optin', kind, event_type: et, email, event_name: 'email_' + n, order_id: null, contact_id: null, product: null, value: null, currency: null, attributed: false, dedupe_key: `${et}:${n}:${email}` });
app.get('/sent', (req, res) => {
  const email = String(req.query.e || '').trim().toLowerCase();
  const n = String(req.query.n || '').replace(/[^0-9]/g, '') || '0';
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) saveToSupabase([_evRow('email_sent', 'sent', email, n)]);
  res.json({ ok: true });
});
const TRACK_PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
app.get('/o', (req, res) => {
  const email = String(req.query.e || '').trim().toLowerCase();
  const n = String(req.query.n || '').replace(/[^0-9]/g, '') || '0';
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) saveToSupabase([_evRow('email_open', 'open', email, n)]);
  res.set('Content-Type', 'image/gif').set('Cache-Control', 'no-store, no-cache, must-revalidate, private').send(TRACK_PIXEL);
});

// ---------- HUB: one board linking every tool/dashboard we build (Michael's "spaces") ----------
const HUB = [
  { group: '📊 Dashboards & Stats', tiles: [
    { name: 'Billy · FFC Sales Funnel', desc: 'Sales funnel overview (public, works anywhere)', url: 'https://facelessreelslab-assets.onrender.com/ffc-sales-funnel.html', tag: 'live' },
    { name: 'Nurture Email Stats', desc: 'Opt-in emails: clicks → purchases, tap for who', url: '/email-stats?token=__TOK__', tag: 'live' },
    { name: "Billy · FFC Data Dashboard", desc: 'Command Center: closer tracking, pipelines, cohorts', url: 'http://localhost:3458', tag: 'mini' },
    { name: "Billy · Dashboard 3.0", desc: 'Latest data view', url: 'http://localhost:3458/d3', tag: 'mini' },
    { name: "FFC Command Center · Leads", desc: 'All GHL contacts/leads, live (search + filter)', url: 'http://localhost:3458/contacts.html', tag: 'mini' },
    { name: 'Main Dashboard', desc: 'Work tracker, board, activity', url: 'http://localhost:8765', tag: 'mini' },
  ]},
  { group: '🤖 AI Setter', tiles: [
    { name: 'Setter Dashboard', desc: 'Live lead conversations + suggestions', url: 'https://ffc-setter-dashboard.onrender.com', tag: 'pw 353535' },
    { name: 'Main Script (whiteboard)', desc: 'The setter AI brain / flow tree', url: 'https://ffc-setter-dashboard.onrender.com/flow.html', tag: 'pw 353535' },
    { name: 'Sim Review', desc: 'Simulated convos + review comments', url: 'https://ffc-setter-dashboard.onrender.com/sim-review.html', tag: 'pw 353535' },
    { name: 'Calendly Bookings', desc: 'Upcoming booked calls — view & confirm', url: 'https://calendly.com/app/calendar/user_group/372008?period=upcoming&upcoming_preset=0', tag: 'live' },
  ]},
  { group: '🚀 Funnels & Products', tiles: [
    { name: 'Jimmy Labs', desc: 'AI copywriter SaaS', url: 'https://copywriter-saas.onrender.com', tag: 'live' },
    { name: 'FFC Giveaway', desc: 'MacBook giveaway funnel', url: 'https://ffc-giveaway.onrender.com', tag: 'live' },
  ]},
  { group: '🔧 Admin / logs', tiles: [
    { name: 'Unsub log', desc: 'Recent unsubscribes', url: '/admin/unsubs?token=__TOK__', tag: 'live' },
    { name: 'Click log', desc: 'Recent email clicks', url: '/admin/clicks?token=__TOK__', tag: 'live' },
  ]},
];
app.get('/hub', (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(403).send('403');
  const esc = s => String(s).replace(/[<>&]/g, '');
  const tile = t => `<a class="tile" href="${t.url.replace('__TOK__', ADMIN_TOKEN)}" target="_blank" rel="noopener">
    <div class="tn">${esc(t.name)} <span class="tg ${t.tag === 'mini' ? 'mini' : ''}">${esc(t.tag)}</span></div>
    <div class="td">${esc(t.desc)}</div></a>`;
  const section = g => `<div class="grp"><h2>${g.group}</h2><div class="grid">${g.tiles.map(tile).join('')}</div></div>`;
  res.set('Content-Type', 'text/html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Clawd · Spaces</title>
<style>body{margin:0;background:#0f1115;color:#e6e8eb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;}
.wrap{max-width:760px;margin:30px auto;padding:0 16px;}h1{font-size:22px;margin:0 0 2px;}.sub{color:#8a8f98;font-size:13px;margin:0 0 24px;}
.grp{margin:0 0 26px;}h2{font-size:14px;color:#aab0b8;margin:0 0 10px;font-weight:600;}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;}
@media(max-width:560px){.grid{grid-template-columns:1fr;}}
.tile{display:block;background:#171a21;border:1px solid #242933;border-radius:12px;padding:14px 16px;text-decoration:none;color:inherit;transition:border-color .15s,transform .05s;}
.tile:hover{border-color:#3a4150;transform:translateY(-1px);}
.tn{font-size:14px;font-weight:600;color:#fff;display:flex;justify-content:space-between;align-items:center;gap:8px;}
.tg{font-size:10px;font-weight:500;color:#7aa2ff;background:#0f1115;border:1px solid #242933;padding:2px 7px;border-radius:9px;white-space:nowrap;}
.tg.mini{color:#e0a458;}
.td{font-size:12px;color:#8a8f98;margin-top:5px;}
.foot{color:#5a616b;font-size:11px;margin-top:10px;}</style></head>
<body><div class="wrap">
<h1>🗂️ Clawd · Spaces</h1>
<p class="sub">Every tool & dashboard, one place. I add a tile each time we build something.</p>
${HUB.map(section).join('')}
<p class="foot">🟦 live = works anywhere · 🟧 mini = open on the Mac mini (or Tailscale). Tell Clawd to add/fix a tile anytime.</p>
</div></body></html>`);
});

// ---------- email nurture stats page (clicks -> purchases, from our own cf_events) ----------
// Reads cf_events live: email_click rows (from /c) joined to purchase rows by email. No Hyros needed.
async function sbSelect(qs) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return [];
  const r = await fetch(`${SUPABASE_URL}/rest/v1/cf_events?${qs}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
  });
  if (!r.ok) return [];
  return r.json();
}
const NURTURE_EMAILS = [
  { n: 1, subject: 'Here’s your Faceless IG case study', wait: 'on opt-in' },
  { n: 2, subject: 'Founders Access Closes Soon (72h)', wait: '+30 min' },
  { n: 3, subject: '3 mistakes that keep beginners at $0', wait: '+24h' },
  { n: 4, subject: 'Last chance for 1:1 help', wait: '+24h' },
];
app.get('/email-stats', async (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(403).send('403');
  let clicks = [], purchases = [], sends = [], opens = [];
  try {
    sends = await sbSelect('kind=eq.email_sent&select=email,event_name&limit=50000');
    opens = await sbSelect('kind=eq.email_open&select=email,event_name&limit=50000');
    clicks = await sbSelect('kind=eq.email_click&select=email,event_name&limit=50000');
    purchases = await sbSelect('kind=eq.purchase&select=email&limit=50000');
  } catch (e) {}
  const buyers = new Set(purchases.map(p => (p.email || '').toLowerCase()).filter(Boolean));
  const setFor = (rows, n) => [...new Set(rows.filter(r => r.event_name === 'email_' + n).map(r => (r.email || '').toLowerCase()).filter(Boolean))];
  const pct = (a, b) => b ? Math.round((a / b) * 100) : 0;
  const perEmail = NURTURE_EMAILS.map(e => {
    const sentList = setFor(sends, e.n), openList = setFor(opens, e.n), clickers = setFor(clicks, e.n);
    const boughtList = clickers.filter(em => buyers.has(em));
    return { ...e, sentList, openList, clickers, boughtList,
      sent: sentList.length, opened: openList.length, clicks: clickers.length, bought: boughtList.length,
      openRate: pct(openList.length, sentList.length), ctr: pct(clickers.length, sentList.length) };
  });
  const totalSent = new Set(sends.map(s => (s.email || '').toLowerCase()).filter(Boolean)).size;
  const DATA = {};
  perEmail.forEach(e => { DATA[e.n] = { sent: e.sentList, opened: e.openList, clicked: e.clickers, bought: e.boughtList }; });
  const row = e => `<div class="em">
    <div class="emh"><span class="num">Email ${e.n}</span><span class="wait">${e.wait}</span></div>
    <div class="subj">${e.subject.replace(/[<>&]/g, '')}</div>
    <div class="stats">
      <span class="clk" onclick="show(${e.n},'sent')">📤 <b>${e.sent}</b> sent</span>
      <span class="clk" onclick="show(${e.n},'opened')">👁️ <b>${e.opened}</b> · ${e.openRate}%</span>
      <span class="clk" onclick="show(${e.n},'clicked')">👆 <b>${e.clicks}</b> · ${e.ctr}%</span>
      <span class="clk" onclick="show(${e.n},'bought')">💰 <b>${e.bought}</b></span>
    </div>
  </div>`;
  res.set('Content-Type', 'text/html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FFC Nurture Stats</title>
<style>body{margin:0;background:#0f1115;color:#e6e8eb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;}
.wrap{max-width:560px;margin:28px auto;padding:0 16px;}h1{font-size:19px;margin:0 0 4px;}.sub{color:#8a8f98;font-size:13px;margin:0 0 20px;}
.em{background:#171a21;border:1px solid #242933;border-radius:12px;padding:14px 16px;margin:0 0 12px;position:relative;}
.arrow{text-align:center;color:#3a4150;margin:-6px 0 6px;font-size:14px;}
.emh{display:flex;justify-content:space-between;align-items:center;}.num{font-weight:700;font-size:13px;color:#7aa2ff;letter-spacing:.3px;}
.wait{font-size:11px;color:#6a7079;background:#0f1115;border:1px solid #242933;padding:2px 8px;border-radius:10px;}
.subj{font-size:14px;margin:6px 0 10px;color:#cdd2d8;}
.stats{display:flex;flex-wrap:wrap;gap:8px 14px;font-size:13px;color:#aab0b8;}.stats b{color:#fff;}
.clk{cursor:pointer;border-bottom:1px dotted #3a4150;}.clk:hover{color:#fff;}
.modal{display:none;position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9;}
.sheet{max-width:440px;margin:14vh auto;background:#171a21;border:1px solid #2a303c;border-radius:14px;padding:18px 20px;max-height:62vh;overflow:auto;}
.sheet h3{margin:0 0 12px;font-size:15px;}.sheet .x{float:right;cursor:pointer;color:#8a8f98;}
.sheet ul{margin:0;padding:0;list-style:none;}.sheet li{padding:7px 0;border-bottom:1px solid #222832;font-size:13px;color:#cdd2d8;word-break:break-all;}
.sheet .empty{color:#6a7079;font-size:13px;}
.tot{background:#10141b;border:1px dashed #2a303c;border-radius:12px;padding:12px 16px;margin:0 0 18px;font-size:13px;color:#aab0b8;}.tot b{color:#fff;font-size:16px;}
.foot{color:#5a616b;font-size:11px;margin-top:18px;text-align:center;}</style></head>
<body><div class="wrap">
<h1>📧 FFC Opt-in Nurture</h1>
<p class="sub">Live · sent → open% → click% → bought · updates on every send/open/click/sale</p>
<div class="tot"><b>${totalSent}</b> total emails sent across the sequence</div>
${perEmail.map((e, i) => (i ? '<div class="arrow">↓ wait</div>' : '') + row(e)).join('')}
<p class="foot">Tap a number to see who · Click = bridge /c · Purchase = CF/Whop webhook → cf_events · Hyros ad attribution untouched. Refresh to update.</p>
</div>
<div class="modal" id="modal" onclick="if(event.target.id==='modal')close_()"><div class="sheet"><span class="x" onclick="close_()">✕ close</span><h3 id="mtitle"></h3><ul id="mlist"></ul></div></div>
<script>
const DATA = ${JSON.stringify(DATA)};
function show(n,kind){
  const list = (DATA[n]&&DATA[n][kind])||[];
  const L={sent:'sent to',opened:'opened',clicked:'clicked',bought:'bought after clicking'};document.getElementById('mtitle').textContent='Email '+n+' · '+(L[kind]||kind)+' ('+list.length+')';
  document.getElementById('mlist').innerHTML = list.length ? list.map(e=>'<li>'+e.replace(/[<>&]/g,'')+'</li>').join('') : '<li class="empty">nobody yet</li>';
  document.getElementById('modal').style.display='block';
}
function close_(){document.getElementById('modal').style.display='none';}
</script>
</body></html>`);
});

app.get('/admin/raw', (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(403).end();
  res.json(rawRecent);
});
app.post('/admin/reload', (req, res) => {
  if (!ADMIN_TOKEN || req.query.token !== ADMIN_TOKEN) return res.status(403).end();
  LICENSEES = loadLicensees();
  res.json({ ok: true, licensees: Object.keys(LICENSEES) });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`whop-cf-bridge listening on :${PORT} dry_run=${DRY_RUN} licensees=${Object.keys(LICENSEES).join(',')}`));
}
module.exports = { app, buildEvents, normaliseItem, loadLicensees };
