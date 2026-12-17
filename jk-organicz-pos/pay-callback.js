const L = require('./_lib');

// Kopo Kopo posts the result here. We never trust the posted data itself:
// we only take the payment id from it, then ask Kopo Kopo directly for the real status.
module.exports = async (req, res) => {
  try {
    L.need(['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'K2_CLIENT_ID', 'K2_CLIENT_SECRET']);
    const b = L.body(req);
    const k2id = b && b.data && b.data.id;
    if (k2id && /^[\w-]{8,64}$/.test(String(k2id))) {
      const rows = await L.dbJson('payments?k2_id=eq.' + encodeURIComponent(k2id) + '&limit=1');
      if (rows && rows[0]) await L.refresh(rows[0]);
    }
  } catch (e) { console.error(e); }
  res.status(200).json({ ok: true });
};
