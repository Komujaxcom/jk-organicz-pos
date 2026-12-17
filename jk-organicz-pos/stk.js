const L = require('./_lib');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    L.need(['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'SUPABASE_ANON_KEY', 'K2_CLIENT_ID', 'K2_CLIENT_SECRET', 'K2_TILL']);
    const b = L.body(req);
    const phone = L.normPhone(b.phone);
    if (!phone) return res.status(400).json({ error: 'Please enter a valid Safaricom number, like 0712345678.' });

    let amount, orderId = null, source, first = 'Customer', last = 'Customer';
    if (b.source === 'pos') {
      if (!(await L.staffRole(req))) return res.status(401).json({ error: 'Please log in again.' });
      source = 'pos';
      amount = Math.round(+b.amount);
      if (b.orderId) {
        orderId = String(b.orderId);
        const o = await L.getOrder(orderId);
        if (!o) return res.status(404).json({ error: 'Order not found.' });
        amount = L.computeTotal(o.items, await L.products());
      }
    } else {
      source = 'shop';
      orderId = String(b.orderId || '');
      const o = await L.getOrder(orderId);
      if (!o || o.pay_method !== 'mpesa' || o.pay_status === 'paid' || Date.now() - new Date(o.t) > 2 * 3600e3)
        return res.status(400).json({ error: 'This order cannot be paid online. Please contact us.' });
      amount = L.computeTotal(o.items, await L.products());
      [first, last] = L.splitName(o.name);
    }
    if (!(amount >= 1 && amount <= 150000)) return res.status(400).json({ error: 'Invalid amount.' });

    // One request per phone number every 5 minutes (also stops people spamming others)
    const since = new Date(Date.now() - 300000).toISOString();
    const recent = await L.dbJson('payments?phone=eq.' + encodeURIComponent(phone) + '&created_at=gte.' + since + '&status=in.(pending,failed)&order=created_at.desc&limit=1');
    if (recent && recent.length) {
      if (recent[0].status === 'pending') return res.status(200).json({ id: recent[0].id, existing: true });
      const wait = Math.max(1, 300 - Math.floor((Date.now() - new Date(recent[0].created_at)) / 1000));
      return res.status(429).json({ error: 'The last payment request to this number was not completed. Please try again in 5 minutes.', retryAfter: wait });
    }
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
    if (source === 'shop' && ip) {
      const hourAgo = new Date(Date.now() - 3600e3).toISOString();
      const c = await L.dbJson('payments?ip=eq.' + encodeURIComponent(ip) + '&created_at=gte.' + hourAgo + '&select=id');
      if (c && c.length >= 10) return res.status(429).json({ error: 'Too many requests. Please try again later.', retryAfter: 600 });
    }

    const id = L.rid();
    await L.dbJson('payments', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ id, source, phone, amount, order_id: orderId, ip }) });
    const app = (process.env.APP_URL || ('https://' + req.headers.host)).replace(/\/$/, '');
    const r = await fetch(L.K2 + '/api/v2/incoming_payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + await L.k2Token() },
      body: JSON.stringify({
        payment_channel: 'M-PESA STK Push', till_number: L.TILL,
        subscriber: { first_name: first, last_name: last, phone_number: phone },
        amount: { currency: 'KES', value: amount },
        metadata: { reference: id, source },
        _links: { callback_url: app + '/api/pay-callback' },
      }),
    });
    if (r.status !== 201) {
      const t = (await r.text()).slice(0, 300);
      await L.dbJson('payments?id=eq.' + id, { method: 'PATCH', body: JSON.stringify({ status: 'failed', error: 'Kopo Kopo ' + r.status + ' ' + t }) });
      return res.status(502).json({ error: 'We could not send the M-Pesa request. Please try again in 5 minutes.', retryAfter: 300 });
    }
    const k2id = (r.headers.get('location') || '').split('/').pop();
    await L.dbJson('payments?id=eq.' + id, { method: 'PATCH', body: JSON.stringify({ k2_id: k2id }) });
    return res.status(200).json({ id });
  } catch (e) {
    console.error(e);
    if (e.code === 'CONFIG') return res.status(503).json({ error: 'M-Pesa is not set up on the server yet.' });
    return res.status(500).json({ error: 'Something went wrong. Please try again in a few minutes.' });
  }
};
