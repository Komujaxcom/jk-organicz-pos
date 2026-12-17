const crypto = require('crypto');
const SB = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SK = process.env.SUPABASE_SERVICE_KEY || '';
const PK = process.env.SUPABASE_ANON_KEY || '';
const K2 = (process.env.K2_BASE_URL || 'https://sandbox.kopokopo.com').replace(/\/$/, '');
const TILL = process.env.K2_TILL || '';

function need(names) {
  const miss = names.filter(n => !process.env[n]);
  if (miss.length) { const e = new Error('Missing settings: ' + miss.join(', ')); e.code = 'CONFIG'; throw e; }
}
const body = req => (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}));
const rid = () => crypto.randomBytes(12).toString('hex');

const serviceHeaders = () => ({ apikey: SK, 'Content-Type': 'application/json', ...(SK.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + SK }) });
const db = (path, opt = {}) => fetch(SB + '/rest/v1/' + path, { ...opt, headers: { ...serviceHeaders(), ...(opt.headers || {}) } });
async function dbJson(path, opt) {
  const r = await db(path, opt);
  if (!r.ok) throw new Error('db ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.status === 204 ? null : r.json();
}

// Only a logged-in staff member may ask for a payment from the POS.
async function staffRole(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const r = await fetch(SB + '/rest/v1/staff?select=role', { headers: { apikey: PK, Authorization: auth } });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0].role : null;
}

function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 10 && d[0] === '0') d = '254' + d.slice(1);
  else if (d.length === 9) d = '254' + d;
  return /^254[17]\d{8}$/.test(d) ? '+' + d : null;
}
function splitName(n) {
  const parts = String(n || '').trim().split(/\s+/).filter(Boolean);
  return [parts[0] || 'Customer', parts.slice(1).join(' ') || 'Customer'];
}
const products = () => dbJson('products?select=id,data');
async function getOrder(id) {
  const rows = await dbJson('orders?id=eq.' + encodeURIComponent(id) + '&limit=1');
  return rows && rows[0];
}
// Price always comes from OUR price list, never from the customer's phone.
function computeTotal(items, prods) {
  if (!Array.isArray(items) || !items.length) throw new Error('Order has no items');
  let t = 0;
  for (const i of items) {
    const p = prods.find(x => x.id === String(i.pid));
    const size = +i.size, qty = Math.round(+i.qty);
    if (!p || !p.data || !p.data.pr || !(qty > 0 && qty <= 999)) throw new Error('Unknown product in order');
    const sizes = p.data.type === 'oil' ? [50, 100, 250, 500, 1000] : [50, 100, 150];
    if (!sizes.includes(size)) throw new Error('Bad size');
    const price = +p.data.pr[size] || Math.round(+p.data.pr[100] * size / 100);
    if (!(price > 0)) throw new Error('Bad price');
    t += price * qty;
  }
  return t;
}

let tok = null, tokExp = 0;
async function k2Token() {
  if (tok && Date.now() < tokExp - 60000) return tok;
  const r = await fetch(K2 + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'JK-ORGANICZ-POS/1.0' },
    body: new URLSearchParams({ client_id: process.env.K2_CLIENT_ID, client_secret: process.env.K2_CLIENT_SECRET, grant_type: 'client_credentials' }),
  });
  if (!r.ok) throw new Error('Kopo Kopo token ' + r.status);
  const j = await r.json();
  tok = j.access_token; tokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return tok;
}
async function k2Status(k2id) {
  const r = await fetch(K2 + '/api/v2/incoming_payments/' + encodeURIComponent(k2id), {
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + await k2Token() },
  });
  if (!r.ok) throw new Error('Kopo Kopo status ' + r.status);
  return r.json();
}

// Turn Kopo Kopo's answer into one of: pending, success, failed, review
function judge(k, pay) {
  const a = k && k.data && k.data.attributes;
  if (!a) return { status: 'pending' };
  if (a.status === 'Success') {
    const r = a.event && a.event.resource;
    const got = r ? Math.round(+r.amount) : 0;
    if (r && got >= Math.round(+pay.amount)) return { status: 'success', ref: r.reference };
    return { status: 'review', ref: r && r.reference, error: 'Amount received does not match' };
  }
  if (a.status === 'Failed') {
    const e = a.event && a.event.errors;
    return { status: 'failed', error: Array.isArray(e) ? e.join('; ') : String(e || 'Not completed') };
  }
  return { status: 'pending' };
}
const needsCheck = p => p.status === 'pending' || (p.status === 'failed' && p.error === 'Timed out');

async function finalize(pay, j) {
  if (j.status === 'pending') return pay;
  const filter = j.status === 'success' ? 'status=neq.success' : 'status=eq.pending';
  const rows = await dbJson('payments?id=eq.' + pay.id + '&' + filter, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ status: j.status, mpesa_ref: j.ref || null, error: j.error || null }),
  });
  if (rows && rows.length && j.status === 'success' && pay.order_id) {
    await db('orders?id=eq.' + encodeURIComponent(pay.order_id), { method: 'PATCH', body: JSON.stringify({ pay_status: 'paid', pay_ref: j.ref || null }) });
  }
  return { ...pay, ...((rows && rows[0]) || {}) };
}
async function refresh(pay) {
  if (!needsCheck(pay) || !pay.k2_id) return pay;
  return finalize(pay, judge(await k2Status(pay.k2_id), pay));
}

module.exports = { K2, TILL, need, body, rid, db, dbJson, staffRole, normPhone, splitName, products, getOrder, computeTotal, k2Token, k2Status, judge, needsCheck, finalize, refresh };
