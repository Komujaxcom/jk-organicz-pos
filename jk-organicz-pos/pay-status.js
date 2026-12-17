const L = require('./_lib');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    L.need(['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'K2_CLIENT_ID', 'K2_CLIENT_SECRET']);
    const id = String((req.query && req.query.id) || '');
    if (!/^[a-z0-9]{10,40}$/i.test(id)) return res.status(400).json({ error: 'Bad id' });
    const rows = await L.dbJson('payments?id=eq.' + id + '&limit=1');
    let p = rows && rows[0];
    if (!p) return res.status(404).json({ error: 'Not found' });
    const age = (Date.now() - new Date(p.created_at)) / 1000;
    const since = p.checked_at ? (Date.now() - new Date(p.checked_at)) / 1000 : 999;
    // Backup in case Kopo Kopo's callback is late: ask them directly, at most every 7 seconds
    if (L.needsCheck(p) && p.k2_id && age > 8 && since > 7) {
      await L.dbJson('payments?id=eq.' + id, { method: 'PATCH', body: JSON.stringify({ checked_at: new Date().toISOString() }) });
      p = await L.refresh(p);
    }
    if (p.status === 'pending' && age > 150) p = await L.finalize(p, { status: 'failed', error: 'Timed out' });
    res.status(200).json({
      status: p.status, ref: p.mpesa_ref || null,
      retryAfter: p.status === 'failed' ? Math.max(0, Math.ceil(300 - age)) : 0,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Could not check the payment.' });
  }
};
