import express from 'express';
import path from 'path';
import crypto from 'crypto';
import pg from 'pg';
import { fileURLToPath } from 'url';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const GUIDE_VIDEO_URL = process.env.GUIDE_VIDEO_URL || '';
const DATABASE_URL = process.env.DATABASE_URL || '';

const UPSTREAM_API_BASE = (process.env.UPSTREAM_API_BASE || '').replace(/\/+$/, '');
const UPSTREAM_API_KEY = process.env.UPSTREAM_API_KEY || '';
const UPSTREAM_NOTES_PATH = process.env.UPSTREAM_NOTES_PATH || '/accounts/{username}/notes';
const UPSTREAM_VAULT_PATH = process.env.UPSTREAM_VAULT_PATH || '/accounts/{username}/notes/vault';
const UPSTREAM_VAULT_DELETE_PATH = process.env.UPSTREAM_VAULT_DELETE_PATH || '';
const UPSTREAM_PIN_PATH = process.env.UPSTREAM_PIN_PATH || '/accounts/{username}/pinned-note';
const UPSTREAM_PIN_DELETE_PATH = process.env.UPSTREAM_PIN_DELETE_PATH || '';
const UPSTREAM_WALLET_PATH = process.env.UPSTREAM_WALLET_PATH || '';

const BANK_CONFIG = {
  bank_id: process.env.BANK_ID || 'MB',
  bank_account: process.env.BANK_ACCOUNT || '0000000000',
  bank_owner: process.env.BANK_OWNER || 'LOCKET GOLD STUDIO'
};

const PLANS = {
  '1y': { id: '1y', name: 'Locket Gold 1 Năm', amount: 39000 },
  vv: { id: 'vv', name: 'Locket Gold Vĩnh Viễn', amount: 79000 }
};

const BONUS_APP_KEYS = ['youtube', 'spotify', 'soundcloud', 'wink', 'duolingo'];

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false }
    })
  : null;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pins (
      username TEXT PRIMARY KEY,
      pin TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_orders (
      session_id TEXT PRIMARY KEY,
      payload JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      order_code TEXT PRIMARY KEY,
      payload JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accounts (
      username TEXT PRIMARY KEY,
      dns_token TEXT NOT NULL,
      pinned_note JSONB,
      bonus_apps JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      text TEXT NOT NULL,
      theme TEXT NOT NULL DEFAULT 'random',
      theme_name TEXT NOT NULL DEFAULT 'Random',
      snow BOOLEAN NOT NULL DEFAULT FALSE,
      kind TEXT NOT NULL DEFAULT 'vault',
      source TEXT NOT NULL DEFAULT 'web',
      created_at BIGINT NOT NULL
    );
    ALTER TABLE notes ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'vault';
    CREATE INDEX IF NOT EXISTS idx_notes_username_created ON notes (username, created_at DESC);

    CREATE TABLE IF NOT EXISTS photobooth_frames (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      name TEXT NOT NULL,
      slot_count INT NOT NULL DEFAULT 2,
      image_data TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'file',
      created_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pb_frames_user ON photobooth_frames (username, created_at DESC);
  `);
}

function normalizeUser(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?locket\.cam\//i, '')
    .replace(/^@+/, '')
    .split(/[/?#]/)[0]
    .toLowerCase();
}

function isAdminRequest(req) {
  return Boolean(req.headers['x-admin-pass'] && req.headers['x-admin-pass'] === ADMIN_PASS);
}

async function getPin(username) {
  if (!pool) return null;
  const r = await pool.query('SELECT pin FROM pins WHERE username = $1', [username]);
  return r.rows[0]?.pin || null;
}

async function setPin(username, pin) {
  if (!pool) return;
  await pool.query(
    `INSERT INTO pins (username, pin) VALUES ($1, $2)
     ON CONFLICT (username) DO UPDATE SET pin = EXCLUDED.pin`,
    [username, String(pin)]
  );
}

async function ensureAccount(username) {
  const defaultApps = Object.fromEntries(BONUS_APP_KEYS.map((k) => [k, { enabled: true }]));
  const dnsToken = crypto.randomBytes(6).toString('hex');
  if (!pool) return { username, dns_token: dnsToken, pinned_note: null, bonus_apps: defaultApps };

  await pool.query(
    `INSERT INTO accounts (username, dns_token, pinned_note, bonus_apps)
     VALUES ($1, $2, NULL, $3::jsonb)
     ON CONFLICT (username) DO NOTHING`,
    [username, dnsToken, JSON.stringify(defaultApps)]
  );
  const r = await pool.query('SELECT * FROM accounts WHERE username = $1', [username]);
  return r.rows[0];
}

async function authorizeAccount(req, res, username) {
  if (isAdminRequest(req)) return true;
  const expectedPin = await getPin(username);
  const providedPin = String(req.headers['x-user-pin'] || '').trim();
  if (!expectedPin) {
    if (UPSTREAM_API_BASE) {
      res.status(401).json({ error: 'Tài khoản chưa được cấp mã PIN.' });
      return false;
    }
    return true;
  }
  if (!providedPin || providedPin !== String(expectedPin)) {
    res.status(401).json({ error: 'Mã PIN không đúng.' });
    return false;
  }
  return true;
}

function buildUpstreamUrl(template, username, extra = {}) {
  let replaced = template.replace('{username}', encodeURIComponent(username));
  if (extra.noteId !== undefined) {
    replaced = replaced.replace('{noteId}', encodeURIComponent(extra.noteId));
  }
  return `${UPSTREAM_API_BASE}${replaced.startsWith('/') ? '' : '/'}${replaced}`;
}

async function fetchUpstreamJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(UPSTREAM_API_KEY ? { Authorization: `Bearer ${UPSTREAM_API_KEY}` } : {}),
        ...(options.headers || {})
      }
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return { ok: res.ok, status: res.status, data, rawText: text };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUpstreamWallet() {
  if (!UPSTREAM_API_BASE) {
    return { wallet: null, error: 'Thiếu UPSTREAM_API_BASE', endpoint: '' };
  }
  const candidates = [
    UPSTREAM_WALLET_PATH,
    '/me',
    '/wallet',
    '/balance',
    '/account/balance',
    '/user/balance'
  ].filter(Boolean);

  let lastErr = 'Không tìm thấy endpoint ví trên upstream';
  let lastEp = '';

  for (const tpl of candidates) {
    const url = `${UPSTREAM_API_BASE}${tpl.startsWith('/') ? '' : '/'}${tpl}`;
    lastEp = url;
    try {
      const up = await fetchUpstreamJson(url, { method: 'GET' });
      if (up.ok) {
        return { wallet: up.data, error: null, endpoint: url };
      }
      lastErr = `HTTP ${up.status}`;
      if (up.status !== 404 && up.status !== 405) break;
    } catch (err) {
      lastErr = err?.name === 'AbortError' ? 'Timeout' : err.message;
    }
  }
  return { wallet: null, error: lastErr, endpoint: lastEp };
}

async function postUpstreamVault(key, payload) {
  if (!UPSTREAM_API_BASE) return { ok: false, status: 0, error: 'Chưa cấu hình UPSTREAM_API_BASE' };
  const candidates = [
    UPSTREAM_VAULT_PATH,
    UPSTREAM_NOTES_PATH,
    '/accounts/{username}/vault-notes',
    '/accounts/{username}/custom-notes'
  ].filter(Boolean);

  let lastStatus = 502;
  let lastText = '';
  for (const tpl of candidates) {
    const url = buildUpstreamUrl(tpl, key);
    try {
      const up = await fetchUpstreamJson(url, { method: 'POST', body: JSON.stringify(payload) });
      if (up.ok) return { ok: true, status: up.status, url, data: up.data };
      lastStatus = up.status;
      lastText = up.rawText || '';
      if (up.status !== 404 && up.status !== 405) break;
    } catch (err) {
      return { ok: false, status: 502, error: err.message };
    }
  }
  return { ok: false, status: lastStatus, error: `HTTP ${lastStatus}${lastText ? `: ${lastText.slice(0, 80)}` : ''}` };
}

async function deleteUpstreamVault(key, noteId, noteText = '') {
  if (!UPSTREAM_API_BASE) return { ok: false, status: 0, error: 'Chưa cấu hình UPSTREAM_API_BASE' };

  const candidates = [];
  if (UPSTREAM_VAULT_DELETE_PATH) {
    candidates.push({ method: 'DELETE', tpl: UPSTREAM_VAULT_DELETE_PATH, body: null });
  }
  candidates.push(
    { method: 'DELETE', tpl: `${UPSTREAM_VAULT_PATH.replace(/\/+$/, '')}/{noteId}`, body: null },
    { method: 'DELETE', tpl: `${UPSTREAM_NOTES_PATH.replace(/\/+$/, '')}/{noteId}`, body: null },
    { method: 'DELETE', tpl: `${UPSTREAM_VAULT_PATH.replace(/\/+$/, '')}?id=${encodeURIComponent(noteId)}`, body: null },
    { method: 'POST', tpl: `${UPSTREAM_VAULT_PATH.replace(/\/+$/, '')}/delete`, body: { id: noteId, text: noteText } },
    { method: 'POST', tpl: `${UPSTREAM_NOTES_PATH.replace(/\/+$/, '')}/delete`, body: { id: noteId, text: noteText } }
  );

  let lastStatus = 502;
  let lastText = '';
  for (const c of candidates) {
    const url = buildUpstreamUrl(c.tpl, key, { noteId });
    try {
      const up = await fetchUpstreamJson(url, {
        method: c.method,
        ...(c.body ? { body: JSON.stringify(c.body) } : {})
      });
      if (up.ok) return { ok: true, status: up.status, url };
      lastStatus = up.status;
      lastText = up.rawText || '';
      if (up.status !== 404 && up.status !== 405) break;
    } catch (err) {
      return { ok: false, status: 502, error: err.message };
    }
  }
  return { ok: false, status: lastStatus, error: `HTTP ${lastStatus}${lastText ? `: ${lastText.slice(0, 80)}` : ''}` };
}

async function deleteUpstreamPinned(key) {
  if (!UPSTREAM_API_BASE) return { ok: false, status: 0, error: 'Chưa cấu hình UPSTREAM_API_BASE' };

  const candidates = [];
  if (UPSTREAM_PIN_DELETE_PATH) {
    candidates.push({ method: 'DELETE', tpl: UPSTREAM_PIN_DELETE_PATH });
  }
  candidates.push(
    { method: 'DELETE', tpl: UPSTREAM_PIN_PATH },
    { method: 'DELETE', tpl: '/accounts/{username}/pin' },
    { method: 'DELETE', tpl: '/accounts/{username}/notes/pin' },
    { method: 'POST', tpl: `${UPSTREAM_PIN_PATH.replace(/\/+$/, '')}/delete` },
    { method: 'POST', tpl: '/accounts/{username}/unpin' }
  );

  let lastStatus = 502;
  let lastText = '';
  for (const c of candidates) {
    const url = buildUpstreamUrl(c.tpl, key);
    try {
      const up = await fetchUpstreamJson(url, { method: c.method });
      if (up.ok) return { ok: true, url, status: up.status };
      lastStatus = up.status;
      lastText = up.rawText || '';
      if (up.status !== 404 && up.status !== 405) break;
    } catch (err) {
      return { ok: false, status: 502, error: err.message };
    }
  }
  return { ok: false, status: lastStatus, error: `HTTP ${lastStatus}${lastText ? `: ${lastText.slice(0, 80)}` : ''}` };
}

async function postUpstreamPinned(key, body) {
  const candidates = [
    UPSTREAM_PIN_PATH,
    '/accounts/{username}/pin',
    '/accounts/{username}/notes/pin',
    '/accounts/{username}/notes'
  ];
  let lastStatus = 502;
  let lastText = '';

  for (const tpl of candidates) {
    const url = buildUpstreamUrl(tpl, key);
    const payload = tpl.endsWith('/notes') ? { ...body, pinned: true, kind: 'pinned' } : body;
    try {
      const up = await fetchUpstreamJson(url, { method: 'POST', body: JSON.stringify(payload) });
      if (up.ok) return { ok: true, url, status: up.status, text: up.rawText || '' };
      lastStatus = up.status;
      lastText = up.rawText || '';
      if (up.status !== 404 && up.status !== 405) break;
    } catch (err) {
      return { ok: false, status: 502, text: err.message };
    }
  }
  return { ok: false, status: lastStatus, text: lastText };
}

function extractUpstreamList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  const out = [];
  if (raw.pinned_note && typeof raw.pinned_note === 'object') {
    out.push({ ...raw.pinned_note, kind: 'pinned' });
  }
  for (const k of ['notes', 'items', 'vault', 'custom_notes']) {
    if (Array.isArray(raw[k])) out.push(...raw[k]);
  }
  if (out.length > 0) return out;
  if (raw.data && typeof raw.data === 'object') return extractUpstreamList(raw.data);
  return [];
}

function normalizeUpstreamNotes(raw, username = '') {
  const arr = extractUpstreamList(raw);
  return arr
    .slice(0, 20)
    .map((item, i) => {
      if (typeof item === 'string') {
        return {
          id: `bot_${i}_${Buffer.from(item).toString('base64').slice(0, 10)}`,
          text: item,
          theme: 'random',
          theme_name: 'Random',
          snow: false,
          kind: 'vault',
          source: 'bot',
          created_at: Date.now() - i
        };
      }
      const isPinned = Boolean(item.pinned || item.is_pinned || item.kind === 'pinned' || item.type === 'pinned');
      return {
        id: String(item.id ?? item._id ?? item.uuid ?? (isPinned ? `pin_${username}` : `bot_${i}`)),
        text: String(item.text ?? item.content ?? item.note ?? '').trim(),
        theme: String(item.theme ?? 'random'),
        theme_name: String(item.themeName ?? item.theme_name ?? item.theme ?? 'Random'),
        snow: Boolean(item.snow),
        kind: isPinned ? 'pinned' : 'vault',
        source: 'bot',
        created_at: Number(item.created_at ?? item.createdAt ?? Date.now() - i)
      };
    })
    .filter((n) => n.text);
}

async function mergeAndPersistNotes(username, upstreamItems = null) {
  if (!pool) return upstreamItems || [];

  await ensureAccount(username);
  const dbRes = await pool.query(
    `SELECT * FROM notes WHERE username = $1 ORDER BY (kind = 'pinned') DESC, created_at DESC LIMIT 20`,
    [username]
  );
  const dbNotes = dbRes.rows;

  let merged = dbNotes;
  if (Array.isArray(upstreamItems)) {
    const byKey = new Map();
    for (const n of upstreamItems) {
      const k = n.kind === 'pinned' ? '__pinned__' : `${n.kind}:${n.text}`;
      byKey.set(k, n);
    }
    for (const n of dbNotes) {
      const k = n.kind === 'pinned' ? '__pinned__' : `${n.kind}:${n.text}`;
      if (!byKey.has(k)) byKey.set(k, n);
    }
    merged = Array.from(byKey.values())
      .sort((a, b) => (b.kind === 'pinned') - (a.kind === 'pinned') || Number(b.created_at) - Number(a.created_at))
      .slice(0, 20);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM notes WHERE username = $1', [username]);
    for (const n of merged.slice(0, 20)) {
      await client.query(
        `INSERT INTO notes (id, username, text, theme, theme_name, snow, kind, source, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          n.id,
          username,
          n.text,
          n.theme || 'random',
          n.theme_name || n.themeName || 'Random',
          Boolean(n.snow),
          n.kind === 'pinned' ? 'pinned' : 'vault',
          n.source || 'web',
          Number(n.created_at || Date.now())
        ]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }

  return merged.slice(0, 20);
}

function buildDnsPayload(req, acc) {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  return {
    token: acc.dns_token,
    mobileconfig_url: `${baseUrl}/api/dns/${encodeURIComponent(acc.username)}/${acc.dns_token}.mobileconfig`
  };
}

app.get('/api/config', (req, res) => {
  res.json({ guide_video_url: GUIDE_VIDEO_URL, db_enabled: Boolean(pool), sync_enabled: Boolean(UPSTREAM_API_BASE) });
});

app.get('/api/lookup', async (req, res) => {
  const key = normalizeUser(req.query.input);
  if (!key) return res.status(400).json({ error: 'Thiếu username hoặc link Locket.' });
  await ensureAccount(key);
  const pin = await getPin(key);
  res.json({ ok: true, username: key, pin_required: Boolean(pin) });
});

app.post('/api/trial/activate', async (req, res) => {
  const key = normalizeUser(req.body?.username);
  if (!key) return res.status(400).json({ error: 'Thiếu username.' });
  const acc = await ensureAccount(key);
  const pin = (await getPin(key)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(key, pin);
  const orderCode = `TRIAL-${crypto.randomInt(100000, 999999)}`;
  if (pool) {
    await pool.query('INSERT INTO orders (order_code, payload) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [
      orderCode,
      JSON.stringify({ order_code: orderCode, username: key, plan_id: 'trial', pin, created_at: Date.now() })
    ]);
  }
  res.json({ ok: true, order_code: orderCode, username: key, pin, guide_video_url: GUIDE_VIDEO_URL, dns: buildDnsPayload(req, acc) });
});

app.post('/api/checkout/qr', async (req, res) => {
  const key = normalizeUser(req.body?.username);
  const plan = PLANS[req.body?.plan_id];
  if (!key || !plan) return res.status(400).json({ error: 'Username hoặc gói không hợp lệ.' });
  const sessionId = `QR_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const memo = `LCK ${key.slice(0, 12)} ${sessionId.slice(-4)}`;
  const qrUrl = `https://img.vietqr.io/image/${encodeURIComponent(BANK_CONFIG.bank_id)}-${encodeURIComponent(BANK_CONFIG.bank_account)}-compact2.png?amount=${plan.amount}&addInfo=${encodeURIComponent(memo)}&accountName=${encodeURIComponent(BANK_CONFIG.bank_owner)}`;
  const payload = { session_id: sessionId, username: key, plan_id: plan.id, plan_name: plan.name, amount: plan.amount, memo, status: 'pending', created_at: Date.now() };
  if (pool) {
    await pool.query('INSERT INTO pending_orders (session_id, payload) VALUES ($1, $2::jsonb)', [sessionId, JSON.stringify(payload)]);
  }
  res.json({ session_id: sessionId, qr_url: qrUrl, ...BANK_CONFIG, amount: plan.amount, memo });
});

app.post('/api/checkout/paid', async (req, res) => {
  const sessionId = String(req.body?.session_id || '');
  if (!pool) return res.status(503).json({ error: 'Chưa cấu hình DATABASE_URL.' });
  const r = await pool.query('SELECT payload FROM pending_orders WHERE session_id = $1', [sessionId]);
  const sess = r.rows[0]?.payload;
  if (!sess) return res.status(404).json({ error: 'Không tìm thấy phiên thanh toán.' });
  if (sess.status !== 'approved') {
    return res.status(202).json({ paid: false, message: 'Hệ thống đang kiểm tra đơn hàng, vui lòng liên hệ Admin.' });
  }
  const acc = await ensureAccount(sess.username);
  const pin = (await getPin(sess.username)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(sess.username, pin);
  res.json({ paid: true, order_code: sess.order_code, username: sess.username, pin, guide_video_url: GUIDE_VIDEO_URL, dns: buildDnsPayload(req, acc) });
});

app.post('/api/webhooks/bot-notes', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
  const key = normalizeUser(req.body?.username);
  if (!key) return res.status(400).json({ error: 'Thiếu username.' });
  await ensureAccount(key);
  const items = normalizeUpstreamNotes(req.body, key);
  const merged = await mergeAndPersistNotes(key, items);
  res.json({ ok: true, count: merged.length });
});

app.get('/api/accounts/:username/notes-debug', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  if (!UPSTREAM_API_BASE) {
    return res.json({ upstream_configured: false, message: 'Thiếu UPSTREAM_API_BASE trên Render' });
  }
  const url = buildUpstreamUrl(UPSTREAM_NOTES_PATH, key);
  try {
    const up = await fetchUpstreamJson(url, { method: 'GET' });
    return res.json({ upstream_configured: true, url, status: up.status, ok: up.ok, body: up.data });
  } catch (err) {
    return res.status(500).json({ upstream_configured: true, url, error: err.message });
  }
});

app.get('/api/accounts/:username/notes', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  await ensureAccount(key);

  if (UPSTREAM_API_BASE) {
    try {
      const up = await fetchUpstreamJson(buildUpstreamUrl(UPSTREAM_NOTES_PATH, key), { method: 'GET' });
      if (up?.ok) {
        const upItems = normalizeUpstreamNotes(up.data, key);
        const merged = await mergeAndPersistNotes(key, upItems);
        return res.json({ notes: merged, synced_from: 'upstream+db' });
      }
      const fallback = await mergeAndPersistNotes(key, null);
      return res.json({ notes: fallback, synced_from: 'db_fallback', upstream_status: up?.status || 502 });
    } catch {
      const fallback = await mergeAndPersistNotes(key, null);
      return res.json({ notes: fallback, synced_from: 'db_fallback' });
    }
  }

  const merged = await mergeAndPersistNotes(key, null);
  res.json({ notes: merged, synced_from: pool ? 'postgres' : 'memory' });
});

app.post('/api/accounts/:username/notes', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const text = String(req.body?.text || '').trim().slice(0, 46);
  if (!text) return res.status(400).json({ error: 'Nội dung note trống.' });
  await ensureAccount(key);

  const now = Date.now();
  const payload = {
    id: String(req.body?.id || crypto.randomBytes(6).toString('hex')),
    text,
    theme: String(req.body?.theme || 'random'),
    themeName: String(req.body?.themeName || req.body?.theme || 'Random'),
    snow: Boolean(req.body?.snow),
    kind: 'vault'
  };

  const upRes = await postUpstreamVault(key, payload);
  const upstreamOk = Boolean(upRes.ok);
  const upstreamError = upstreamOk ? undefined : (upRes.error || `HTTP ${upRes.status || 502}`);

  if (pool) {
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM notes WHERE username = $1 AND kind = 'vault'`,
      [key]
    );
    if (countRes.rows[0].cnt >= 20) return res.status(400).json({ error: 'Kho Note riêng đã đạt tối đa 20 note.' });

    await pool.query(
      `INSERT INTO notes (id, username, text, theme, theme_name, snow, kind, source, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'vault', 'web', $7)
       ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text, theme = EXCLUDED.theme, theme_name = EXCLUDED.theme_name, snow = EXCLUDED.snow`,
      [payload.id, key, payload.text, payload.theme, payload.themeName, payload.snow, now]
    );
  }

  const merged = await mergeAndPersistNotes(key, null);
  res.status(201).json({
    ok: true,
    upstream_synced: upstreamOk,
    upstream_error: upstreamError,
    notes: merged
  });
});

app.delete('/api/accounts/:username/notes/:noteId', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const noteId = String(req.params.noteId || '').trim();
  const isPinTarget = noteId === `pin_${key}` || noteId.startsWith('pin_') || noteId === '__pinned__';

  let noteText = '';
  if (pool && !isPinTarget) {
    const found = await pool.query('SELECT text FROM notes WHERE username = $1 AND id = $2 LIMIT 1', [key, noteId]);
    noteText = found.rows[0]?.text || '';
  }

  let upstreamOk = false;
  let upstreamError = '';

  if (UPSTREAM_API_BASE) {
    const upRes = isPinTarget
      ? await deleteUpstreamPinned(key)
      : await deleteUpstreamVault(key, noteId, noteText);
    upstreamOk = Boolean(upRes.ok);
    if (!upRes.ok) upstreamError = upRes.error || `HTTP ${upRes.status || 502}`;
  } else {
    upstreamError = 'Chưa cấu hình UPSTREAM_API_BASE';
  }

  if (pool) {
    if (isPinTarget) {
      await pool.query(
        `DELETE FROM notes WHERE username = $1 AND (id = $2 OR id LIKE 'pin_%' OR kind = 'pinned')`,
        [key, noteId]
      );
      await pool.query('UPDATE accounts SET pinned_note = NULL WHERE username = $1', [key]);
    } else {
      await pool.query('DELETE FROM notes WHERE username = $1 AND id = $2', [key, noteId]);
    }
  }

  const r = pool
    ? await pool.query(
        `SELECT * FROM notes WHERE username = $1 ORDER BY (kind = 'pinned') DESC, created_at DESC LIMIT 20`,
        [key]
      )
    : { rows: [] };

  res.json({
    ok: true,
    upstream_synced: upstreamOk,
    upstream_error: upstreamError || undefined,
    notes: r.rows
  });
});

app.post('/api/accounts/:username/pinned-note', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const text = String(req.body?.text || '').trim().slice(0, 46);
  if (!text) return res.status(400).json({ error: 'Nội dung ghi chú trống.' });
  const theme = String(req.body?.theme || 'random');
  const themeName = String(req.body?.themeName || theme);
  const snow = Boolean(req.body?.snow);

  let upstreamOk = false;
  let upstreamError = '';
  if (UPSTREAM_API_BASE) {
    const up = await postUpstreamPinned(key, { text, theme, themeName, snow, pinned: true, kind: 'pinned' });
    upstreamOk = up.ok;
    if (!up.ok) upstreamError = `HTTP ${up.status}${up.text ? `: ${up.text.slice(0, 80)}` : ''}`;
  } else {
    upstreamError = 'Chưa cấu hình UPSTREAM_API_BASE';
  }

  const now = Date.now();
  const pinned = { text, theme, themeName, snow, updated_at: now };
  if (pool) {
    await ensureAccount(key);
    await pool.query('UPDATE accounts SET pinned_note = $1::jsonb WHERE username = $2', [JSON.stringify(pinned), key]);
    await pool.query(`DELETE FROM notes WHERE username = $1 AND kind = 'pinned'`, [key]);
    await pool.query(
      `INSERT INTO notes (id, username, text, theme, theme_name, snow, kind, source, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pinned', 'web', $7)`,
      [`pin_${key}`, key, text, theme, themeName, snow, now]
    );
  }

  const merged = await mergeAndPersistNotes(key, null);
  res.json({ ok: true, upstream_synced: upstreamOk, upstream_error: upstreamError || undefined, pinned_note: pinned, notes: merged });
});

app.get('/api/accounts/:username/photobooth-frames', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  if (!pool) return res.json({ frames: [] });
  const r = await pool.query(
    `SELECT id, username, name, slot_count, image_data, source, created_at
     FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 30`,
    [key]
  );
  res.json({ frames: r.rows });
});

app.post('/api/accounts/:username/photobooth-frames', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const name = String(req.body?.name || 'Khung ảnh custom').trim().slice(0, 32) || 'Khung ảnh custom';
  const slotCount = [1, 2, 3, 4].includes(Number(req.body?.slot_count)) ? Number(req.body?.slot_count) : 2;
  const imageData = String(req.body?.image_data || '');
  const source = req.body?.source === 'drive' ? 'drive' : 'file';
  if (!imageData.startsWith('data:image/') && !/^https?:\/\//i.test(imageData)) {
    return res.status(400).json({ error: 'Thiếu dữ liệu ảnh PNG hợp lệ.' });
  }
  const id = String(req.body?.id || `pb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
  const createdAt = Date.now();
  if (pool) {
    await pool.query(
      `INSERT INTO photobooth_frames (id, username, name, slot_count, image_data, source, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, key, name, slotCount, imageData, source, createdAt]
    );
  }
  const r = pool
    ? await pool.query(
        `SELECT id, username, name, slot_count, image_data, source, created_at
         FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 30`,
        [key]
      )
    : { rows: [{ id, username: key, name, slot_count: slotCount, image_data: imageData, source, created_at: createdAt }] };
  res.status(201).json({ ok: true, id, frames: r.rows });
});

app.delete('/api/accounts/:username/photobooth-frames/:frameId', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const frameId = String(req.params.frameId || '');
  if (pool) {
    await pool.query('DELETE FROM photobooth_frames WHERE username = $1 AND id = $2', [key, frameId]);
  }
  const r = pool
    ? await pool.query(
        `SELECT id, username, name, slot_count, image_data, source, created_at
         FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 30`,
        [key]
      )
    : { rows: [] };
  res.json({ ok: true, frames: r.rows });
});

app.get('/api/dns/:username/:token.mobileconfig', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!pool) return res.status(404).send('DNS profile not found');
  const r = await pool.query('SELECT * FROM accounts WHERE username = $1', [key]);
  const acc = r.rows[0];
  if (!acc || acc.dns_token !== req.params.token) return res.status(404).send('DNS profile not found');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>PayloadDisplayName</key><string>Locket Gold DNS - ${acc.username}</string><key>PayloadIdentifier</key><string>com.locketgold.dns.${acc.username}</string><key>PayloadType</key><string>Configuration</string><key>PayloadUUID</key><string>${crypto.randomUUID().toUpperCase()}</string><key>PayloadVersion</key><integer>1</integer></dict></plist>`;
  res.setHeader('Content-Type', 'application/x-apple-aspen-config');
  res.setHeader('Content-Disposition', `attachment; filename="${acc.username}-dns.mobileconfig"`);
  res.send(xml);
});

app.get('/api/accounts/:username/dns', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const acc = await ensureAccount(key);
  res.json(buildDnsPayload(req, acc));
});

app.post('/api/accounts/:username/dns/rotate', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const token = crypto.randomBytes(6).toString('hex');
  if (pool) {
    await ensureAccount(key);
    await pool.query('UPDATE accounts SET dns_token = $1 WHERE username = $2', [token, key]);
  }
  res.json(buildDnsPayload(req, { username: key, dns_token: token }));
});

app.get('/api/accounts/:username/bonus-apps', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const acc = await ensureAccount(key);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ apps: acc.bonus_apps });
});

app.put('/api/accounts/:username/bonus-apps/:app', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const appKey = String(req.params.app || '').toLowerCase();
  if (!BONUS_APP_KEYS.includes(appKey)) return res.status(400).json({ error: 'App không hợp lệ.' });
  const acc = await ensureAccount(key);
  const nextApps = { ...(acc.bonus_apps || {}), [appKey]: { enabled: Boolean(req.body?.enabled) } };
  if (pool) await pool.query('UPDATE accounts SET bonus_apps = $1::jsonb WHERE username = $2', [JSON.stringify(nextApps), key]);
  res.json({ ok: true, app: appKey, enabled: Boolean(req.body?.enabled), apps: nextApps });
});

app.use('/api/admin', (req, res, next) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

app.get('/api/admin/me', async (req, res) => {
  const walletInfo = await fetchUpstreamWallet();
  if (!pool) {
    return res.json({
      ok: true,
      db: false,
      sync: Boolean(UPSTREAM_API_BASE),
      upstream_wallet: walletInfo.wallet,
      upstream_error: walletInfo.error,
      upstream_endpoint: walletInfo.endpoint
    });
  }

  const [p, pe, o, n, f] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS c FROM pins'),
    pool.query('SELECT COUNT(*)::int AS c FROM pending_orders'),
    pool.query('SELECT COUNT(*)::int AS c FROM orders'),
    pool.query('SELECT COUNT(*)::int AS c FROM notes'),
    pool.query('SELECT COUNT(*)::int AS c FROM photobooth_frames')
  ]);
  res.json({
    ok: true,
    db: true,
    sync: Boolean(UPSTREAM_API_BASE),
    pins: p.rows[0].c,
    pending: pe.rows[0].c,
    orders: o.rows[0].c,
    notes: n.rows[0].c,
    photobooth_frames: f.rows[0].c,
    upstream_wallet: walletInfo.wallet,
    upstream_error: walletInfo.error,
    upstream_endpoint: walletInfo.endpoint
  });
});

app.get('/api/admin/pending', async (req, res) => {
  if (!pool) return res.json({});
  const r = await pool.query('SELECT session_id, payload FROM pending_orders');
  res.json(Object.fromEntries(r.rows.map((row) => [row.session_id, row.payload])));
});

app.post('/api/admin/pending/:sessionId/approve', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Chưa cấu hình DATABASE_URL.' });
  const sessionId = String(req.params.sessionId || '');
  const r = await pool.query('SELECT payload FROM pending_orders WHERE session_id = $1', [sessionId]);
  const sess = r.rows[0]?.payload;
  if (!sess) return res.status(404).json({ error: 'Không tìm thấy phiên.' });
  const pin = (await getPin(sess.username)) || String(Math.floor(1000 + Math.random() * 9000));
  const orderCode = `ORD-${crypto.randomInt(100000, 999999)}`;
  await setPin(sess.username, pin);
  sess.status = 'approved';
  sess.order_code = orderCode;
  sess.pin = pin;
  await pool.query('UPDATE pending_orders SET payload = $1::jsonb WHERE session_id = $2', [JSON.stringify(sess), sessionId]);
  await pool.query('INSERT INTO orders (order_code, payload) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [
    orderCode,
    JSON.stringify({ order_code: orderCode, username: sess.username, plan_id: sess.plan_id, pin, created_at: Date.now() })
  ]);
  await ensureAccount(sess.username);
  res.json({ ok: true, order_code: orderCode, pin });
});

app.post('/api/trials', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
  const key = normalizeUser(req.body?.username);
  if (!key) return res.status(400).json({ error: 'Thiếu username.' });
  const pin = (await getPin(key)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(key, pin);
  await ensureAccount(key);
  res.json({ ok: true, username: key, pin });
});

app.post('/api/orders', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
  const key = normalizeUser(req.body?.username);
  if (!key) return res.status(400).json({ error: 'Thiếu username.' });
  const pin = (await getPin(key)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(key, pin);
  const orderCode = `ORD-${crypto.randomInt(100000, 999999)}`;
  if (pool) {
    await pool.query('INSERT INTO orders (order_code, payload) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [
      orderCode,
      JSON.stringify({ order_code: orderCode, username: key, plan_id: req.body?.plan_id || '1y', pin, created_at: Date.now() })
    ]);
  }
  await ensureAccount(key);
  res.json({ ok: true, order_code: orderCode, username: key, pin });
});

app.get('/api/admin/pins', async (req, res) => {
  if (!pool) return res.json({});
  const r = await pool.query('SELECT username, pin FROM pins');
  res.json(Object.fromEntries(r.rows.map((row) => [row.username, row.pin])));
});

app.post('/api/admin/pins', async (req, res) => {
  const key = normalizeUser(req.body?.username);
  const pin = String(req.body?.pin || '').trim();
  if (!key || !pin) return res.status(400).json({ error: 'Thiếu username hoặc PIN.' });
  await setPin(key, pin);
  await ensureAccount(key);
  res.json({ ok: true, username: key, pin });
});

app.delete('/api/admin/pins/:username', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (pool) await pool.query('DELETE FROM pins WHERE username = $1', [key]);
  res.json({ ok: true });
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`)))
  .catch((err) => {
    console.error('DB init failed:', err);
    process.exit(1);
  });
