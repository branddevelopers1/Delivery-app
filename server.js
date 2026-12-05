'use strict';
/**
 * Delivery Route Planner: Node.js + Express + MySQL
 * All secrets come from environment variables (see .env.example). Nothing secret is in this file.
 */
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const {
  PORT = 3000,
  DB_HOST = '127.0.0.1',
  DB_PORT = '3306',
  DB_USER,
  DB_PASSWORD,
  DB_NAME,
  JWT_SECRET,
  INVITE_CODE = '',
  GOOGLE_BROWSER_KEY = '',
  GOOGLE_SERVER_KEY = '',
  NODE_ENV = 'development',
} = process.env;

const missing = ['DB_USER', 'DB_PASSWORD', 'DB_NAME', 'JWT_SECRET'].filter(k => !process.env[k]);
if (missing.length) {
  console.error('Missing required environment variables: ' + missing.join(', '));
  process.exit(1);
}
if (JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be at least 32 characters.');
  process.exit(1);
}

const isProd = NODE_ENV === 'production';
const MAX_STOPS = 23;
const COOKIE = 'rp_token';

const pool = mysql.createPool({
  host: DB_HOST,
  port: Number(DB_PORT),
  user: DB_USER,
  password: DB_PASSWORD,
  database: DB_NAME,
  waitForConnections: true,
  connectionLimit: 5,
  charset: 'utf8mb4',
  timezone: 'Z', // dates are read and written as UTC
});
pool.pool.on('connection', conn => conn.query("SET time_zone = '+00:00'"));

async function initSchema() {
  const ddl = [
    `CREATE TABLE IF NOT EXISTS users (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       email VARCHAR(255) NOT NULL,
       password_hash VARCHAR(100) NOT NULL,
       is_admin TINYINT(1) NOT NULL DEFAULT 0,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       UNIQUE KEY uq_users_email (email)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS user_state (
       user_id INT UNSIGNED PRIMARY KEY,
       depot_json TEXT NULL,
       template TEXT NULL,
       updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       CONSTRAINT fk_state_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS stops (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       user_id INT UNSIGNED NOT NULL,
       position INT NOT NULL,
       name VARCHAR(255) NULL,
       address VARCHAR(500) NULL,
       lat DOUBLE NOT NULL,
       lng DOUBLE NOT NULL,
       customer VARCHAR(120) NULL,
       phone VARCHAR(40) NULL,
       KEY idx_stops_user (user_id, position),
       CONSTRAINT fk_stops_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS runs (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       user_id INT UNSIGNED NOT NULL,
       kind VARCHAR(10) NOT NULL,
       total_seconds INT NOT NULL,
       total_meters INT NOT NULL,
       depot_address VARCHAR(500) NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       completed_at TIMESTAMP NULL DEFAULT NULL,
       KEY idx_runs_user (user_id, created_at),
       CONSTRAINT fk_runs_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS run_stops (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       run_id INT UNSIGNED NOT NULL,
       seq INT NOT NULL,
       customer VARCHAR(120) NULL,
       phone VARCHAR(40) NULL,
       address VARCHAR(500) NULL,
       lat DOUBLE NOT NULL,
       lng DOUBLE NOT NULL,
       delivered_at TIMESTAMP NULL DEFAULT NULL,
       UNIQUE KEY uq_run_seq (run_id, seq),
       CONSTRAINT fk_runstops_run FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS settings (
       k VARCHAR(40) PRIMARY KEY,
       v VARCHAR(200) NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS assets (
       name VARCHAR(20) PRIMARY KEY,
       mime VARCHAR(40) NOT NULL,
       data MEDIUMBLOB NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS companies (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       name VARCHAR(100) NOT NULL DEFAULT '',
       depot_json TEXT NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS company_invites (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       company_id INT UNSIGNED NOT NULL,
       email VARCHAR(255) NOT NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       UNIQUE KEY uq_invite (company_id, email),
       CONSTRAINT fk_invite_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS deliveries (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       company_id INT UNSIGNED NOT NULL,
       created_by INT UNSIGNED NULL,
       assigned_to INT UNSIGNED NULL,
       status VARCHAR(12) NOT NULL DEFAULT 'pool',
       name VARCHAR(255) NULL,
       address VARCHAR(500) NULL,
       lat DOUBLE NOT NULL,
       lng DOUBLE NOT NULL,
       customer VARCHAR(120) NULL,
       phone VARCHAR(40) NULL,
       track_token CHAR(32) NOT NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       assigned_at DATETIME NULL,
       delivered_at DATETIME NULL,
       delivered_by INT UNSIGNED NULL,
       UNIQUE KEY uq_delivery_token (track_token),
       KEY idx_deliv_company (company_id, status),
       KEY idx_deliv_driver (assigned_to, status),
       CONSTRAINT fk_deliv_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ];
  for (const sql of ddl) await pool.query(sql);
  // Columns added after the first release (checked first, so this is safe on MySQL and MariaDB)
  await addColumnIfMissing('run_stops', 'leg_meters', 'INT NULL');
  await addColumnIfMissing('run_stops', 'leg_seconds', 'INT NULL');
  await addColumnIfMissing('runs', 'return_meters', 'INT NULL');
  await addColumnIfMissing('runs', 'return_seconds', 'INT NULL');
  await addColumnIfMissing('runs', 'end_address', 'VARCHAR(500) NULL');
  await addColumnIfMissing('run_stops', 'track_token', 'CHAR(32) NULL');
  await addColumnIfMissing('run_stops', 'eta_at', 'DATETIME NULL');
  // A delivery keeps one tracking link for life, even if it ends up on several routes, so the token is no longer unique per stop.
  try { await pool.query('DROP INDEX run_stops_track_token ON run_stops'); } catch (e) { if (e.errno !== 1091) throw e; }   // 1091 = no such index
  try { await pool.query('CREATE INDEX idx_run_stops_token ON run_stops (track_token)'); } catch (e) { if (e.errno !== 1061) throw e; }
  await addColumnIfMissing('run_stops', 'delivery_id', 'INT UNSIGNED NULL');
  await addColumnIfMissing('run_stops', 'cancelled_at', 'DATETIME NULL');
  await addColumnIfMissing('stops', 'delivery_id', 'INT UNSIGNED NULL');
  await addColumnIfMissing('users', 'company_id', 'INT UNSIGNED NULL');
  await addColumnIfMissing('users', 'role', "VARCHAR(12) NOT NULL DEFAULT 'driver'");
  await addColumnIfMissing('user_state', 'home_json', 'TEXT NULL');
  await addColumnIfMissing('user_state', 'company', 'VARCHAR(100) NULL');
  await addColumnIfMissing('user_state', 'msg_app', "VARCHAR(10) NOT NULL DEFAULT 'sms'");
  await addColumnIfMissing('user_state', 'call_app', "VARCHAR(10) NOT NULL DEFAULT 'phone'");
  await addColumnIfMissing('user_state', 'finish_mode', "VARCHAR(8) NOT NULL DEFAULT 'auto'");
}

async function addColumnIfMissing(table, column, ddl) {
  const [r] = await pool.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
  if (!r.length) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

let schemaPromise = null;
function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = initSchema().catch(e => {
      schemaPromise = null; // allow a retry on the next request
      console.error('Database setup failed: ' + e.message);
      throw e;
    });
  }
  return schemaPromise;
}

// ---------- helpers ----------
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

function cleanStop(s) {
  if (!s || typeof s !== 'object') return null;
  const lat = num(s.lat, -90, 90), lng = num(s.lng, -180, 180);
  if (lat === null || lng === null) return null;
  return {
    name: str(s.name, 255), address: str(s.address, 500), lat, lng,
    customer: str(s.customer, 120), phone: str(s.phone, 40),
    deliveryId: Number.isInteger(s.deliveryId) && s.deliveryId > 0 ? s.deliveryId : null,
  };
}

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function setSession(res, user) {
  const token = jwt.sign({ id: user.id }, JWT_SECRET, { algorithm: 'HS256', expiresIn: '30d' });
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: isProd, maxAge: 30 * 24 * 3600 * 1000, path: '/',
  });
}

const auth = wrap(async (req, res, next) => {
  const token = req.cookies && req.cookies[COOKIE];
  if (!token) return res.status(401).json({ error: 'Not signed in.' });
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }); }
  catch { return res.status(401).json({ error: 'Session expired. Please sign in again.' }); }
  const [rows] = await pool.query('SELECT id, email, is_admin, company_id, role FROM users WHERE id = ?', [payload.id]);
  if (!rows.length) return res.status(401).json({ error: 'Not signed in.' });
  req.user = { id: rows[0].id, email: rows[0].email, isAdmin: !!rows[0].is_admin, companyId: rows[0].company_id, role: rows[0].role };
  next();
});

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);

const google = ['https://*.googleapis.com', 'https://*.gstatic.com', 'https://*.google.com'];
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  // Google checks the Referer header against the browser key's website restriction, so it must be sent.
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", 'blob:', 'https://cdn.jsdelivr.net', ...google],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      imgSrc: ["'self'", 'data:', 'blob:', ...google, 'https://*.googleusercontent.com'],
      connectSrc: ["'self'", 'data:', 'blob:', 'https://cdn.jsdelivr.net', 'https://tessdata.projectnaptha.com', ...google],
      fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
      workerSrc: ["'self'", 'blob:'],
      frameSrc: ['https://*.google.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
}));
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());

// API calls wait for the database tables (created on first use); static files and /healthz never wait.
app.use('/api', (req, res, next) => {
  ensureSchema().then(() => next(), () => res.status(503).json({ error: 'The database is not reachable yet. Try again in a moment.' }));
});

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in a few minutes.' } });
const routesLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 400, standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => 'u' + (req.user ? req.user.id : 'anon'),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Route limit reached for this hour. Try again later.' } });

app.get('/healthz', (req, res) => res.json({ ok: true }));

// ----- auth -----
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

app.post('/api/auth/register', authLimiter, wrap(async (req, res) => {
  const email = str(req.body.email, 255).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const invite = str(req.body.invite, 200);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Password must be 8 to 200 characters.' });

  // Sign-ups are invite-only, with one code for drivers and another for dispatch (the admin sets them; INVITE_CODE is the fallback).
  // With no code at all, only the very first account (the admin) can be created.
  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM users');
  const first = n === 0;
  const wantDispatch = req.body.accountType === 'dispatcher';
  const code = (await getCodes())[wantDispatch ? 'dispatch' : 'driver'];
  if (code) {
    if (!safeEqual(invite, code)) return res.status(403).json({ error: wantDispatch ? 'Invalid dispatch invite code.' : 'Invalid invite code.' });
  } else if (!first) {
    return res.status(403).json({ error: 'Sign-ups are closed.' });
  }
  const hash = await bcrypt.hash(password, 12);
  const dispatcher = req.body.accountType === 'dispatcher';
  try {
    let companyId = null;
    if (dispatcher) companyId = (await pool.query('INSERT INTO companies (name) VALUES (?)', [''])) [0].insertId;
    const [r] = await pool.query('INSERT INTO users (email, password_hash, is_admin, company_id, role) VALUES (?,?,?,?,?)',
      [email, hash, first ? 1 : 0, companyId, dispatcher ? 'dispatcher' : 'driver']);
    await pool.query('INSERT INTO user_state (user_id) VALUES (?)', [r.insertId]);
    setSession(res, { id: r.insertId });
    res.status(201).json({ email, isAdmin: first, role: dispatcher ? 'dispatcher' : 'driver' });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') {
      if (dispatcher) await pool.query('DELETE FROM companies WHERE id NOT IN (SELECT company_id FROM users WHERE company_id IS NOT NULL) AND name = \'\' AND depot_json IS NULL');
      return res.status(409).json({ error: 'That email is already registered.' });
    }
    throw e;
  }
}));

async function getCodes() {
  const [rows] = await pool.query("SELECT k, v FROM settings WHERE k IN ('driver_code','dispatch_code')");
  const m = Object.fromEntries(rows.map(r => [r.k, r.v]));
  return { driver: m.driver_code || INVITE_CODE || '', dispatch: m.dispatch_code || INVITE_CODE || '',
           driverSet: !!m.driver_code, dispatchSet: !!m.dispatch_code };
}

app.post('/api/auth/login', authLimiter, wrap(async (req, res) => {
  const email = str(req.body.email, 255).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const [rows] = await pool.query('SELECT id, email, password_hash, is_admin FROM users WHERE email = ?', [email]);
  const ok = await bcrypt.compare(password, rows.length ? rows[0].password_hash : DUMMY_HASH);
  if (!rows.length || !ok) return res.status(401).json({ error: 'Wrong email or password.' });
  setSession(res, rows[0]);
  res.json({ email: rows[0].email, isAdmin: !!rows[0].is_admin });
}));

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', auth, wrap(async (req, res) => {
  const [inv] = req.user.companyId || req.user.role !== 'driver' ? [[]] : await pool.query(
    `SELECT i.id, COALESCE(NULLIF(c.name, ''), (SELECT email FROM users d WHERE d.company_id = c.id AND d.role = 'dispatcher' LIMIT 1)) AS name
       FROM company_invites i JOIN companies c ON c.id = i.company_id WHERE i.email = ?`, [req.user.email]);
  res.json({ email: req.user.email, isAdmin: req.user.isAdmin, role: req.user.role, inCompany: !!req.user.companyId, pendingInvites: inv });
}));

// Time allowances that make arrival estimates realistic: minutes to get going after Start route, and minutes per drop-off
// (out of the car, hand over, confirm, back in). The admin can change both; these are the defaults.
const TIMING_DEFAULTS = { dropMinutes: 3, startBufferMinutes: 5 };
async function getTiming() {
  const [rows] = await pool.query("SELECT k, v FROM settings WHERE k IN ('drop_minutes','start_buffer_minutes')");
  const m = Object.fromEntries(rows.map(r => [r.k, Number(r.v)]));
  const ok = v => Number.isFinite(v) && v >= 0 && v <= 30;
  return { dropMinutes: ok(m.drop_minutes) ? m.drop_minutes : TIMING_DEFAULTS.dropMinutes,
           startBufferMinutes: ok(m.start_buffer_minutes) ? m.start_buffer_minutes : TIMING_DEFAULTS.startBufferMinutes };
}
// The customer sees a window, not a single minute: the estimate rounded down to 5 minutes, 10 minutes wide when this
// is the driver's next stop and 15 wide when other stops come first. (index.html uses the same rule for texts.)
const etaWindow = (etaMs, ahead) => { const from = Math.floor(etaMs / 300000) * 300000; return [from, from + (ahead <= 1 ? 10 : 15) * 60000]; };
app.get('/api/config', auth, wrap(async (req, res) => res.json({ googleBrowserKey: GOOGLE_BROWSER_KEY, timing: await getTiming() })));

// ----- saved working state (depot, stops, text template) -----
app.get('/api/state', auth, wrap(async (req, res) => {
  const [st] = await pool.query('SELECT depot_json, home_json, finish_mode, msg_app, call_app, company, template FROM user_state WHERE user_id = ?', [req.user.id]);
  const [stops] = await pool.query(
    'SELECT name, address, lat, lng, customer, phone, delivery_id AS deliveryId FROM stops WHERE user_id = ? ORDER BY position', [req.user.id]);
  const parse = j => { try { return j ? JSON.parse(j) : null; } catch { return null; } };
  let depot = parse(st[0] && st[0].depot_json), company = (st[0] && st[0].company) || '';
  if (req.user.companyId) {   // company accounts share one name and pickup location, set by dispatch
    const [[co]] = await pool.query('SELECT name, depot_json FROM companies WHERE id = ?', [req.user.companyId]);
    company = co.name || ''; depot = parse(co.depot_json);
  }
  const dispatchOnly = req.user.role === 'driver' && !req.user.isAdmin;
  const home = parse(st[0] && st[0].home_json);
  const finishMode = st[0] && ['auto', 'store', 'home'].includes(st[0].finish_mode) ? st[0].finish_mode : 'auto';
  const msgApp = st[0] && MSG_APPS.includes(st[0].msg_app) ? st[0].msg_app : 'sms';
  const callApp = st[0] && CALL_APPS.includes(st[0].call_app) ? st[0].call_app : 'phone';
  res.json({ depot, home, finishMode, msgApp, callApp, company, role: req.user.role, managed: !!req.user.companyId, dispatchOnly, stops: dispatchOnly ? stops.filter(s => s.deliveryId) : stops, template: (st[0] && st[0].template) || '' });
}));

const MSG_APPS = ['sms', 'whatsapp', 'textnow'];
const CALL_APPS = ['phone', 'whatsapp', 'textnow'];
app.put('/api/state', auth, wrap(async (req, res) => {
  const body = req.body || {};
  const depot = body.depot === null || body.depot === undefined ? null : cleanStop(body.depot);
  if (body.depot && !depot) return res.status(400).json({ error: 'Invalid depot.' });
  const home = body.home === null || body.home === undefined ? null : cleanStop(body.home);
  if (body.home && !home) return res.status(400).json({ error: 'Invalid home address.' });
  const finishMode = ['auto', 'store', 'home'].includes(body.finishMode) ? body.finishMode : 'auto';
  const msgApp = MSG_APPS.includes(body.msgApp) ? body.msgApp : 'sms';
  const callApp = CALL_APPS.includes(body.callApp) ? body.callApp : 'phone';
  const company = str(body.company, 100).trim();
  if (!Array.isArray(body.stops) || body.stops.length > MAX_STOPS) return res.status(400).json({ error: `At most ${MAX_STOPS} stops.` });
  let stops = body.stops.map(cleanStop);
  if (stops.some(s => !s)) return res.status(400).json({ error: 'Invalid stop.' });
  // Only the admin account and dispatch add deliveries; a driver's list is whatever dispatch gave them.
  const dispatchOnly = req.user.role === 'driver' && !req.user.isAdmin;
  let dropped = 0;
  if (dispatchOnly) { const n = stops.length; stops = stops.filter(s => s.deliveryId); dropped += n - stops.length; }
  // A stop that came from dispatch only stays while it is still assigned to this driver.
  const ids = stops.map(s => s.deliveryId).filter(Boolean);
  if (ids.length) {
    const [ok] = await pool.query('SELECT id FROM deliveries WHERE id IN (?) AND assigned_to = ?', [ids, req.user.id]);
    const mine = new Set(ok.map(x => x.id));
    const before = stops.length;
    stops = stops.filter(s => !s.deliveryId || mine.has(s.deliveryId));
    dropped += before - stops.length;
  }
  const template = str(body.template, 500);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (req.user.companyId) {
      // Company name and pickup belong to the company: only dispatch can change them.
      if (req.user.role === 'dispatcher') {
        await conn.query('UPDATE companies SET name = ?, depot_json = ? WHERE id = ?', [company, depot ? JSON.stringify(depot) : null, req.user.companyId]);
      }
      await conn.query(
        `INSERT INTO user_state (user_id, home_json, finish_mode, msg_app, call_app, template) VALUES (?,?,?,?,?,?)
         ON DUPLICATE KEY UPDATE home_json = VALUES(home_json), finish_mode = VALUES(finish_mode), msg_app = VALUES(msg_app), call_app = VALUES(call_app), template = VALUES(template)`,
        [req.user.id, home ? JSON.stringify(home) : null, finishMode, msgApp, callApp, template]);
    } else {
      await conn.query(
        `INSERT INTO user_state (user_id, depot_json, home_json, finish_mode, msg_app, call_app, company, template) VALUES (?,?,?,?,?,?,?,?)
         ON DUPLICATE KEY UPDATE depot_json = VALUES(depot_json), home_json = VALUES(home_json),
           finish_mode = VALUES(finish_mode), msg_app = VALUES(msg_app), call_app = VALUES(call_app), company = VALUES(company), template = VALUES(template)`,
        [req.user.id, depot ? JSON.stringify(depot) : null, home ? JSON.stringify(home) : null, finishMode, msgApp, callApp, company || null, template]);
    }
    await conn.query('DELETE FROM stops WHERE user_id = ?', [req.user.id]);
    if (stops.length) {
      await conn.query('INSERT INTO stops (user_id, position, name, address, lat, lng, customer, phone, delivery_id) VALUES ?',
        [stops.map((s, i) => [req.user.id, i, s.name, s.address, s.lat, s.lng, s.customer, s.phone, s.deliveryId])]);
    }
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; }
  finally { conn.release(); }
  res.json({ ok: true, dropped });
}));

// ----- delivery history -----
const intOrNull = (v, max) => {
  if (v === null || v === undefined) return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
};
const toIso = d => (d ? new Date(d).toISOString() : null);

app.post('/api/runs', auth, wrap(async (req, res) => {
  const b = req.body || {};
  const kind = b.kind === 'short' ? 'short' : 'fast';
  const secs = num(b.totalSeconds, 0, 10 ** 7), meters = num(b.totalMeters, 0, 10 ** 8);
  const depot = cleanStop(b.depot);
  const endPt = b.end ? cleanStop(b.end) : null;
  if (secs === null || meters === null || !depot) return res.status(400).json({ error: 'Invalid run.' });
  if (!Array.isArray(b.stops) || !b.stops.length || b.stops.length > MAX_STOPS) return res.status(400).json({ error: 'Invalid stops.' });
  const stops = b.stops.map(cleanStop);
  if (stops.some(s => !s)) return res.status(400).json({ error: 'Invalid stop.' });
  const legM = b.stops.map(s => intOrNull(s && s.legMeters, 10 ** 8));
  const legS = b.stops.map(s => intOrNull(s && s.legSeconds, 10 ** 7));
  // Stops that came from dispatch must still be this driver's, and keep that delivery's own tracking link.
  if (req.user.role === 'driver' && !req.user.isAdmin && stops.some(s => !s.deliveryId)) {
    return res.status(403).json({ error: 'Only dispatch can add deliveries.' });
  }
  const dids = stops.map(s => s.deliveryId).filter(Boolean);
  const link = new Map();
  if (dids.length) {
    const [ds] = await pool.query("SELECT id, track_token FROM deliveries WHERE id IN (?) AND assigned_to = ? AND status = 'assigned'", [dids, req.user.id]);
    ds.forEach(d => link.set(d.id, d.track_token));
    if (dids.some(id => !link.has(id))) return res.status(409).json({ error: 'Dispatch changed one of these deliveries. Refresh and plan again.' });
  }
  const tokens = stops.map(s => (s.deliveryId ? link.get(s.deliveryId) : crypto.randomBytes(16).toString('hex')));
  const now = Date.now();
  const tm = await getTiming();
  let acc = tm.startBufferMinutes * 60;
  const etas = legS.map((sec, k) => (sec === null ? null : new Date(now + (acc += sec) * 1000 + k * tm.dropMinutes * 60000)));

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query(
      'INSERT INTO runs (user_id, kind, total_seconds, total_meters, return_meters, return_seconds, depot_address, end_address) VALUES (?,?,?,?,?,?,?,?)',
      [req.user.id, kind, Math.round(secs), Math.round(meters), intOrNull(b.returnMeters, 10 ** 8), intOrNull(b.returnSeconds, 10 ** 7), depot.address, endPt ? endPt.address : null]);
    await conn.query('INSERT INTO run_stops (run_id, seq, customer, phone, address, lat, lng, leg_meters, leg_seconds, track_token, eta_at, delivery_id) VALUES ?',
      [stops.map((s, i) => [r.insertId, i, s.customer, s.phone, s.address, s.lat, s.lng, legM[i], legS[i], tokens[i], etas[i], s.deliveryId])]);
    await conn.commit();
    res.status(201).json({ id: r.insertId, tokens });
  } catch (e) { await conn.rollback(); throw e; }
  finally { conn.release(); }
}));

// Sets the arrival times of the stops still to do. `firstSecs` (when known, from the driver's live position) is the time to
// the next stop; otherwise the planned leg is used. Each stop after it adds its planned drive plus one drop-off allowance.
async function reEstimate(runId, firstSecs, afterSeq) {
  const tm = await getTiming();
  const [rest] = await pool.query(
    'SELECT seq, leg_seconds, delivered_at, cancelled_at FROM run_stops WHERE run_id = ? AND seq > ? ORDER BY seq', [runId, afterSeq]);
  let acc = 0, n = 0; const now = Date.now();
  for (const s of rest) {
    if (s.delivered_at || s.cancelled_at) continue;
    if (s.leg_seconds === null && !(n === 0 && firstSecs)) break;
    acc += (n === 0 && firstSecs) ? firstSecs : s.leg_seconds;
    await pool.query('UPDATE run_stops SET eta_at = ? WHERE run_id = ? AND seq = ?', [new Date(now + acc * 1000 + n * tm.dropMinutes * 60000), runId, s.seq]);
    n++;
  }
}
// Live update from the driver's phone: only a number of seconds to the next stop, never a position.
app.post('/api/runs/:id/eta', auth, wrap(async (req, res) => {
  const id = Number(req.params.id), secs = Number(req.body && req.body.seconds);
  if (!Number.isInteger(id) || !Number.isFinite(secs) || secs < 0 || secs > 6 * 3600) return res.status(400).json({ error: 'Bad request.' });
  const [own] = await pool.query('SELECT id FROM runs WHERE id = ? AND user_id = ? AND completed_at IS NULL', [id, req.user.id]);
  if (!own.length) return res.status(404).json({ error: 'Not found.' });
  await reEstimate(id, Math.max(1, Math.round(secs)), -1);
  res.json({ ok: true });
}));

// The driver changes the order of the stops still to do, after the route has started. `perm` lists, for each place from the
// first remaining stop onward, which stop (by its current position) goes there. `legs` are the new drives into each of those stops,
// then the drive home/back. Tracking links, customers and delivery links travel with their stop.
app.post('/api/runs/:id/reorder', auth, wrap(async (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  if (!Number.isInteger(id) || !Array.isArray(b.perm) || !b.perm.length || b.perm.length > MAX_STOPS || !b.perm.every(n => Number.isInteger(n) && n >= 0 && n < 1000)) return res.status(400).json({ error: 'Bad request.' });
  const [own] = await pool.query('SELECT id FROM runs WHERE id = ? AND user_id = ? AND completed_at IS NULL', [id, req.user.id]);
  if (!own.length) return res.status(404).json({ error: 'Not found.' });
  const perm = b.perm, first = Math.min(...perm);
  if (new Set(perm).size !== perm.length || Math.max(...perm) !== first + perm.length - 1) return res.status(400).json({ error: 'Bad order.' });
  const legs = Array.isArray(b.legs) ? b.legs : [];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT seq, delivered_at FROM run_stops WHERE run_id = ? AND seq >= ? ORDER BY seq FOR UPDATE', [id, first]);
    if (rows.length !== perm.length || rows.some(r => r.delivered_at)) { await conn.rollback(); return res.status(409).json({ error: 'Some of these stops are already delivered. Refresh and try again.' }); }
    await conn.query('UPDATE run_stops SET seq = seq + 100000 WHERE run_id = ? AND seq >= ?', [id, first]);
    for (let k = 0; k < perm.length; k++) {
      const leg = legs[k] || {};
      await conn.query('UPDATE run_stops SET seq = ?, leg_seconds = ?, leg_meters = ? WHERE run_id = ? AND seq = ?',
        [first + k, intOrNull(leg.seconds, 10 ** 7), intOrNull(leg.meters, 10 ** 8), id, perm[k] + 100000]);
    }
    const back = legs[perm.length];
    if (back) await conn.query('UPDATE runs SET return_seconds = ?, return_meters = ? WHERE id = ?', [intOrNull(back.seconds, 10 ** 7), intOrNull(back.meters, 10 ** 8), id]);
    await conn.query(`UPDATE runs r SET
        total_seconds = COALESCE((SELECT SUM(leg_seconds) FROM run_stops WHERE run_id = r.id), 0) + COALESCE(r.return_seconds, 0),
        total_meters = COALESCE((SELECT SUM(leg_meters) FROM run_stops WHERE run_id = r.id), 0) + COALESCE(r.return_meters, 0)
      WHERE r.id = ?`, [id]);
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; }
  finally { conn.release(); }
  const live = Number(b.firstSeconds);
  await reEstimate(id, Number.isFinite(live) && live > 0 && live < 6 * 3600 ? Math.round(live) : 0, first - 1);
  res.json({ ok: true });
}));

app.post('/api/runs/:id/delivered', auth, wrap(async (req, res) => {
  const id = Number(req.params.id), seq = Number(req.body && req.body.seq);
  if (!Number.isInteger(id) || !Number.isInteger(seq) || seq < 0) return res.status(400).json({ error: 'Bad request.' });
  const [r] = await pool.query(
    `UPDATE run_stops rs JOIN runs r ON r.id = rs.run_id
     SET rs.delivered_at = COALESCE(rs.delivered_at, NOW())
     WHERE r.id = ? AND r.user_id = ? AND rs.seq = ?`, [id, req.user.id, seq]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Not found.' });
  await pool.query(
    `UPDATE deliveries d JOIN run_stops rs ON rs.delivery_id = d.id JOIN runs r ON r.id = rs.run_id
        SET d.status = 'delivered', d.delivered_at = COALESCE(d.delivered_at, NOW()), d.delivered_by = r.user_id
      WHERE r.id = ? AND rs.seq = ? AND d.assigned_to = r.user_id AND d.status = 'assigned'`, [id, seq]);
  // The driver has just finished here, so re-estimate every later stop from this moment.
  await reEstimate(id, 0, seq);
  res.json({ ok: true });
}));

app.post('/api/runs/:id/complete', auth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad request.' });
  const [r] = await pool.query(
    'UPDATE runs SET completed_at = COALESCE(completed_at, NOW()) WHERE id = ? AND user_id = ?', [id, req.user.id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
}));

// History: the signed-in user's own runs, newest first, each with its stops.
// ?from=ISO&to=ISO (UTC instants), ?before=<run id> for paging, ?limit=1..60. The page groups runs into days
// using the viewer's own time zone.
app.get('/api/runs', auth, wrap(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 60);
  let conds, params;
  if (req.user.role === 'dispatcher') {   // dispatch reads its drivers' history: all of them, or one with ?driver=<id>
    const [ds] = await pool.query("SELECT id FROM users WHERE company_id = ? AND role = 'driver'", [req.user.companyId]);
    let ids = ds.map(d => d.id);
    if (req.query.driver && req.query.driver !== 'all') {
      const one = Number(req.query.driver);
      if (!ids.includes(one)) return res.status(404).json({ error: 'Unknown driver.' });
      ids = [one];
    }
    if (!ids.length) return res.json({ runs: [], nextBefore: null });
    conds = ['user_id IN (?)']; params = [ids];
  } else { conds = ['user_id = ?']; params = [req.user.id]; }
  for (const [q, op] of [['from', '>='], ['to', '<']]) {
    if (req.query[q]) {
      const d = new Date(String(req.query[q]));
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: `Bad "${q}" date.` });
      conds.push(`created_at ${op} ?`); params.push(d);
    }
  }
  if (req.query.before) {
    const before = Number(req.query.before);
    if (!Number.isInteger(before) || before < 1) return res.status(400).json({ error: 'Bad "before".' });
    conds.push('id < ?'); params.push(before);
  }
  const [runs] = await pool.query(
    `SELECT id, user_id, kind, total_seconds, total_meters, return_meters, return_seconds, depot_address, end_address, created_at, completed_at
     FROM runs WHERE ${conds.join(' AND ')}
       AND EXISTS (SELECT 1 FROM run_stops rs WHERE rs.run_id = runs.id AND rs.delivered_at IS NOT NULL)
     ORDER BY id DESC LIMIT ?`, [...params, limit]);
  const byRun = new Map();
  const who = new Map();
  if (runs.length) {
    const [us] = await pool.query('SELECT id, email FROM users WHERE id IN (?)', [[...new Set(runs.map(r => r.user_id))]]);
    us.forEach(u => who.set(u.id, u.email));
    const [stops] = await pool.query(
      `SELECT run_id, seq, customer, phone, address, leg_meters, leg_seconds, delivered_at
       FROM run_stops WHERE run_id IN (?) ORDER BY run_id, seq`, [runs.map(r => r.id)]);
    for (const s of stops) {
      if (!byRun.has(s.run_id)) byRun.set(s.run_id, []);
      byRun.get(s.run_id).push({
        seq: s.seq, customer: s.customer, phone: s.phone, address: s.address,
        legMeters: s.leg_meters, legSeconds: s.leg_seconds, deliveredAt: toIso(s.delivered_at),
      });
    }
  }
  res.json({
    runs: runs.map(r => ({
      id: r.id, driver: who.get(r.user_id) || '', kind: r.kind, totalSeconds: r.total_seconds, totalMeters: r.total_meters,
      returnMeters: r.return_meters, returnSeconds: r.return_seconds, depotAddress: r.depot_address, endAddress: r.end_address,
      startedAt: toIso(r.created_at), completedAt: toIso(r.completed_at),
      stops: byRun.get(r.id) || [],
    })),
    nextBefore: runs.length === limit ? runs[runs.length - 1].id : null,
  });
}));

// ----- Google Routes proxy (keeps the server key private; builds the request itself) -----
const GOOGLE_MATRIX = 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix';
const GOOGLE_ROUTES = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const BIG = 1e9;
const secsOf = d => parseFloat(String(d || '0').replace('s', ''));
const wp = p => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });
const loc = p => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });

async function googlePost(url, body, mask) {
  if (!GOOGLE_SERVER_KEY) {
    const e = new Error('The server has no Google routing key set (GOOGLE_SERVER_KEY).'); e.status = 503; throw e;
  }
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GOOGLE_SERVER_KEY, 'X-Goog-FieldMask': mask },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const e = new Error((j && j.error && j.error.message) || ('Google Routes error ' + r.status));
    e.status = 502; throw e;
  }
  return j;
}

function cleanPoints(arr, min, max) {
  if (!Array.isArray(arr) || arr.length < min || arr.length > max) return null;
  const pts = arr.map(p => (p && num(p.lat, -90, 90) !== null && num(p.lng, -180, 180) !== null ? { lat: p.lat, lng: p.lng } : null));
  return pts.some(p => !p) ? null : pts;
}

// body: { points: [depot, stop1, stop2, ...] } -> { time: n x n seconds, dist: n x n meters }
app.post('/api/routes/matrix', auth, routesLimiter, wrap(async (req, res) => {
  const pts = cleanPoints(req.body && req.body.points, 2, MAX_STOPS + 2);
  if (!pts) return res.status(400).json({ error: `Send 2 to ${MAX_STOPS + 2} valid points.` });
  const n = pts.length;
  const rows = await googlePost(GOOGLE_MATRIX,
    { origins: pts.map(wp), destinations: pts.map(wp), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' },
    'originIndex,destinationIndex,duration,distanceMeters,condition');
  const time = Array.from({ length: n }, () => Array(n).fill(0));
  const dist = Array.from({ length: n }, () => Array(n).fill(0));
  for (const r of rows) {
    if (r.originIndex === r.destinationIndex) continue;
    const ok = r.condition === 'ROUTE_EXISTS';
    time[r.originIndex][r.destinationIndex] = ok ? secsOf(r.duration) : BIG;
    dist[r.originIndex][r.destinationIndex] = ok ? (r.distanceMeters || 0) : BIG;
  }
  res.json({ time, dist });
}));

// body: { depot, stops: [ordered stops], end?: finish point (defaults to the depot) } -> { duration, distance, coords, legs }
app.post('/api/routes/compute', auth, routesLimiter, wrap(async (req, res) => {
  const hasEnd = !!(req.body && req.body.end);
  const pts = cleanPoints([req.body && req.body.depot, ...((req.body && req.body.stops) || []), ...(hasEnd ? [req.body.end] : [])], 2, MAX_STOPS + 2);
  if (!pts) return res.status(400).json({ error: 'Invalid depot, stops or finish point.' });
  const end = hasEnd ? pts.pop() : pts[0];
  const [depot, ...stops] = pts;
  const out = await googlePost(GOOGLE_ROUTES, {
    origin: loc(depot), destination: loc(end), intermediates: stops.map(loc),
    travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', polylineEncoding: 'GEO_JSON_LINESTRING',
  }, 'routes.duration,routes.distanceMeters,routes.polyline,routes.legs.duration,routes.legs.distanceMeters');
  const r = out.routes && out.routes[0];
  if (!r) return res.status(422).json({ error: 'No drivable route found between these stops.' });
  res.json({
    duration: secsOf(r.duration), distance: r.distanceMeters || 0,
    coords: r.polyline.geoJsonLinestring.coordinates,
    legs: r.legs.map(l => ({ duration: secsOf(l.duration), distance: l.distanceMeters || 0 })),
  });
}));

// ----- admin (the is_admin account: the first one created) -----
const adminOnly = (req, res, next) => (req.user.isAdmin ? next() : res.status(403).json({ error: 'Admins only.' }));
app.get('/api/admin/overview', auth, adminOnly, wrap(async (req, res) => {
  const c = await getCodes();
  const [users] = await pool.query(
    `SELECT u.id, u.email, u.role, u.is_admin, u.created_at, COALESCE(NULLIF(co.name, ''), NULL) AS company
       FROM users u LEFT JOIN companies co ON co.id = u.company_id ORDER BY u.id`);
  res.json({
    codes: { driver: c.driver, dispatch: c.dispatch, driverSource: c.driverSet ? 'admin' : INVITE_CODE ? 'server' : 'none', dispatchSource: c.dispatchSet ? 'admin' : INVITE_CODE ? 'server' : 'none' },
    timing: await getTiming(),
    users: users.map(u => ({ id: u.id, email: u.email, role: u.role, isAdmin: !!u.is_admin, company: u.company, createdAt: new Date(u.created_at).toISOString() })),
  });
}));
// Pictures for the texting-app buttons. The admin uploads them once on the Admin page; they live in the database,
// so deploying a new build never removes them.
const ICON_MIMES = { 'image/png': 1, 'image/jpeg': 1, 'image/webp': 1, 'image/svg+xml': 1 };
app.put('/api/admin/icons/:name', auth, adminOnly, express.raw({ type: () => true, limit: '600kb' }), wrap(async (req, res) => {
  const name = req.params.name;
  if (!MSG_APPS.includes(name)) return res.status(404).json({ error: 'Unknown icon.' });
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!ICON_MIMES[mime]) return res.status(400).json({ error: 'Use a PNG, JPG, WebP or SVG picture.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'No picture received (maximum 600 KB).' });
  await pool.query('INSERT INTO assets (name, mime, data) VALUES (?,?,?) ON DUPLICATE KEY UPDATE mime = VALUES(mime), data = VALUES(data)', [name, mime, req.body]);
  res.json({ ok: true });
}));
app.delete('/api/admin/icons/:name', auth, adminOnly, wrap(async (req, res) => {
  await pool.query('DELETE FROM assets WHERE name = ?', [req.params.name]);
  res.json({ ok: true });
}));
app.get('/icons/:file', wrap(async (req, res, next) => {
  const name = req.params.file.replace(/\.[a-z]+$/i, '');
  if (!MSG_APPS.includes(name)) return next();
  const [rows] = await pool.query('SELECT mime, data FROM assets WHERE name = ?', [name]);
  if (!rows.length) return res.status(404).end();
  res.set({ 'Content-Type': rows[0].mime, 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff' });
  res.send(rows[0].data);
}));
// Deleting an account removes its routes, history and saved list. Its open deliveries go back to the company pool.
app.delete('/api/admin/users/:id', auth, adminOnly, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Account not found.' });
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account.' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[u]] = [await conn.query('SELECT id, email, is_admin, company_id FROM users WHERE id = ? FOR UPDATE', [id])];
    if (!u.length) { await conn.rollback(); return res.status(404).json({ error: 'Account not found.' }); }
    const user = u[0];
    if (user.is_admin) { await conn.rollback(); return res.status(400).json({ error: 'The admin account cannot be deleted.' }); }
    const [mine] = await conn.query("SELECT id FROM deliveries WHERE assigned_to = ? AND status = 'assigned' FOR UPDATE", [id]);
    for (const d of mine) {
      await conn.query('UPDATE run_stops SET cancelled_at = NOW(), eta_at = NULL WHERE delivery_id = ? AND delivered_at IS NULL AND cancelled_at IS NULL', [d.id]);
      await conn.query('DELETE FROM stops WHERE delivery_id = ?', [d.id]);
    }
    await conn.query("UPDATE deliveries SET assigned_to = NULL, status = 'pool', assigned_at = NULL WHERE assigned_to = ? AND status = 'assigned'", [id]);
    await conn.query('UPDATE deliveries SET created_by = NULL WHERE created_by = ?', [id]);
    await conn.query('UPDATE deliveries SET delivered_by = NULL WHERE delivered_by = ?', [id]);
    await conn.query('DELETE FROM company_invites WHERE email = ?', [user.email]);
    await conn.query('DELETE FROM users WHERE id = ?', [id]);
    if (user.company_id) {
      const [[left]] = [await conn.query('SELECT COUNT(*) AS n FROM users WHERE company_id = ?', [user.company_id])];
      if (!left[0].n) {
        await conn.query('DELETE FROM deliveries WHERE company_id = ?', [user.company_id]);
        await conn.query('DELETE FROM company_invites WHERE company_id = ?', [user.company_id]);
        await conn.query('DELETE FROM companies WHERE id = ?', [user.company_id]);
      }
    }
    await conn.commit();
    res.json({ ok: true });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));
app.put('/api/admin/timing', auth, adminOnly, wrap(async (req, res) => {
  for (const [field, key] of [['dropMinutes', 'drop_minutes'], ['startBufferMinutes', 'start_buffer_minutes']]) {
    if (req.body[field] === undefined) continue;
    const v = Number(req.body[field]);
    if (!Number.isInteger(v) || v < 0 || v > 30) return res.status(400).json({ error: 'Enter whole minutes from 0 to 30.' });
    await pool.query('INSERT INTO settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [key, String(v)]);
  }
  res.json(await getTiming());
}));
app.put('/api/admin/codes', auth, adminOnly, wrap(async (req, res) => {
  const out = {};
  for (const [field, key] of [['driver', 'driver_code'], ['dispatch', 'dispatch_code']]) {
    if (req.body[field] === undefined) continue;
    const v = str(req.body[field], 64);
    if (v.length < 6 || /\s/.test(v)) return res.status(400).json({ error: 'A code needs 6 to 64 characters with no spaces.' });
    out[key] = v;
  }
  if (out.driver_code && out.driver_code === (out.dispatch_code || (await getCodes()).dispatch)) {
    return res.status(400).json({ error: 'The driver and dispatch codes must be different.' });
  }
  if (out.dispatch_code && out.dispatch_code === (out.driver_code || (await getCodes()).driver)) {
    return res.status(400).json({ error: 'The driver and dispatch codes must be different.' });
  }
  for (const [k, v] of Object.entries(out)) await pool.query('INSERT INTO settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, v]);
  res.json({ ok: true });
}));

app.use('/api', require('./dispatch')({ pool, auth, wrap, str, cleanStop, crypto }));
app.use('/api', require('./dashboard')({ pool, auth, wrap }));

// ----- customer tracking (public: the long random link is the only key) -----
const trackLimiter = rateLimit({ windowMs: 60 * 1000, limit: 90, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment.' } });
const noIndex = (req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  next();
};
const TRACK_RE = /^[a-f0-9]{32}$/;
const DELIVERED_LINK_HOURS = 3, UNDELIVERED_LINK_HOURS = 24;

app.get('/t/:token', noIndex, (req, res) => {
  if (!TRACK_RE.test(req.params.token)) return res.status(404).type('text').send('Not found.');
  res.sendFile(path.join(__dirname, 'public', 'track.html'));
});

// Only a first name, a status and a time ever leave here: no address, phone number or other customers.
app.get('/api/track/:token', noIndex, trackLimiter, wrap(async (req, res) => {
  if (!TRACK_RE.test(req.params.token)) return res.status(404).json({ error: 'Not found.' });
  // The newest stop carrying this link wins, so a delivery that moved to another driver keeps the same page.
  const [rows] = await pool.query(
    `SELECT rs.run_id, rs.seq, rs.customer, rs.delivered_at, rs.eta_at, rs.cancelled_at, r.created_at,
            COALESCE(NULLIF(c.name, ''), us.company) AS company, d.status AS d_status, d.delivered_at AS d_delivered
       FROM run_stops rs JOIN runs r ON r.id = rs.run_id
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN companies c ON c.id = u.company_id
       LEFT JOIN user_state us ON us.user_id = r.user_id
       LEFT JOIN deliveries d ON d.id = rs.delivery_id
      WHERE rs.track_token = ? ORDER BY rs.id DESC LIMIT 1`, [req.params.token]);
  if (!rows.length) return res.status(404).json({ error: 'Not found.' });
  const t = rows[0], now = Date.now();
  const deliveredAt = t.delivered_at || t.d_delivered || null;
  const cancelled = t.d_status === 'cancelled';
  const away = !deliveredAt && !!t.cancelled_at;          // pulled off a driver, waiting for the next one
  const base = deliveredAt || (away ? t.cancelled_at : t.created_at);
  const hours = deliveredAt ? DELIVERED_LINK_HOURS : UNDELIVERED_LINK_HOURS;
  if (now - new Date(base).getTime() > hours * 3600e3) return res.status(410).json({ error: 'expired' });
  let ahead = 0;
  if (!deliveredAt && !away && !cancelled) {
    const [[c]] = await pool.query(
      'SELECT COUNT(*) AS n FROM run_stops WHERE run_id = ? AND seq < ? AND delivered_at IS NULL AND cancelled_at IS NULL', [t.run_id, t.seq]);
    ahead = c.n;
  }
  res.json({
    company: t.company || '',
    firstName: String(t.customer || '').trim().split(/\s+/)[0] || '',
    state: deliveredAt ? 'delivered' : cancelled ? 'cancelled' : away ? 'preparing' : ahead === 0 ? 'ontheway' : ahead === 1 ? 'next' : 'preparing',
    ahead: away ? null : ahead,
    etaAt: deliveredAt || away || cancelled || !t.eta_at ? null : toIso(t.eta_at),
    etaFrom: deliveredAt || away || cancelled || !t.eta_at ? null : toIso(etaWindow(new Date(t.eta_at).getTime(), ahead)[0]),
    etaTo: deliveredAt || away || cancelled || !t.eta_at ? null : toIso(etaWindow(new Date(t.eta_at).getTime(), ahead)[1]),
    deliveredAt: toIso(deliveredAt),
    now: new Date(now).toISOString(),
  });
}));

// ----- static front end -----
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
// Pages and scripts are always re-checked, so a new deploy shows up on the next visit (not up to an hour later).
app.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html', maxAge: isProd ? '1h' : 0,
  setHeaders: (res, file) => { if (/\.(html|js)$/.test(file)) res.set('Cache-Control', 'no-cache'); },
}));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.status || 500;
  if (status >= 500 && !err.status) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Something went wrong on the server.' : err.message });
});

module.exports = { app, pool, initSchema };

// Hostinger needs listen() to be called straight away at startup (within ~3 seconds), so no guard and no waiting on the DB.
if (!process.env.NO_LISTEN) {
  app.listen(Number(PORT), () => console.log('Listening on ' + PORT));
  ensureSchema().catch(() => {});
}
