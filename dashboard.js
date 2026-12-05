// Dashboards: one live view for dispatch (the whole company) and one for drivers (their own day).
// Everything is computed from deliveries, runs and run_stops, so nothing new needs to be recorded.
const express = require('express');

const LATE_GRACE_MIN = 5;   // a delivery counts as on time up to this many minutes after the ETA the customer was given

module.exports = function ({ pool, auth, wrap }) {
  const r = express.Router();
  const iso = d => (d ? new Date(d).toISOString() : null);
  const num = (v, dp = 1) => (v === null || v === undefined ? null : Math.round(Number(v) * 10 ** dp) / 10 ** dp);

  // The browser says how far its clock is from UTC (Date.getTimezoneOffset), so "today" means the person's own day.
  function windowOf(q) {
    let off = parseInt(q.tz, 10); if (!Number.isFinite(off) || Math.abs(off) > 840) off = 0;
    const range = q.range === '7d' ? '7d' : 'today';
    const now = Date.now();
    const localMidnight = Math.floor((now - off * 60000) / 864e5) * 864e5;      // local midnight, expressed as if it were UTC
    const todayStart = new Date(localMidnight + off * 60000);
    const from = new Date(localMidnight + off * 60000 - (range === '7d' ? 6 : 0) * 864e5);
    const days = []; for (let i = 6; i >= 0; i--) days.push(new Date(localMidnight - i * 864e5).toISOString().slice(0, 10));
    return { off, range, from, todayStart, days, now: new Date(now) };
  }
  const localDay = col => `DATE_FORMAT(DATE_SUB(${col}, INTERVAL ? MINUTE), '%Y-%m-%d')`;
  const localHour = col => `HOUR(DATE_SUB(${col}, INTERVAL ? MINUTE))`;

  const fillDays = (days, rows) => days.map(day => ({ day, delivered: Number((rows.find(x => x.day === day) || {}).n || 0) }));
  const fillHours = rows => Array.from({ length: 24 }, (_, h) => Number((rows.find(x => Number(x.h) === h) || {}).n || 0));
  const onTimeOf = o => ({ onTime: Number(o.on_time || 0), measured: Number(o.measured || 0), late: Number(o.measured || 0) - Number(o.on_time || 0) });

  r.get('/dashboard', auth, wrap(async (req, res) => {
    const w = windowOf(req.query);
    res.set('Cache-Control', 'no-store');
    if (req.user.role === 'dispatcher' && req.user.companyId) return res.json(await dispatchView(req.user, w));
    return res.json(await driverView(req.user, w));
  }));

  // ---------- dispatch ----------
  async function dispatchView(user, w) {
    const cid = user.companyId, from = w.from;
    const [[live]] = await pool.query(
      `SELECT SUM(status='pool') AS pool, SUM(status='assigned') AS assigned,
              MIN(CASE WHEN status='pool' THEN created_at END) AS oldest_pool
         FROM deliveries WHERE company_id = ?`, [cid]);
    const [[today]] = await pool.query(
      `SELECT SUM(status='delivered' AND delivered_at >= ?) AS delivered_today FROM deliveries WHERE company_id = ?`, [w.todayStart, cid]);
    const [[cancelled]] = await pool.query(
      `SELECT COUNT(*) AS n FROM run_stops rs JOIN deliveries d ON d.id = rs.delivery_id
        WHERE d.company_id = ? AND rs.cancelled_at >= ?`, [cid, from]);
    const [[cancelledDel]] = await pool.query(
      `SELECT COUNT(*) AS n FROM deliveries WHERE company_id = ? AND status = 'cancelled' AND created_at >= ?`, [cid, from]);

    const [[speed]] = await pool.query(
      `SELECT COUNT(*) AS n,
              AVG(TIMESTAMPDIFF(SECOND, created_at, delivered_at)) / 60 AS created_to_delivered,
              AVG(TIMESTAMPDIFF(SECOND, assigned_at, delivered_at)) / 60 AS assigned_to_delivered
         FROM deliveries WHERE company_id = ? AND status = 'delivered' AND delivered_at >= ?`, [cid, from]);
    const [[ot]] = await pool.query(
      `SELECT SUM(rs.delivered_at <= DATE_ADD(rs.eta_at, INTERVAL ${LATE_GRACE_MIN} MINUTE)) AS on_time, COUNT(*) AS measured
         FROM run_stops rs JOIN deliveries d ON d.id = rs.delivery_id
        WHERE d.company_id = ? AND rs.delivered_at >= ? AND rs.eta_at IS NOT NULL`, [cid, from]);
    const [hours] = await pool.query(
      `SELECT ${localHour('delivered_at')} AS h, COUNT(*) AS n FROM deliveries
        WHERE company_id = ? AND status = 'delivered' AND delivered_at >= ? GROUP BY h`, [w.off, cid, from]);
    const [days] = await pool.query(
      `SELECT ${localDay('delivered_at')} AS day, COUNT(*) AS n FROM deliveries
        WHERE company_id = ? AND status = 'delivered' AND delivered_at >= ? GROUP BY day`, [w.off, cid, new Date(w.todayStart.getTime() - 6 * 864e5)]);

    // per driver
    const [drivers] = await pool.query("SELECT id, email FROM users WHERE company_id = ? AND role = 'driver' ORDER BY email", [cid]);
    const ids = drivers.map(d => d.id);
    const by = (rows, key = 'user_id') => Object.fromEntries(rows.map(x => [x[key], x]));
    let assigned = {}, deliveredBy = {}, timesBy = {}, onTimeBy = {}, kmBy = {}, openRun = {}, next = {}, left = {};
    if (ids.length) {
      [assigned] = [by((await pool.query("SELECT assigned_to AS user_id, COUNT(*) AS n FROM deliveries WHERE assigned_to IN (?) AND status = 'assigned' GROUP BY assigned_to", [ids]))[0])];
      deliveredBy = by((await pool.query(
        `SELECT r.user_id, COUNT(*) AS n FROM run_stops rs JOIN runs r ON r.id = rs.run_id
          WHERE r.user_id IN (?) AND rs.delivered_at >= ? GROUP BY r.user_id`, [ids, from]))[0]);
      timesBy = by((await pool.query(
        `SELECT delivered_by AS user_id, AVG(TIMESTAMPDIFF(SECOND, assigned_at, delivered_at)) / 60 AS mins FROM deliveries
          WHERE delivered_by IN (?) AND status = 'delivered' AND delivered_at >= ? GROUP BY delivered_by`, [ids, from]))[0]);
      onTimeBy = by((await pool.query(
        `SELECT r.user_id, SUM(rs.delivered_at <= DATE_ADD(rs.eta_at, INTERVAL ${LATE_GRACE_MIN} MINUTE)) AS on_time, COUNT(*) AS measured
           FROM run_stops rs JOIN runs r ON r.id = rs.run_id
          WHERE r.user_id IN (?) AND rs.delivered_at >= ? AND rs.eta_at IS NOT NULL GROUP BY r.user_id`, [ids, from]))[0]);
      kmBy = by((await pool.query(
        'SELECT user_id, SUM(total_meters) / 1000 AS km, COUNT(*) AS runs FROM runs WHERE user_id IN (?) AND created_at >= ? GROUP BY user_id', [ids, from]))[0]);
      const since = new Date(Date.now() - 12 * 3600e3);
      for (const d of drivers) {
        const [[run]] = [await pool.query('SELECT id, created_at FROM runs WHERE user_id = ? AND completed_at IS NULL AND created_at > ? ORDER BY id DESC LIMIT 1', [d.id, since])];
        if (!run.length) continue;
        openRun[d.id] = run[0];
        const [[nx]] = [await pool.query(
          'SELECT customer, address, eta_at FROM run_stops WHERE run_id = ? AND delivered_at IS NULL AND cancelled_at IS NULL ORDER BY seq LIMIT 1', [run[0].id])];
        next[d.id] = nx[0] || null;
        const [[lf]] = [await pool.query('SELECT COUNT(*) AS n FROM run_stops WHERE run_id = ? AND delivered_at IS NULL AND cancelled_at IS NULL', [run[0].id])];
        left[d.id] = lf[0].n;
      }
    }
    const now = Date.now();
    return {
      role: 'dispatcher', range: w.range, generatedAt: iso(w.now), graceMinutes: LATE_GRACE_MIN,
      live: {
        pool: Number(live.pool || 0), assigned: Number(live.assigned || 0), deliveredToday: Number(today.delivered_today || 0),
        oldestPoolMinutes: live.oldest_pool ? Math.max(0, Math.round((now - new Date(live.oldest_pool).getTime()) / 60000)) : null,
        onRoute: Object.keys(openRun).length,
      },
      period: {
        delivered: Number(speed.n || 0), cancelled: Number(cancelled.n || 0) + Number(cancelledDel.n || 0),
        createdToDelivered: num(speed.created_to_delivered), assignedToDelivered: num(speed.assigned_to_delivered),
        ...onTimeOf(ot),
      },
      hours: fillHours(hours), days: fillDays(w.days, days),
      drivers: drivers.map(d => {
        const o = onTimeOf(onTimeBy[d.id] || {}); const nx = next[d.id];
        return {
          id: d.id, email: d.email,
          status: openRun[d.id] ? 'on_route' : (assigned[d.id] && Number(assigned[d.id].n) ? 'waiting' : 'idle'),
          assigned: Number((assigned[d.id] || {}).n || 0), stopsLeft: left[d.id] ?? null,
          next: nx ? { customer: nx.customer, address: nx.address, eta: iso(nx.eta_at) } : null,
          delivered: Number((deliveredBy[d.id] || {}).n || 0),
          avgMinutes: num((timesBy[d.id] || {}).mins), km: num((kmBy[d.id] || {}).km), runs: Number((kmBy[d.id] || {}).runs || 0),
          ...o,
        };
      }),
    };
  }

  // ---------- driver ----------
  async function driverView(user, w) {
    const uid = user.id, from = w.from;
    const [[del]] = await pool.query(
      `SELECT COUNT(*) AS n FROM run_stops rs JOIN runs r ON r.id = rs.run_id WHERE r.user_id = ? AND rs.delivered_at >= ?`, [uid, from]);
    const [[todayDel]] = await pool.query(
      `SELECT COUNT(*) AS n FROM run_stops rs JOIN runs r ON r.id = rs.run_id WHERE r.user_id = ? AND rs.delivered_at >= ?`, [uid, w.todayStart]);
    const [[asg]] = await pool.query("SELECT COUNT(*) AS n FROM deliveries WHERE assigned_to = ? AND status = 'assigned'", [uid]);
    const [[ot]] = await pool.query(
      `SELECT SUM(rs.delivered_at <= DATE_ADD(rs.eta_at, INTERVAL ${LATE_GRACE_MIN} MINUTE)) AS on_time, COUNT(*) AS measured
         FROM run_stops rs JOIN runs r ON r.id = rs.run_id WHERE r.user_id = ? AND rs.delivered_at >= ? AND rs.eta_at IS NOT NULL`, [uid, from]);
    const [[km]] = await pool.query('SELECT SUM(total_meters) / 1000 AS km, COUNT(*) AS runs FROM runs WHERE user_id = ? AND created_at >= ?', [uid, from]);
    const [perRun] = await pool.query(
      `SELECT r.id, TIMESTAMPDIFF(SECOND, r.created_at, MAX(rs.delivered_at)) / 60 AS mins, COUNT(rs.delivered_at) AS n
         FROM runs r JOIN run_stops rs ON rs.run_id = r.id
        WHERE r.user_id = ? AND r.created_at >= ? AND rs.delivered_at IS NOT NULL GROUP BY r.id`, [uid, from]);
    const totMin = perRun.reduce((a, x) => a + Number(x.mins), 0), totN = perRun.reduce((a, x) => a + Number(x.n), 0);
    const [hours] = await pool.query(
      `SELECT ${localHour('rs.delivered_at')} AS h, COUNT(*) AS n FROM run_stops rs JOIN runs r ON r.id = rs.run_id
        WHERE r.user_id = ? AND rs.delivered_at >= ? GROUP BY h`, [w.off, uid, from]);
    const [days] = await pool.query(
      `SELECT ${localDay('rs.delivered_at')} AS day, COUNT(*) AS n FROM run_stops rs JOIN runs r ON r.id = rs.run_id
        WHERE r.user_id = ? AND rs.delivered_at >= ? GROUP BY day`, [w.off, uid, new Date(w.todayStart.getTime() - 6 * 864e5)]);
    const since = new Date(Date.now() - 12 * 3600e3);
    const [run] = await pool.query('SELECT id FROM runs WHERE user_id = ? AND completed_at IS NULL AND created_at > ? ORDER BY id DESC LIMIT 1', [uid, since]);
    let next = null, left = null;
    if (run.length) {
      const [nx] = await pool.query(
        'SELECT customer, address, eta_at FROM run_stops WHERE run_id = ? AND delivered_at IS NULL AND cancelled_at IS NULL ORDER BY seq LIMIT 1', [run[0].id]);
      if (nx.length) next = { customer: nx[0].customer, address: nx[0].address, eta: iso(nx[0].eta_at) };
      const [[lf]] = await pool.query('SELECT COUNT(*) AS n FROM run_stops WHERE run_id = ? AND delivered_at IS NULL AND cancelled_at IS NULL', [run[0].id]);
      left = lf.n;
    }
    return {
      role: 'driver', range: w.range, generatedAt: iso(w.now), graceMinutes: LATE_GRACE_MIN, inCompany: !!user.companyId,
      live: { deliveredToday: Number(todayDel.n), assigned: Number(asg.n), onRoute: run.length > 0, stopsLeft: left, next },
      period: {
        delivered: Number(del.n), km: num(km.km), runs: Number(km.runs || 0),
        avgMinutesPerStop: totN ? num(totMin / totN) : null, avgStopsPerRun: perRun.length ? num(totN / perRun.length) : null,
        ...onTimeOf(ot),
      },
      hours: fillHours(hours), days: fillDays(w.days, days),
    };
  }

  return r;
};
