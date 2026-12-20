import express from 'express';
import path from 'path';
import crypto from 'crypto';
import pg from 'pg';
import { fileURLToPath } from 'url';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

app.set('trust proxy', 1);
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const GUIDE_VIDEO_URL = process.env.GUIDE_VIDEO_URL || '';
const DATABASE_URL = process.env.DATABASE_URL || '';

// Chuẩn API v1.4 + endpoint DNS của bot gốc
const UPSTREAM_API_BASE = (process.env.UPSTREAM_API_BASE || 'https://caidat.xyz/api/v1').replace(/\/+$/, '');
const UPSTREAM_API_KEY = process.env.UPSTREAM_API_KEY || '';
const UPSTREAM_NOTES_PATH = process.env.UPSTREAM_NOTES_PATH || '/accounts/{username}/notes';
const UPSTREAM_VAULT_PATH = process.env.UPSTREAM_VAULT_PATH || '/accounts/{username}/notes';
const UPSTREAM_VAULT_DELETE_PATH = process.env.UPSTREAM_VAULT_DELETE_PATH || '/accounts/{username}/notes/{noteId}';
const UPSTREAM_PIN_PATH = process.env.UPSTREAM_PIN_PATH || '/accounts/{username}/pinned-note';
const UPSTREAM_PIN_DELETE_PATH = process.env.UPSTREAM_PIN_DELETE_PATH || '/accounts/{username}/pinned-note';
const UPSTREAM_WALLET_PATH = process.env.UPSTREAM_WALLET_PATH || '/me';
const UPSTREAM_FRAMES_PATH = process.env.UPSTREAM_FRAMES_PATH || '/accounts/{username}/frames';
const UPSTREAM_BONUS_APPS_PATH = process.env.UPSTREAM_BONUS_APPS_PATH || '/accounts/{username}/bonus-apps';
const UPSTREAM_DNS_PATH = process.env.UPSTREAM_DNS_PATH || '/accounts/{username}/dns';
const UPSTREAM_DNS_ROTATE_PATH = process.env.UPSTREAM_DNS_ROTATE_PATH || '/accounts/{username}/dns/rotate';

const BANK_CONFIG = {
  bank_id: process.env.BANK_ID || 'MB',
  bank_account: process.env.BANK_ACCOUNT || '0000000000',
  bank_owner: process.env.BANK_OWNER || 'LOCKET GOLD STUDIO'
};
const PLANS = {
  '1y': { id: '1y', name: 'Locket Gold 1 Năm', amount: 49000 },
  vv: { id: 'vv', name: 'Locket Gold Vĩnh Viễn', amount: 89000 }
};
const BONUS_APP_KEYS = ['youtube', 'spotify', 'soundcloud', 'meitu', 'wink', 'duolingo'];
const MAX_FRAMES_PER_SLOT = 10;

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false }
    })
  : null;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pins (username TEXT PRIMARY KEY, pin TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pending_orders (session_id TEXT PRIMARY KEY, payload JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS orders (order_code TEXT PRIMARY KEY, payload JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS accounts (
      username TEXT PRIMARY KEY, dns_token TEXT NOT NULL, pinned_note JSONB, bonus_apps JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, text TEXT NOT NULL,
      theme TEXT NOT NULL DEFAULT 'random', theme_name TEXT NOT NULL DEFAULT 'Random',
      snow BOOLEAN NOT NULL DEFAULT FALSE, kind TEXT NOT NULL DEFAULT 'vault',
      source TEXT NOT NULL DEFAULT 'web', created_at BIGINT NOT NULL
    );
    ALTER TABLE notes ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'vault';
    CREATE INDEX IF NOT EXISTS idx_notes_username_created ON notes (username, created_at DESC);
    CREATE TABLE IF NOT EXISTS photobooth_frames (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, name TEXT NOT NULL,
      slot_count INT NOT NULL DEFAULT 2, image_data TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'file', created_at BIGINT NOT NULL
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

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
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
    `INSERT INTO pins (username, pin) VALUES ($1, $2) ON CONFLICT (username) DO UPDATE SET pin = EXCLUDED.pin`,
    [username, String(pin)]
  );
}

function defaultBonusAppsMap() {
  return Object.fromEntries(BONUS_APP_KEYS.map((k) => [k, { enabled: true }]));
}

async function ensureAccount(username) {
  const defaultApps = defaultBonusAppsMap();
  const dnsToken = crypto.randomBytes(6).toString('hex');
  if (!pool) return { username, dns_token: dnsToken, pinned_note: null, bonus_apps: defaultApps };
  await pool.query(
    `INSERT INTO accounts (username, dns_token, pinned_note, bonus_apps)
     VALUES ($1, $2, NULL, $3::jsonb) ON CONFLICT (username) DO NOTHING`,
    [username, dnsToken, JSON.stringify(defaultApps)]
  );
  const r = await pool.query('SELECT * FROM accounts WHERE username = $1', [username]);
  const acc = r.rows[0];
  if (!acc.dns_token) {
    await pool.query('UPDATE accounts SET dns_token = $1 WHERE username = $2', [dnsToken, username]);
    acc.dns_token = dnsToken;
  }
  acc.bonus_apps = { ...defaultApps, ...(acc.bonus_apps || {}) };
  return acc;
}

async function authorizeAccount(req, res, username) {
  if (isAdminRequest(req)) return true;
  const providedPin = String(req.headers['x-user-pin'] || '').trim();
  if (!providedPin) {
    res.status(401).json({ error: 'Vui lòng nhập mã PIN để truy cập tài khoản.' });
    return false;
  }
  const expectedPin = await getPin(username);
  if (!expectedPin) {
    res.status(401).json({ error: 'Tài khoản chưa được cấp mã PIN.' });
    return false;
  }
  if (providedPin !== String(expectedPin)) {
    res.status(401).json({ error: 'Mã PIN không đúng.' });
    return false;
  }
  return true;
}

function buildUpstreamUrl(template, username, extra = {}) {
  let replaced = template.replace('{username}', encodeURIComponent(username));
  if (extra.noteId !== undefined) replaced = replaced.replace('{noteId}', encodeURIComponent(extra.noteId));
  if (extra.frameId !== undefined) replaced = replaced.replace('{frameId}', encodeURIComponent(extra.frameId));
  if (extra.app !== undefined) replaced = replaced.replace('{app}', encodeURIComponent(extra.app));
  return `${UPSTREAM_API_BASE}${replaced.startsWith('/') ? '' : '/'}${replaced}`;
}

async function fetchUpstreamRaw(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        ...(UPSTREAM_API_KEY ? { Authorization: `Bearer ${UPSTREAM_API_KEY}` } : {}),
        ...(options.headers || {})
      }
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, contentType: res.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUpstreamJson(url, options = {}) {
  const raw = await fetchUpstreamRaw(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  let data = null;
  try { data = JSON.parse(raw.text); } catch { data = { raw: raw.text }; }
  return { ok: raw.ok, status: raw.status, data, rawText: raw.text };
}

function buildBotMobileConfigXml(username, dohUrl) {
  const safeUser = escapeXml(username);
  const safeDoh = escapeXml(dohUrl);
  const outerUuid = crypto.randomUUID().toUpperCase();
  const dnsUuid = crypto.randomUUID().toUpperCase();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>DNSSettings</key>
      <dict>
        <key>DNSProtocol</key>
        <string>HTTPS</string>
        <key>ServerURL</key>
        <string>${safeDoh}</string>
      </dict>
      <key>PayloadDescription</key>
      <string>Ho so DNS tu bot cho ${safeUser}</string>
      <key>PayloadDisplayName</key>
      <string>Locket Bot DNS (${safeUser})</string>
      <key>PayloadIdentifier</key>
      <string>com.locketbot.dns.${safeUser}.settings</string>
      <key>PayloadType</key>
      <string>com.apple.dnsSettings.managed</string>
      <key>PayloadUUID</key>
      <string>${dnsUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Ho so DNS cap boi bot cho ${safeUser}</string>
  <key>PayloadDisplayName</key>
  <string>Locket Bot DNS - ${safeUser}</string>
  <key>PayloadIdentifier</key>
  <string>com.locketbot.dns.${safeUser}</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${outerUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>`;
}

async function fetchUpstreamDnsProfile(username, rotate = false) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) {
    return { ok: false, error: 'Thiếu UPSTREAM_API_BASE hoặc UPSTREAM_API_KEY trên Render.' };
  }
  const tpl = rotate ? UPSTREAM_DNS_ROTATE_PATH : UPSTREAM_DNS_PATH;
  const url = buildUpstreamUrl(tpl, username);
  try {
    const up = await fetchUpstreamRaw(url, { method: rotate ? 'POST' : 'GET' });
    if (!up.ok) {
      return { ok: false, status: up.status, error: `Bot trả HTTP ${up.status} tại ${tpl}` };
    }
    const trimmed = up.text.trim();
    if (trimmed.startsWith('<?xml') || trimmed.startsWith('<!DOCTYPE plist') || trimmed.includes('<plist')) {
      return { ok: true, xml: trimmed, source_url: url };
    }
    let json = null;
    try { json = JSON.parse(trimmed); } catch {}
    if (json && typeof json === 'object') {
      const d = json.dns || json.data || json;
      const xmlBase64 = d.mobileconfig_base64 || d.config_base64 || d.base64;
      if (typeof xmlBase64 === 'string' && xmlBase64.length > 20) {
        const decoded = Buffer.from(xmlBase64, 'base64').toString('utf8').trim();
        if (decoded.includes('<plist')) return { ok: true, xml: decoded, token: d.token, source_url: url };
      }
      const rawXml = d.mobileconfig_xml || d.config_xml || d.xml;
      if (typeof rawXml === 'string' && rawXml.includes('<plist')) {
        return { ok: true, xml: rawXml.trim(), token: d.token, source_url: url };
      }
      const remoteUrl = d.mobileconfig_url || d.profile_url || d.dns_url || d.download_url || d.url;
      if (typeof remoteUrl === 'string' && /^https?:\/\//i.test(remoteUrl)) {
        return { ok: true, remote_url: remoteUrl, token: d.token, doh_url: d.doh_url || d.server_url || '', source_url: url };
      }
      const dohUrl = d.doh_url || d.server_url || d.dns_server;
      if (typeof dohUrl === 'string' && /^https?:\/\//i.test(dohUrl)) {
        return { ok: true, xml: buildBotMobileConfigXml(username, dohUrl), token: d.token, doh_url: dohUrl, source_url: url };
      }
    }
    return { ok: false, error: 'Bot không trả về profile/link/DoH DNS hợp lệ.' };
  } catch (err) {
    return { ok: false, error: err?.name === 'AbortError' ? 'Timeout gọi DNS từ bot' : err.message };
  }
}

function buildDnsPayload(req, acc, upstreamMeta = null) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  const baseUrl = `${proto}://${host}`;
  const token = upstreamMeta?.token || acc.dns_token;
  return {
    token,
    upstream_synced: Boolean(upstreamMeta?.ok),
    upstream_error: upstreamMeta?.ok ? undefined : upstreamMeta?.error,
    upstream_mobileconfig_url: upstreamMeta?.remote_url || null,
    mobileconfig_url: `${baseUrl}/api/dns/${encodeURIComponent(acc.username)}/${encodeURIComponent(token)}.mobileconfig`
  };
}

async function fetchUpstreamWallet() {
  if (!UPSTREAM_API_BASE) return { wallet: null, error: 'Thiếu UPSTREAM_API_BASE', endpoint: '' };
  const candidates = [UPSTREAM_WALLET_PATH, '/me', '/wallet', '/balance'].filter(Boolean);
  let lastErr = 'Không tìm thấy endpoint ví';
  let lastEp = '';
  for (const tpl of candidates) {
    const url = `${UPSTREAM_API_BASE}${tpl.startsWith('/') ? '' : '/'}${tpl}`;
    lastEp = url;
    try {
      const up = await fetchUpstreamJson(url, { method: 'GET' });
      if (up.ok) return { wallet: up.data, error: null, endpoint: url };
      lastErr = `HTTP ${up.status}`;
      if (up.status !== 404 && up.status !== 405) break;
    } catch (err) {
      lastErr = err?.name === 'AbortError' ? 'Timeout' : err.message;
    }
  }
  return { wallet: null, error: lastErr, endpoint: lastEp };
}

function normalizeUpstreamBonusApps(raw) {
  const result = defaultBonusAppsMap();
  const src = raw?.apps || raw?.data?.apps || raw?.bonus_apps || raw?.data || raw;
  if (!src || typeof src !== 'object') return result;
  for (const k of BONUS_APP_KEYS) {
    if (src[k] === undefined) continue;
    if (typeof src[k] === 'boolean') result[k] = { enabled: src[k] };
    else if (typeof src[k] === 'object' && src[k] !== null) {
      result[k] = { ...src[k], enabled: src[k].enabled !== false };
    }
  }
  return result;
}

function extractUpstreamList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  const out = [];
  if (raw.pinned_note && typeof raw.pinned_note === 'object') out.push({ ...raw.pinned_note, kind: 'pinned' });
  for (const k of ['notes', 'items', 'vault', 'custom_notes']) {
    if (Array.isArray(raw[k])) out.push(...raw[k]);
  }
  if (out.length > 0) return out;
  if (raw.data && typeof raw.data === 'object') return extractUpstreamList(raw.data);
  return [];
}

function normalizeUpstreamNotes(raw, username = '') {
  return extractUpstreamList(raw)
    .slice(0, 20)
    .map((item, i) => {
      if (typeof item === 'string') {
        return { id: `bot_${i}`, text: item, theme: 'random', theme_name: 'Random', snow: false, kind: 'vault', source: 'bot', created_at: Date.now() - i };
      }
      const isPinned = Boolean(item.pinned || item.is_pinned || item.kind === 'pinned' || item.type === 'pinned');
      return {
        id: String(item.id ?? item._id ?? item.uuid ?? item.note_id ?? (isPinned ? `pin_${username}` : `bot_${i}`)),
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

async function postUpstreamVault(key, payload) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return { ok: false, status: 0, error: 'Chưa cấu hình API Key' };
  const url = buildUpstreamUrl(UPSTREAM_VAULT_PATH, key);
  try {
    const up = await fetchUpstreamJson(url, {
      method: 'POST',
      body: JSON.stringify({ text: payload.text, theme: payload.theme || 'random', snow: Boolean(payload.snow) })
    });
    if (up.ok) return { ok: true, status: up.status, url, data: up.data };
    return { ok: false, status: up.status, error: up.data?.error || up.data?.message || `HTTP ${up.status}` };
  } catch (err) {
    return { ok: false, status: 502, error: err.message };
  }
}

async function listUpstreamNotes(key) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return null;
  try {
    const up = await fetchUpstreamJson(buildUpstreamUrl(UPSTREAM_NOTES_PATH, key), { method: 'GET' });
    if (!up.ok) return null;
    return normalizeUpstreamNotes(up.data, key);
  } catch {
    return null;
  }
}

async function deleteUpstreamVault(key, noteId, noteText = '') {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return { ok: false, status: 0, error: 'Chưa cấu hình API Key' };
  const currentList = await listUpstreamNotes(key);
  const candidateIds = new Set();
  if (noteId) candidateIds.add(String(noteId));
  if (Array.isArray(currentList)) {
    for (const n of currentList) {
      if (n.kind === 'pinned') continue;
      if (String(n.id) === String(noteId) || (noteText && n.text.trim() === noteText.trim())) {
        candidateIds.add(String(n.id));
      }
    }
  }
  const idsToTry = candidateIds.size ? Array.from(candidateIds) : [String(noteId)];
  let lastStatus = 502;
  let lastErr = 'Không xoá được trên bot';
  for (const targetId of idsToTry) {
    const targets = [
      { method: 'DELETE', url: buildUpstreamUrl(UPSTREAM_VAULT_DELETE_PATH, key, { noteId: targetId }), body: null },
      { method: 'DELETE', url: `${buildUpstreamUrl(UPSTREAM_NOTES_PATH, key)}/${encodeURIComponent(targetId)}`, body: null },
      { method: 'DELETE', url: `${buildUpstreamUrl(UPSTREAM_NOTES_PATH, key)}?id=${encodeURIComponent(targetId)}`, body: null },
      { method: 'DELETE', url: buildUpstreamUrl(UPSTREAM_NOTES_PATH, key), body: { id: targetId, note_id: targetId, text: noteText } }
    ];
    for (const t of targets) {
      try {
        const up = await fetchUpstreamJson(t.url, {
          method: t.method,
          ...(t.body ? { body: JSON.stringify(t.body) } : {})
        });
        if (up.ok || up.status === 404) {
          const after = await listUpstreamNotes(key);
          const stillExists = Array.isArray(after)
            ? after.some((n) => n.kind !== 'pinned' && (String(n.id) === targetId || (noteText && n.text.trim() === noteText.trim())))
            : false;
          if (!stillExists) return { ok: true, status: up.status, afterNotes: after };
        }
        lastStatus = up.status;
        lastErr = up.data?.error || up.data?.message || `HTTP ${up.status}`;
      } catch (err) {
        lastErr = err.message;
      }
    }
  }
  return { ok: false, status: lastStatus, error: lastErr };
}

async function postUpstreamPinned(key, body) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return { ok: false, status: 0, error: 'Chưa cấu hình API Key' };
  const url = buildUpstreamUrl(UPSTREAM_PIN_PATH, key);
  try {
    const up = await fetchUpstreamJson(url, {
      method: 'POST',
      body: JSON.stringify({ text: body.text, theme: body.theme || 'random', snow: Boolean(body.snow) })
    });
    if (up.ok) return { ok: true, url, status: up.status, data: up.data };
    return { ok: false, status: up.status, error: up.data?.error || up.data?.message || up.rawText || `HTTP ${up.status}` };
  } catch (err) {
    return { ok: false, status: 502, error: err.message };
  }
}

async function deleteUpstreamPinned(key) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return { ok: false, status: 0, error: 'Chưa cấu hình API Key' };
  const url = buildUpstreamUrl(UPSTREAM_PIN_DELETE_PATH, key);
  try {
    const up = await fetchUpstreamJson(url, { method: 'DELETE' });
    if (up.ok || up.status === 404) return { ok: true, url, status: up.status };
    return { ok: false, status: up.status, error: up.data?.error || up.data?.message || up.rawText || `HTTP ${up.status}` };
  } catch (err) {
    return { ok: false, status: 502, error: err.message };
  }
}

function normalizeUpstreamFrames(raw, username) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.frames)
      ? raw.frames
      : Array.isArray(raw?.data?.frames)
        ? raw.data.frames
        : Array.isArray(raw?.data)
          ? raw.data
          : [];
  return list
    .map((f, i) => ({
      id: String(f.id ?? f.frame_id ?? f._id ?? `up_pb_${i}`),
      username,
      name: String(f.name ?? f.title ?? `Khung ${i + 1}`).slice(0, 32),
      slot_count: [1, 2, 3, 4].includes(Number(f.shots ?? f.slot_count ?? f.slots ?? f.slot))
        ? Number(f.shots ?? f.slot_count ?? f.slots ?? f.slot)
        : 2,
      image_data: String(f.preview_url || f.image_url || f.preview_image_base64 || f.image_base64 || ''),
      source: 'bot',
      created_at: Number(f.created_at ?? Date.now() - i)
    }))
    .filter((f) => f.id);
}

async function fetchUpstreamFrames(key) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return null;
  try {
    const up = await fetchUpstreamJson(buildUpstreamUrl(UPSTREAM_FRAMES_PATH, key), { method: 'GET' });
    if (!up.ok) return null;
    return normalizeUpstreamFrames(up.data, key);
  } catch {
    return null;
  }
}

async function syncFramesDbWithUpstream(key, upFrames) {
  if (!pool || !Array.isArray(upFrames)) return null;
  const dbRes = await pool.query(`SELECT * FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 60`, [key]);
  const dbMap = new Map(dbRes.rows.map((r) => [String(r.id), r]));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM photobooth_frames WHERE username = $1', [key]);
    for (const uf of upFrames.slice(0, 60)) {
      const local = dbMap.get(String(uf.id));
      const img = uf.image_data || local?.image_data || '';
      await client.query(
        `INSERT INTO photobooth_frames (id, username, name, slot_count, image_data, source, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uf.id, key, uf.name, uf.slot_count, img, 'bot', uf.created_at]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  const r = await pool.query(`SELECT id, username, name, slot_count, image_data, source, created_at FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 60`, [key]);
  return r.rows;
}

async function postUpstreamFrame(key, frame) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return { ok: false, status: 0, error: 'Chưa cấu hình API Key' };
  const url = buildUpstreamUrl(UPSTREAM_FRAMES_PATH, key);
  const body = {
    name: frame.name,
    shots: frame.slot_count,
    slot_count: frame.slot_count,
    ...(frame.image_data.startsWith('data:image/')
      ? { image_base64: frame.image_data, preview_image_base64: frame.image_data }
      : { image_url: frame.image_data })
  };
  try {
    const up = await fetchUpstreamJson(url, { method: 'POST', body: JSON.stringify(body) });
    if (up.ok) return { ok: true, status: up.status, data: up.data };
    return { ok: false, status: up.status, error: up.data?.error || up.data?.message || `HTTP ${up.status}` };
  } catch (err) {
    return { ok: false, status: 502, error: err.message };
  }
}

async function deleteUpstreamFrame(key, frameId) {
  if (!UPSTREAM_API_BASE || !UPSTREAM_API_KEY) return { ok: false, status: 0, error: 'Chưa cấu hình API Key' };
  const url = buildUpstreamUrl(`${UPSTREAM_FRAMES_PATH.replace(/\/+$/, '')}/{frameId}`, key, { frameId });
  try {
    const up = await fetchUpstreamJson(url, { method: 'DELETE' });
    if (up.ok || up.status === 404) return { ok: true, status: up.status };
    return { ok: false, status: up.status, error: up.data?.error || `HTTP ${up.status}` };
  } catch (err) {
    return { ok: false, status: 502, error: err.message };
  }
}

async function replaceDbNotes(username, notesArr) {
  if (!pool) return notesArr.slice(0, 20);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM notes WHERE username = $1', [username]);
    for (const n of notesArr.slice(0, 20)) {
      await client.query(
        `INSERT INTO notes (id, username, text, theme, theme_name, snow, kind, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [n.id, username, n.text, n.theme || 'random', n.theme_name || n.themeName || 'Random', Boolean(n.snow), n.kind === 'pinned' ? 'pinned' : 'vault', n.source || 'web', Number(n.created_at || Date.now())]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return notesArr.slice(0, 20);
}

async function mergeAndPersistNotes(username, upstreamItems = null) {
  if (!pool) return upstreamItems || [];
  await ensureAccount(username);
  const dbRes = await pool.query(`SELECT * FROM notes WHERE username = $1 ORDER BY (kind = 'pinned') DESC, created_at DESC LIMIT 20`, [username]);
  const dbNotes = dbRes.rows;
  let merged = dbNotes;
  if (Array.isArray(upstreamItems)) {
    const byKey = new Map();
    for (const n of upstreamItems) byKey.set(n.kind === 'pinned' ? '__pinned__' : `${n.kind}:${n.text}`, n);
    for (const n of dbNotes) {
      if (n.source === 'bot') continue;
      const k = n.kind === 'pinned' ? '__pinned__' : `${n.kind}:${n.text}`;
      if (!byKey.has(k)) byKey.set(k, n);
    }
    merged = Array.from(byKey.values()).sort((a, b) => (b.kind === 'pinned') - (a.kind === 'pinned') || Number(b.created_at) - Number(a.created_at)).slice(0, 20);
  }
  return replaceDbNotes(username, merged);
}

app.get('/api/config', (req, res) => res.json({
  guide_video_url: GUIDE_VIDEO_URL,
  db_enabled: Boolean(pool),
  sync_enabled: Boolean(UPSTREAM_API_BASE && UPSTREAM_API_KEY),
  api_version: 'v1.4',
  max_frames_per_slot: MAX_FRAMES_PER_SLOT
}));

app.get('/api/lookup', async (req, res) => {
  const key = normalizeUser(req.query.input);
  if (!key) return res.status(400).json({ error: 'Thiếu username hoặc link Locket.' });
  await ensureAccount(key);
  const pin = await getPin(key);
  if (!pin && pool) {
    return res.status(403).json({ error: 'Tài khoản chưa được cấp mã PIN. Vui lòng kích hoạt hoặc liên hệ Admin.' });
  }
  const providedPin = String(req.headers['x-user-pin'] || '').trim();
  if (!providedPin) return res.status(401).json({ error: 'Vui lòng nhập mã PIN 4 số.' });
  if (pin && providedPin !== String(pin)) return res.status(401).json({ error: 'Mã PIN không đúng.' });
  res.json({ ok: true, username: key, pin_required: true });
});

app.post('/api/trial/activate', async (req, res) => {
  const key = normalizeUser(req.body?.username);
  if (!key) return res.status(400).json({ error: 'Thiếu username.' });
  const acc = await ensureAccount(key);
  const pin = (await getPin(key)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(key, pin);
  const orderCode = `TRIAL-${crypto.randomInt(100000, 999999)}`;
  if (pool) await pool.query('INSERT INTO orders (order_code, payload) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [orderCode, JSON.stringify({ order_code: orderCode, username: key, plan_id: 'trial', pin, created_at: Date.now() })]);
  const upDns = await fetchUpstreamDnsProfile(key, false);
  res.json({ ok: true, order_code: orderCode, username: key, pin, guide_video_url: GUIDE_VIDEO_URL, dns: buildDnsPayload(req, acc, upDns) });
});

app.post('/api/checkout/qr', async (req, res) => {
  const key = normalizeUser(req.body?.username);
  const plan = PLANS[req.body?.plan_id];
  if (!key || !plan) return res.status(400).json({ error: 'Username hoặc gói không hợp lệ.' });
  const sessionId = `QR_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const memo = `LCK ${key.slice(0, 12)} ${sessionId.slice(-4)}`;
  const qrUrl = `https://img.vietqr.io/image/${encodeURIComponent(BANK_CONFIG.bank_id)}-${encodeURIComponent(BANK_CONFIG.bank_account)}-compact2.png?amount=${plan.amount}&addInfo=${encodeURIComponent(memo)}&accountName=${encodeURIComponent(BANK_CONFIG.bank_owner)}`;
  const payload = { session_id: sessionId, username: key, plan_id: plan.id, plan_name: plan.name, amount: plan.amount, memo, status: 'pending', created_at: Date.now() };
  if (pool) await pool.query('INSERT INTO pending_orders (session_id, payload) VALUES ($1, $2::jsonb)', [sessionId, JSON.stringify(payload)]);
  res.json({ session_id: sessionId, qr_url: qrUrl, ...BANK_CONFIG, amount: plan.amount, memo });
});

app.post('/api/checkout/paid', async (req, res) => {
  const sessionId = String(req.body?.session_id || '');
  if (!pool) return res.status(503).json({ error: 'Chưa cấu hình DATABASE_URL.' });
  const r = await pool.query('SELECT payload FROM pending_orders WHERE session_id = $1', [sessionId]);
  const sess = r.rows[0]?.payload;
  if (!sess) return res.status(404).json({ error: 'Không tìm thấy phiên thanh toán.' });
  if (sess.status !== 'approved') return res.status(202).json({ paid: false, message: 'Hệ thống đang kiểm tra đơn hàng, vui lòng liên hệ Admin.' });
  const acc = await ensureAccount(sess.username);
  const pin = (await getPin(sess.username)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(sess.username, pin);
  const upDns = await fetchUpstreamDnsProfile(sess.username, false);
  res.json({ paid: true, order_code: sess.order_code, username: sess.username, pin, guide_video_url: GUIDE_VIDEO_URL, dns: buildDnsPayload(req, acc, upDns) });
});

app.get('/api/accounts/:username/notes', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  await ensureAccount(key);
  const upNotes = await listUpstreamNotes(key);
  const merged = await mergeAndPersistNotes(key, upNotes);
  res.json({ notes: merged, synced_from: upNotes ? 'upstream+db' : 'postgres' });
});

app.post('/api/accounts/:username/notes', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const text = String(req.body?.text || '').trim().slice(0, 46);
  if (!text) return res.status(400).json({ error: 'Nội dung note trống.' });
  await ensureAccount(key);
  const now = Date.now();
  const payload = { id: String(req.body?.id || crypto.randomBytes(6).toString('hex')), text, theme: String(req.body?.theme || 'random'), themeName: String(req.body?.themeName || req.body?.theme || 'Random'), snow: Boolean(req.body?.snow), kind: 'vault' };
  const upRes = await postUpstreamVault(key, payload);
  const upId = String(upRes?.data?.id || upRes?.data?.note_id || upRes?.data?.data?.id || payload.id);
  if (pool) {
    const countRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM notes WHERE username = $1 AND kind = 'vault'`, [key]);
    if (countRes.rows[0].cnt >= 20) return res.status(400).json({ error: 'Kho Note riêng đã đạt tối đa 20 note.' });
    await pool.query(`INSERT INTO notes (id, username, text, theme, theme_name, snow, kind, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,'vault',$7,$8) ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text`, [upId, key, payload.text, payload.theme, payload.themeName, payload.snow, upRes.ok ? 'bot' : 'web', now]);
  }
  const upNotes = upRes.ok ? await listUpstreamNotes(key) : null;
  const merged = await mergeAndPersistNotes(key, upNotes);
  res.status(201).json({ ok: true, upstream_synced: Boolean(upRes.ok), upstream_error: upRes.ok ? undefined : upRes.error, notes: merged });
});

app.delete('/api/accounts/:username/notes/:noteId', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const noteId = String(req.params.noteId || '').trim();
  const noteTextFromQuery = String(req.query?.text || '').trim();
  let isPinTarget = noteId === `pin_${key}` || noteId.startsWith('pin_') || noteId === '__pinned__';
  let noteText = noteTextFromQuery;
  if (pool) {
    const found = await pool.query('SELECT text, kind FROM notes WHERE username = $1 AND id = $2 LIMIT 1', [key, noteId]);
    if (found.rows[0]) {
      noteText = found.rows[0].text || noteText;
      if (found.rows[0].kind === 'pinned') isPinTarget = true;
    }
  }
  const upRes = isPinTarget ? await deleteUpstreamPinned(key) : await deleteUpstreamVault(key, noteId, noteText);
  if (!upRes.ok) return res.status(502).json({ ok: false, upstream_synced: false, error: `Chưa xoá được trên bot: ${upRes.error}` });
  if (pool) {
    if (isPinTarget) {
      await pool.query(`DELETE FROM notes WHERE username = $1 AND (id = $2 OR id LIKE 'pin_%' OR kind = 'pinned')`, [key, noteId]);
      await pool.query('UPDATE accounts SET pinned_note = NULL WHERE username = $1', [key]);
    } else {
      await pool.query('DELETE FROM notes WHERE username = $1 AND id = $2', [key, noteId]);
      if (noteText) await pool.query(`DELETE FROM notes WHERE username = $1 AND kind = 'vault' AND text = $2`, [key, noteText]);
    }
  }
  const afterNotes = Array.isArray(upRes.afterNotes) ? await replaceDbNotes(key, upRes.afterNotes) : await mergeAndPersistNotes(key, null);
  res.json({ ok: true, upstream_synced: true, notes: afterNotes });
});

app.post('/api/accounts/:username/pinned-note', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const text = String(req.body?.text || '').trim().slice(0, 46);
  if (!text) return res.status(400).json({ error: 'Nội dung ghi chú trống.' });
  const theme = String(req.body?.theme || 'random');
  const themeName = String(req.body?.themeName || theme);
  const snow = Boolean(req.body?.snow);
  const up = await postUpstreamPinned(key, { text, theme, snow });
  const now = Date.now();
  const pinned = { text, theme, themeName, snow, updated_at: now };
  if (pool) {
    await ensureAccount(key);
    await pool.query('UPDATE accounts SET pinned_note = $1::jsonb WHERE username = $2', [JSON.stringify(pinned), key]);
    await pool.query(`DELETE FROM notes WHERE username = $1 AND kind = 'pinned'`, [key]);
    await pool.query(`INSERT INTO notes (id, username, text, theme, theme_name, snow, kind, source, created_at) VALUES ($1,$2,$3,$4,$5,$6,'pinned',$7,$8)`, [`pin_${key}`, key, text, theme, themeName, snow, up.ok ? 'bot' : 'web', now]);
  }
  const merged = await mergeAndPersistNotes(key, null);
  res.json({ ok: true, upstream_synced: Boolean(up.ok), upstream_error: up.ok ? undefined : up.error, pinned_note: pinned, notes: merged });
});

app.delete('/api/accounts/:username/pinned-note', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const up = await deleteUpstreamPinned(key);
  if (pool) {
    await pool.query(`DELETE FROM notes WHERE username = $1 AND (id LIKE 'pin_%' OR kind = 'pinned')`, [key]);
    await pool.query('UPDATE accounts SET pinned_note = NULL WHERE username = $1', [key]);
  }
  const merged = await mergeAndPersistNotes(key, null);
  res.json({ ok: true, upstream_synced: Boolean(up.ok), upstream_error: up.ok ? undefined : up.error, notes: merged });
});

app.get('/api/accounts/:username/photobooth-frames', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const upFrames = await fetchUpstreamFrames(key);
  if (Array.isArray(upFrames)) {
    const synced = pool ? await syncFramesDbWithUpstream(key, upFrames) : upFrames;
    return res.json({ frames: synced, max_per_slot: MAX_FRAMES_PER_SLOT, upstream_synced: true });
  }
  if (pool) {
    const r = await pool.query(`SELECT id, username, name, slot_count, image_data, source, created_at FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 60`, [key]);
    return res.json({ frames: r.rows, max_per_slot: MAX_FRAMES_PER_SLOT, upstream_synced: false });
  }
  res.json({ frames: [], max_per_slot: MAX_FRAMES_PER_SLOT, upstream_synced: false });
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

  const upstreamEnabled = Boolean(UPSTREAM_API_BASE && UPSTREAM_API_KEY);
  const upFramesBefore = upstreamEnabled ? await fetchUpstreamFrames(key) : null;
  if (Array.isArray(upFramesBefore)) {
    if (pool) await syncFramesDbWithUpstream(key, upFramesBefore);
    const upSlotCount = upFramesBefore.filter((f) => Number(f.slot_count) === slotCount).length;
    if (upSlotCount >= MAX_FRAMES_PER_SLOT) {
      return res.status(400).json({ error: `Ô ${slotCount} ảnh đã đạt tối đa ${MAX_FRAMES_PER_SLOT} khung.` });
    }
  } else if (pool) {
    const cntRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM photobooth_frames WHERE username = $1 AND slot_count = $2`, [key, slotCount]);
    if (cntRes.rows[0].cnt >= MAX_FRAMES_PER_SLOT) {
      return res.status(400).json({ error: `Ô ${slotCount} ảnh đã đạt tối đa ${MAX_FRAMES_PER_SLOT} khung.` });
    }
  }

  const id = String(req.body?.id || `pb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
  const createdAt = Date.now();
  const frameItem = { id, username: key, name, slot_count: slotCount, image_data: imageData, source, created_at: createdAt };

  let upstreamId = id;
  let upstreamSynced = false;

  if (upstreamEnabled) {
    const upRes = await postUpstreamFrame(key, frameItem);
    if (!upRes.ok) {
      return res.status(upRes.status >= 400 && upRes.status < 500 ? upRes.status : 502).json({
        ok: false,
        upstream_synced: false,
        error: upRes.error || 'Bot từ chối tạo khung.'
      });
    }
    upstreamSynced = true;
    upstreamId = String(upRes?.data?.id || upRes?.data?.frame_id || upRes?.data?.data?.id || id);
    const upFramesAfter = await fetchUpstreamFrames(key);
    if (Array.isArray(upFramesAfter)) {
      const synced = pool ? await syncFramesDbWithUpstream(key, upFramesAfter) : upFramesAfter;
      return res.status(201).json({
        ok: true,
        id: upstreamId,
        upstream_synced: true,
        max_per_slot: MAX_FRAMES_PER_SLOT,
        frames: synced
      });
    }
  }

  if (pool) {
    await pool.query(
      `INSERT INTO photobooth_frames (id, username, name, slot_count, image_data, source, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
      [upstreamId, key, name, slotCount, imageData, upstreamSynced ? 'bot' : source, createdAt]
    );
    const r = await pool.query(`SELECT id, username, name, slot_count, image_data, source, created_at FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 60`, [key]);
    return res.status(201).json({
      ok: true,
      id: upstreamId,
      upstream_synced: upstreamSynced,
      max_per_slot: MAX_FRAMES_PER_SLOT,
      frames: r.rows
    });
  }

  res.status(201).json({
    ok: true,
    id: upstreamId,
    upstream_synced: upstreamSynced,
    max_per_slot: MAX_FRAMES_PER_SLOT,
    frames: [{ ...frameItem, id: upstreamId }]
  });
});

app.delete('/api/accounts/:username/photobooth-frames/:frameId', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const frameId = String(req.params.frameId || '');
  const upRes = await deleteUpstreamFrame(key, frameId);
  if (pool) await pool.query('DELETE FROM photobooth_frames WHERE username = $1 AND id = $2', [key, frameId]);
  const upFramesAfter = await fetchUpstreamFrames(key);
  const frames = Array.isArray(upFramesAfter)
    ? (pool ? await syncFramesDbWithUpstream(key, upFramesAfter) : upFramesAfter)
    : (pool ? (await pool.query(`SELECT id, username, name, slot_count, image_data, source, created_at FROM photobooth_frames WHERE username = $1 ORDER BY created_at DESC LIMIT 60`, [key])).rows : []);
  res.json({ ok: true, upstream_synced: Boolean(upRes.ok), upstream_error: upRes.ok ? undefined : upRes.error, frames });
});

/* === HỒ SƠ DNS LẤY TỪ BOT GỐC (KHÔNG FALLBACK DNS LẠ) === */
app.get('/api/dns/:username/:token.mobileconfig', async (req, res) => {
  const key = normalizeUser(req.params.username);
  const token = String(req.params.token || '').trim();
  if (!key || !token) return res.status(400).send('Invalid DNS request');

  const acc = await ensureAccount(key);
  const up = await fetchUpstreamDnsProfile(key, false);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');

  if (!up.ok) {
    return res.status(502).send(`Bot DNS unavailable: ${up.error}`);
  }
  if (up.remote_url) {
    return res.redirect(302, up.remote_url);
  }
  if (up.xml) {
    res.setHeader('Content-Type', 'application/x-apple-aspen-config; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${acc.username}-dns.mobileconfig"`);
    return res.status(200).send(up.xml);
  }
  return res.status(502).send('Bot DNS profile empty');
});

app.get('/api/accounts/:username/dns', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const acc = await ensureAccount(key);
  const up = await fetchUpstreamDnsProfile(key, false);
  res.setHeader('Cache-Control', 'no-store');
  if (!up.ok) {
    return res.status(502).json({ error: up.error, ...buildDnsPayload(req, acc, up) });
  }
  res.json(buildDnsPayload(req, acc, up));
});

app.post('/api/accounts/:username/dns/rotate', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const acc = await ensureAccount(key);
  const up = await fetchUpstreamDnsProfile(key, true);
  const nextToken = up.token || crypto.randomBytes(6).toString('hex');
  if (pool) {
    await pool.query('UPDATE accounts SET dns_token = $1 WHERE username = $2', [nextToken, key]);
  }
  res.setHeader('Cache-Control', 'no-store');
  if (!up.ok) {
    return res.status(502).json({ error: up.error, ...buildDnsPayload(req, { ...acc, dns_token: nextToken }, up) });
  }
  res.json(buildDnsPayload(req, { ...acc, dns_token: nextToken }, up));
});

/* === 6 APP TẶNG KÈM (API v1.4) ĐỒNG BỘ THẬT LÊN BOT === */
app.get('/api/accounts/:username/bonus-apps', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const acc = await ensureAccount(key);
  let apps = acc.bonus_apps;
  let upstreamSynced = false;
  let upstreamError = undefined;
  if (UPSTREAM_API_BASE && UPSTREAM_API_KEY) {
    try {
      const up = await fetchUpstreamJson(buildUpstreamUrl(UPSTREAM_BONUS_APPS_PATH, key), { method: 'GET' });
      if (up.ok) {
        apps = normalizeUpstreamBonusApps(up.data);
        upstreamSynced = true;
        if (pool) await pool.query('UPDATE accounts SET bonus_apps = $1::jsonb WHERE username = $2', [JSON.stringify(apps), key]);
      } else {
        upstreamError = up.data?.error || up.data?.message || `HTTP ${up.status}`;
      }
    } catch (err) {
      upstreamError = err.message;
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ apps, upstream_synced: upstreamSynced, upstream_error: upstreamError });
});

app.put('/api/accounts/:username/bonus-apps/:app', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  const appKey = String(req.params.app || '').toLowerCase();
  if (!BONUS_APP_KEYS.includes(appKey)) return res.status(400).json({ error: 'App không hợp lệ.' });
  const enabled = Boolean(req.body?.enabled);
  if (UPSTREAM_API_BASE && UPSTREAM_API_KEY) {
    const upUrl = buildUpstreamUrl(`${UPSTREAM_BONUS_APPS_PATH}/{app}`, key, { app: appKey });
    const up = await fetchUpstreamJson(upUrl, { method: 'PUT', body: JSON.stringify({ enabled }) });
    if (!up.ok) {
      return res.status(up.status === 404 ? 502 : up.status).json({
        ok: false,
        upstream_synced: false,
        error: up.data?.error || up.data?.message || `Bot từ chối đồng bộ (HTTP ${up.status})`
      });
    }
  }
  const acc = await ensureAccount(key);
  const nextApps = { ...(acc.bonus_apps || {}), [appKey]: { enabled } };
  if (pool) await pool.query('UPDATE accounts SET bonus_apps = $1::jsonb WHERE username = $2', [JSON.stringify(nextApps), key]);
  res.json({ ok: true, upstream_synced: true, app: appKey, enabled, apps: nextApps });
});

app.delete('/api/accounts/:username/bonus-apps', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (!(await authorizeAccount(req, res, key))) return;
  if (UPSTREAM_API_BASE && UPSTREAM_API_KEY) {
    const upUrl = buildUpstreamUrl(UPSTREAM_BONUS_APPS_PATH, key);
    const up = await fetchUpstreamJson(upUrl, { method: 'DELETE' });
    if (!up.ok) {
      return res.status(up.status === 404 ? 502 : up.status).json({
        ok: false,
        upstream_synced: false,
        error: up.data?.error || up.data?.message || `Bot từ chối đồng bộ (HTTP ${up.status})`
      });
    }
  }
  const allOn = defaultBonusAppsMap();
  if (pool) await pool.query('UPDATE accounts SET bonus_apps = $1::jsonb WHERE username = $2', [JSON.stringify(allOn), key]);
  res.json({ ok: true, upstream_synced: true, apps: allOn });
});

app.use('/api/admin', (req, res, next) => { if (!isAdminRequest(req)) return res.status(401).json({ error: 'Unauthorized' }); next(); });

app.get('/api/admin/me', async (req, res) => {
  const walletInfo = await fetchUpstreamWallet();
  if (!pool) return res.json({ ok: true, db: false, sync: Boolean(UPSTREAM_API_BASE), upstream_wallet: walletInfo.wallet, upstream_error: walletInfo.error });
  const [p, pe, o, n, f] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS c FROM pins'),
    pool.query('SELECT COUNT(*)::int AS c FROM pending_orders'),
    pool.query('SELECT COUNT(*)::int AS c FROM orders'),
    pool.query('SELECT COUNT(*)::int AS c FROM notes'),
    pool.query('SELECT COUNT(*)::int AS c FROM photobooth_frames')
  ]);
  res.json({ ok: true, db: true, sync: Boolean(UPSTREAM_API_BASE), pins: p.rows[0].c, pending: pe.rows[0].c, orders: o.rows[0].c, notes: n.rows[0].c, photobooth_frames: f.rows[0].c, upstream_wallet: walletInfo.wallet, upstream_error: walletInfo.error });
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
  sess.status = 'approved'; sess.order_code = orderCode; sess.pin = pin;
  await pool.query('UPDATE pending_orders SET payload = $1::jsonb WHERE session_id = $2', [JSON.stringify(sess), sessionId]);
  await pool.query('INSERT INTO orders (order_code, payload) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [orderCode, JSON.stringify({ order_code: orderCode, username: sess.username, plan_id: sess.plan_id, pin, created_at: Date.now() })]);
  await ensureAccount(sess.username);
  res.json({ ok: true, order_code: orderCode, pin });
});

app.post('/api/trials', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
  const key = normalizeUser(req.body?.username);
  if (!key) return res.status(400).json({ error: 'Thiếu username.' });
  const pin = (await getPin(key)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(key, pin); await ensureAccount(key);
  res.json({ ok: true, username: key, pin });
});

app.post('/api/orders', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Unauthorized' });
  const key = normalizeUser(req.body?.username);
  if (!key) return res.status(400).json({ error: 'Thiếu username.' });
  const pin = (await getPin(key)) || String(Math.floor(1000 + Math.random() * 9000));
  await setPin(key, pin);
  const orderCode = `ORD-${crypto.randomInt(100000, 999999)}`;
  if (pool) await pool.query('INSERT INTO orders (order_code, payload) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING', [orderCode, JSON.stringify({ order_code: orderCode, username: key, plan_id: req.body?.plan_id || '1y', pin, created_at: Date.now() })]);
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
  await setPin(key, pin); await ensureAccount(key);
  res.json({ ok: true, username: key, pin });
});

app.delete('/api/admin/pins/:username', async (req, res) => {
  const key = normalizeUser(req.params.username);
  if (pool) await pool.query('DELETE FROM pins WHERE username = $1', [key]);
  res.json({ ok: true });
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`)))
  .catch((err) => { console.error('DB init failed:', err); process.exit(1); });
