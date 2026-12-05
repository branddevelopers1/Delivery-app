// Dispatch: company accounts, driver invites, delivery assignment, driver inbox and the dispatcher's overview.
const express = require('express');

module.exports = function ({ pool, auth, wrap, str, cleanStop, crypto }) {
  const r = express.Router();
  const token = () => crypto.randomBytes(16).toString('hex');
  const dispatcherOnly = (req, res, next) =>
    (req.user.role === 'dispatcher' && req.user.companyId ? next() : res.status(403).json({ error: 'Dispatch accounts only.' }));
  const driverInCompany = (req, res, next) =>
    (req.user.role === 'driver' && req.user.companyId ? next() : res.status(403).json({ error: 'Join a company first.' }));
  const toIso = d => (d ? new Date(d).toISOString() : null);
  const idOf = v => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

  // A delivery leaving a driver (reassigned, pulled back, cancelled): their route and customer link stop counting it.
  async function detachFromDriver(conn, deliveryId) {
    await conn.query(
      'UPDATE run_stops SET cancelled_at = NOW(), eta_at = NULL WHERE delivery_id = ? AND delivered_at IS NULL AND cancelled_at IS NULL', [deliveryId]);
    await conn.query('DELETE FROM stops WHERE delivery_id = ?', [deliveryId]);
  }
  async function driverOf(companyId, id) {
    const [rows] = await pool.query("SELECT id, email FROM users WHERE id = ? AND company_id = ? AND role = 'driver'", [id, companyId]);
    return rows[0] || null;
  }
  const shape = d => ({
    id: d.id, customer: d.customer, phone: d.phone, address: d.address, name: d.name, lat: d.lat, lng: d.lng,
    status: d.status, assignedTo: d.assigned_to, driverEmail: d.driver_email || null,
    createdAt: toIso(d.created_at), deliveredAt: toIso(d.delivered_at),
  });

  // ---------- dispatcher ----------
  r.get('/dispatch/overview', auth, dispatcherOnly, wrap(async (req, res) => {
    const cid = req.user.companyId;
    const [[co]] = await pool.query('SELECT name, depot_json FROM companies WHERE id = ?', [cid]);
    const [drivers] = await pool.query("SELECT id, email FROM users WHERE company_id = ? AND role = 'driver' ORDER BY email", [cid]);
    const since = new Date(Date.now() - 12 * 3600e3);
    const out = [];
    for (const d of drivers) {
      const [[a]] = await pool.query("SELECT COUNT(*) AS n FROM deliveries WHERE assigned_to = ? AND status = 'assigned'", [d.id]);
      const [runs] = await pool.query(
        'SELECT id FROM runs WHERE user_id = ? AND completed_at IS NULL AND created_at > ? ORDER BY id DESC LIMIT 1', [d.id, since]);
      let route = null;
      if (runs.length) {
        const [st] = await pool.query(
          'SELECT customer, delivered_at, cancelled_at FROM run_stops WHERE run_id = ? ORDER BY seq', [runs[0].id]);
        const live = st.filter(s => !s.cancelled_at);
        const left = live.filter(s => !s.delivered_at);
        if (left.length) {
          route = { total: live.length, delivered: live.length - left.length,
            next: String(left[0].customer || '').trim().split(/\s+/)[0] || '' };
        }
      }
      out.push({ id: d.id, email: d.email, assigned: a.n, route, status: route ? 'onroute' : 'idle' });
    }
    const [invites] = await pool.query('SELECT id, email FROM company_invites WHERE company_id = ? ORDER BY id', [cid]);
    const [dels] = await pool.query(
      `SELECT d.*, u.email AS driver_email FROM deliveries d LEFT JOIN users u ON u.id = d.assigned_to
        WHERE d.company_id = ? AND (d.status IN ('pool','assigned') OR (d.status = 'delivered' AND d.delivered_at > ?))
        ORDER BY d.id DESC LIMIT 300`, [cid, new Date(Date.now() - 24 * 3600e3)]);
    let depot = null; try { depot = co.depot_json ? JSON.parse(co.depot_json) : null; } catch { depot = null; }
    res.json({ company: { name: co.name || '', depot }, drivers: out, invites, deliveries: dels.map(shape) });
  }));

  r.post('/dispatch/deliveries', auth, dispatcherOnly, wrap(async (req, res) => {
    const s = cleanStop(req.body);
    if (!s || !s.address) return res.status(400).json({ error: 'Pick an address from the suggestions.' });
    let assignTo = null;
    if (req.body.assignTo !== null && req.body.assignTo !== undefined && req.body.assignTo !== '') {
      assignTo = idOf(req.body.assignTo);
      if (!assignTo || !(await driverOf(req.user.companyId, assignTo))) return res.status(400).json({ error: 'Unknown driver.' });
    }
    const [x] = await pool.query(
      `INSERT INTO deliveries (company_id, created_by, assigned_to, status, name, address, lat, lng, customer, phone, track_token, assigned_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [req.user.companyId, req.user.id, assignTo, assignTo ? 'assigned' : 'pool', s.name, s.address, s.lat, s.lng, s.customer, s.phone,
        token(), assignTo ? new Date() : null]);
    res.status(201).json({ id: x.insertId });
  }));

  // Reassign, or pull back to the pool with assignTo: null.
  r.patch('/dispatch/deliveries/:id', auth, dispatcherOnly, wrap(async (req, res) => {
    const id = idOf(req.params.id);
    if (!id) return res.status(400).json({ error: 'Bad request.' });
    const raw = req.body && req.body.assignTo;
    const assignTo = raw === null || raw === undefined || raw === '' ? null : idOf(raw);
    if (raw !== null && raw !== undefined && raw !== '' && !assignTo) return res.status(400).json({ error: 'Bad driver.' });
    if (assignTo && !(await driverOf(req.user.companyId, assignTo))) return res.status(400).json({ error: 'Unknown driver.' });
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[d]] = await conn.query('SELECT id, status, assigned_to FROM deliveries WHERE id = ? AND company_id = ? FOR UPDATE', [id, req.user.companyId]);
      if (!d) { await conn.rollback(); return res.status(404).json({ error: 'Not found.' }); }
      if (d.status === 'delivered' || d.status === 'cancelled') { await conn.rollback(); return res.status(409).json({ error: 'That delivery is already finished.' }); }
      if (d.assigned_to !== assignTo) await detachFromDriver(conn, id);
      await conn.query('UPDATE deliveries SET assigned_to = ?, status = ?, assigned_at = ? WHERE id = ?',
        [assignTo, assignTo ? 'assigned' : 'pool', assignTo ? new Date() : null, id]);
      await conn.commit();
      res.json({ ok: true });
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }));

  r.delete('/dispatch/deliveries/:id', auth, dispatcherOnly, wrap(async (req, res) => {
    const id = idOf(req.params.id);
    if (!id) return res.status(400).json({ error: 'Bad request.' });
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[d]] = await conn.query('SELECT id, status FROM deliveries WHERE id = ? AND company_id = ? FOR UPDATE', [id, req.user.companyId]);
      if (!d) { await conn.rollback(); return res.status(404).json({ error: 'Not found.' }); }
      if (d.status === 'delivered') { await conn.rollback(); return res.status(409).json({ error: 'That delivery is already finished.' }); }
      await detachFromDriver(conn, id);
      await conn.query("UPDATE deliveries SET status = 'cancelled', assigned_to = NULL WHERE id = ?", [id]);
      await conn.commit();
      res.json({ ok: true });
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }));

  // Drivers are added by email; the driver has to accept from their own account.
  r.post('/dispatch/drivers', auth, dispatcherOnly, wrap(async (req, res) => {
    const email = str(req.body && req.body.email, 255).toLowerCase();
    const [u] = await pool.query('SELECT id, role, company_id FROM users WHERE email = ?', [email]);
    if (!u.length) return res.status(404).json({ error: 'No account with that email yet. Ask them to sign up first, then add them here.' });
    if (u[0].role !== 'driver') return res.status(409).json({ error: 'That is a dispatch account, not a driver.' });
    if (u[0].company_id === req.user.companyId) return res.status(409).json({ error: 'Already on your team.' });
    if (u[0].company_id) return res.status(409).json({ error: 'That driver already works with a company.' });
    try { await pool.query('INSERT INTO company_invites (company_id, email) VALUES (?,?)', [req.user.companyId, email]); }
    catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Invite already sent.' }); throw e; }
    res.status(201).json({ ok: true });
  }));

  r.delete('/dispatch/invites/:id', auth, dispatcherOnly, wrap(async (req, res) => {
    await pool.query('DELETE FROM company_invites WHERE id = ? AND company_id = ?', [idOf(req.params.id) || 0, req.user.companyId]);
    res.json({ ok: true });
  }));

  async function releaseDriver(userId) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [mine] = await conn.query("SELECT id FROM deliveries WHERE assigned_to = ? AND status = 'assigned' FOR UPDATE", [userId]);
      for (const d of mine) await detachFromDriver(conn, d.id);
      await conn.query("UPDATE deliveries SET assigned_to = NULL, status = 'pool', assigned_at = NULL WHERE assigned_to = ? AND status = 'assigned'", [userId]);
      await conn.query('UPDATE users SET company_id = NULL WHERE id = ?', [userId]);
      await conn.commit();
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }
  r.delete('/dispatch/drivers/:id', auth, dispatcherOnly, wrap(async (req, res) => {
    const id = idOf(req.params.id);
    if (!id || !(await driverOf(req.user.companyId, id))) return res.status(404).json({ error: 'Not found.' });
    await releaseDriver(id);
    res.json({ ok: true });
  }));

  // ---------- driver ----------
  r.post('/invites/:id/accept', auth, wrap(async (req, res) => {
    if (req.user.role !== 'driver') return res.status(403).json({ error: 'Drivers only.' });
    if (req.user.companyId) return res.status(409).json({ error: 'You already work with a company.' });
    const [inv] = await pool.query('SELECT id, company_id FROM company_invites WHERE id = ? AND email = ?', [idOf(req.params.id) || 0, req.user.email]);
    if (!inv.length) return res.status(404).json({ error: 'Invite not found.' });
    await pool.query('UPDATE users SET company_id = ? WHERE id = ?', [inv[0].company_id, req.user.id]);
    await pool.query('DELETE FROM company_invites WHERE email = ?', [req.user.email]);
    res.json({ ok: true });
  }));
  r.delete('/invites/:id', auth, wrap(async (req, res) => {
    await pool.query('DELETE FROM company_invites WHERE id = ? AND email = ?', [idOf(req.params.id) || 0, req.user.email]);
    res.json({ ok: true });
  }));
  r.post('/company/leave', auth, driverInCompany, wrap(async (req, res) => {
    await releaseDriver(req.user.id);
    res.json({ ok: true });
  }));

  // What dispatch has for this driver: assigned deliveries not yet on their route, the shared pool, and everything that is theirs.
  r.get('/dispatch/inbox', auth, driverInCompany, wrap(async (req, res) => {
    const [assigned] = await pool.query(
      `SELECT d.* FROM deliveries d WHERE d.assigned_to = ? AND d.status = 'assigned'
         AND NOT EXISTS (SELECT 1 FROM stops s WHERE s.delivery_id = d.id AND s.user_id = ?) ORDER BY d.id`, [req.user.id, req.user.id]);
    const [pool_] = await pool.query(
      "SELECT d.* FROM deliveries d WHERE d.company_id = ? AND d.status = 'pool' ORDER BY d.id LIMIT 100", [req.user.companyId]);
    const [mine] = await pool.query('SELECT id FROM deliveries WHERE assigned_to = ?', [req.user.id]);
    res.json({ assigned: assigned.map(shape), pool: pool_.map(shape), mineIds: mine.map(m => m.id) });
  }));

  r.post('/dispatch/claim', auth, driverInCompany, wrap(async (req, res) => {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(idOf).filter(Boolean).slice(0, 23);
    if (!ids.length) return res.status(400).json({ error: 'Nothing to claim.' });
    const [x] = await pool.query(
      "UPDATE deliveries SET assigned_to = ?, status = 'assigned', assigned_at = NOW() WHERE id IN (?) AND company_id = ? AND status = 'pool'",
      [req.user.id, ids, req.user.companyId]);
    const [got] = await pool.query("SELECT * FROM deliveries WHERE id IN (?) AND assigned_to = ? AND status = 'assigned'", [ids, req.user.id]);
    res.json({ claimed: got.map(shape), taken: ids.length - x.affectedRows });
  }));

  return r;
};
