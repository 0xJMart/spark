// Spark: daily creative practice log. Zero dependencies: node:http + node:sqlite.
// Runs behind oauth2-proxy (single user), so there is no auth here.
//   node server.js                 serve on $PORT (default 8080) under $BASE_PATH (default /spark)
//   node server.js backup <file>   write a consistent copy of the DB (VACUUM INTO) for backups
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const BASE = (process.env.BASE_PATH ?? '/spark').replace(/\/$/, '');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'spark.db');
const PUBLIC = path.join(__dirname, 'public');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS ideas (
    id INTEGER PRIMARY KEY, text TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'seed', starred INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY, day TEXT NOT NULL, medium TEXT NOT NULL, minutes INTEGER NOT NULL DEFAULT 0,
    count INTEGER NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT '', constraint_text TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '', preflight INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS sessions_day ON sessions(day);
  CREATE TABLE IF NOT EXISTS checklist_items (
    id INTEGER PRIMARY KEY, text TEXT NOT NULL, position INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS checks (
    day TEXT NOT NULL, item_id INTEGER NOT NULL REFERENCES checklist_items(id), PRIMARY KEY (day, item_id));
  CREATE TABLE IF NOT EXISTS days (
    day TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT '', constraint_text TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS reviews (
    week TEXT PRIMARY KEY, picked_idea_id INTEGER, notes TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

const DEFAULTS = {
  checklist: ['Phone in another room', 'Site blocker / Focus mode on', 'Water + snack nearby',
    'Constraint picked', 'If-then plan written'],
  mediums: ['Pixel art', 'Sketch', '3D / Blender', 'Animation', 'Music', 'Writing', 'Game design'],
  constraints: [
    '4-colour palette only', '16x16 canvas', '32x32 canvas', 'Silhouettes only: solid black',
    '10 thumbnails in 10 minutes', 'Copy a sprite from a game you love, then change its mood',
    'Redraw something from your desk', 'Only straight lines', 'One light source, three values',
    'Design a creature from two random animals', 'A tool, a weapon and a food from one world',
    'Make it read at 25% zoom', 'Under 50 polygons', 'A loop of exactly 4 frames',
    'A tile that tiles', 'Draw the same object 5 ways: cute, scary, old, broken, royal',
    'Use a Lospec palette you have never used', 'An 8-bar melody in one key',
    'One room that tells a story with no characters', 'A UI icon set of 6 for one game',
  ],
};
if (!db.prepare('SELECT 1 FROM checklist_items LIMIT 1').get()) {
  const ins = db.prepare('INSERT INTO checklist_items (text, position) VALUES (?, ?)');
  DEFAULTS.checklist.forEach((t, i) => ins.run(t, i));
}
for (const key of ['mediums', 'constraints']) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(DEFAULTS[key]));
}

if (process.argv[2] === 'backup') {
  const out = process.argv[3];
  if (!out) { console.error('usage: node server.js backup <file>'); process.exit(2); }
  fs.rmSync(out, { force: true });
  db.prepare('VACUUM INTO ?').run(out);
  console.log(out);
  process.exit(0);
}

// ---- helpers ----
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = ['seed', 'picked', 'prototyped', 'shelved'];
const getSetting = (k) => JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? '[]');
const checklist = (day) => db.prepare(`
  SELECT i.id, i.text, (c.day IS NOT NULL) AS checked FROM checklist_items i
  LEFT JOIN checks c ON c.item_id = i.id AND c.day = ? WHERE i.active = 1 ORDER BY i.position`).all(day)
  .map((r) => ({ ...r, checked: !!r.checked }));
const addDays = (day, n) => {
  const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
};
const str = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const int = (v) => Math.max(0, Math.min(100000, parseInt(v, 10) || 0));

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (cond, msg) => { if (!cond) throw new HttpError(400, msg); };

function stats(from, to) {
  const s = db.prepare(`SELECT COUNT(*) sessions, COALESCE(SUM(minutes),0) minutes,
    COUNT(DISTINCT day) days FROM sessions WHERE day BETWEEN ? AND ?`).get(from, to);
  const byMedium = db.prepare(`SELECT medium, unit, SUM(count) count, SUM(minutes) minutes, COUNT(*) sessions
    FROM sessions WHERE day BETWEEN ? AND ? GROUP BY medium, unit ORDER BY minutes DESC`).all(from, to);
  return { ...s, byMedium };
}

// ---- API ----
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern + '$'), fn });

route('GET', '/api/today', ({ q }) => {
  const day = q.get('day'); need(DAY.test(day || ''), 'day');
  const row = db.prepare('SELECT plan, constraint_text FROM days WHERE day = ?').get(day);
  const lastPlan = row?.plan ? row.plan
    : db.prepare("SELECT plan FROM days WHERE day < ? AND plan != '' ORDER BY day DESC LIMIT 1").get(day)?.plan ?? '';
  const month = day.slice(0, 7);
  return {
    day, plan: lastPlan, constraint: row?.constraint_text ?? '',
    checklist: checklist(day),
    sessions: db.prepare('SELECT * FROM sessions WHERE day = ? ORDER BY id').all(day),
    monthDays: db.prepare('SELECT DISTINCT day FROM sessions WHERE day LIKE ? ORDER BY day').all(month + '-%').map((r) => r.day),
    mediums: getSetting('mediums'), constraints: getSetting('constraints'),
  };
});

route('PUT', '/api/days/(\\d{4}-\\d{2}-\\d{2})', ({ m, body }) => {
  db.prepare('INSERT OR IGNORE INTO days (day) VALUES (?)').run(m[1]);
  if ('plan' in body) db.prepare('UPDATE days SET plan = ? WHERE day = ?').run(str(body.plan, 300), m[1]);
  if ('constraint' in body) db.prepare('UPDATE days SET constraint_text = ? WHERE day = ?').run(str(body.constraint, 300), m[1]);
  return { ok: true };
});

route('PUT', '/api/days/(\\d{4}-\\d{2}-\\d{2})/checks/(\\d+)', ({ m, body }) => {
  if (body.checked) db.prepare('INSERT OR IGNORE INTO checks (day, item_id) VALUES (?, ?)').run(m[1], Number(m[2]));
  else db.prepare('DELETE FROM checks WHERE day = ? AND item_id = ?').run(m[1], Number(m[2]));
  return checklist(m[1]);
});

route('GET', '/api/sessions', ({ q }) => {
  const from = q.get('from') || '0000-00-00', to = q.get('to') || '9999-99-99';
  return db.prepare('SELECT * FROM sessions WHERE day BETWEEN ? AND ? ORDER BY day DESC, id DESC LIMIT 500').all(from, to);
});

route('POST', '/api/sessions', ({ body }) => {
  need(DAY.test(body.day || ''), 'day'); need(str(body.medium), 'medium');
  const r = db.prepare(`INSERT INTO sessions (day, medium, minutes, count, unit, constraint_text, note, preflight)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(body.day, str(body.medium, 60), int(body.minutes), int(body.count),
    str(body.unit, 40), str(body.constraint, 300), str(body.note), body.preflight ? 1 : 0);
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(r.lastInsertRowid);
});

route('DELETE', '/api/sessions/(\\d+)', ({ m }) => {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(Number(m[1])); return { ok: true };
});

route('GET', '/api/ideas', ({ q }) => {
  const status = q.get('status'), search = q.get('q');
  let sql = 'SELECT * FROM ideas WHERE 1=1'; const args = [];
  if (status && STATUSES.includes(status)) { sql += ' AND status = ?'; args.push(status); }
  if (status === 'starred') sql += ' AND starred = 1';
  if (search) { sql += ' AND (text LIKE ? OR note LIKE ?)'; args.push(`%${search}%`, `%${search}%`); }
  return db.prepare(sql + ' ORDER BY id DESC LIMIT 1000').all(...args);
});

route('POST', '/api/ideas', ({ body }) => {
  const text = str(body.text, 500); need(text, 'text');
  const r = db.prepare('INSERT INTO ideas (text) VALUES (?)').run(text);
  return db.prepare('SELECT * FROM ideas WHERE id = ?').get(r.lastInsertRowid);
});

route('PATCH', '/api/ideas/(\\d+)', ({ m, body }) => {
  const id = Number(m[1]);
  if ('text' in body) { const t = str(body.text, 500); need(t, 'text'); db.prepare('UPDATE ideas SET text = ? WHERE id = ?').run(t, id); }
  if ('note' in body) db.prepare('UPDATE ideas SET note = ? WHERE id = ?').run(str(body.note, 10000), id);
  if ('status' in body) { need(STATUSES.includes(body.status), 'status'); db.prepare('UPDATE ideas SET status = ? WHERE id = ?').run(body.status, id); }
  if ('starred' in body) db.prepare('UPDATE ideas SET starred = ? WHERE id = ?').run(body.starred ? 1 : 0, id);
  db.prepare("UPDATE ideas SET updated_at = datetime('now') WHERE id = ?").run(id);
  const row = db.prepare('SELECT * FROM ideas WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'not found');
  return row;
});

route('DELETE', '/api/ideas/(\\d+)', ({ m }) => {
  db.prepare('UPDATE reviews SET picked_idea_id = NULL WHERE picked_idea_id = ?').run(Number(m[1]));
  db.prepare('DELETE FROM ideas WHERE id = ?').run(Number(m[1])); return { ok: true };
});

// Weeks start on Monday; the client sends the Monday as YYYY-MM-DD.
route('GET', '/api/weeks/(\\d{4}-\\d{2}-\\d{2})', ({ m }) => {
  const from = m[1], to = addDays(from, 6);
  const review = db.prepare('SELECT * FROM reviews WHERE week = ?').get(from) ?? { week: from, picked_idea_id: null, notes: '' };
  return {
    from, to, ...stats(from, to), review,
    practicedDays: db.prepare('SELECT DISTINCT day FROM sessions WHERE day BETWEEN ? AND ?').all(from, to).map((r) => r.day),
    ideasCaptured: db.prepare("SELECT COUNT(*) n FROM ideas WHERE date(created_at, 'localtime') BETWEEN ? AND ?").get(from, to).n,
    picked: review.picked_idea_id ? db.prepare('SELECT * FROM ideas WHERE id = ?').get(review.picked_idea_id) ?? null : null,
  };
});

route('PUT', '/api/weeks/(\\d{4}-\\d{2}-\\d{2})', ({ m, body }) => {
  db.prepare('INSERT OR IGNORE INTO reviews (week) VALUES (?)').run(m[1]);
  if ('notes' in body) db.prepare('UPDATE reviews SET notes = ? WHERE week = ?').run(str(body.notes, 10000), m[1]);
  if ('picked_idea_id' in body) {
    const id = body.picked_idea_id ? Number(body.picked_idea_id) : null;
    db.prepare('UPDATE reviews SET picked_idea_id = ? WHERE week = ?').run(id, m[1]);
    if (id) db.prepare("UPDATE ideas SET status = 'picked', updated_at = datetime('now') WHERE id = ? AND status = 'seed'").run(id);
  }
  return { ok: true };
});

route('GET', '/api/stats', ({ q }) => stats(q.get('from') || '0000-00-00', q.get('to') || '9999-99-99'));

route('GET', '/api/settings', () => ({
  checklist: db.prepare('SELECT id, text FROM checklist_items WHERE active = 1 ORDER BY position').all(),
  mediums: getSetting('mediums'), constraints: getSetting('constraints'),
}));

route('PUT', '/api/settings', ({ body }) => {
  const list = (v, max) => (Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, 200) : null);
  db.exec('BEGIN');
  try {
    const mediums = list(body.mediums, 60), constraints = list(body.constraints, 300);
    if (mediums) db.prepare("UPDATE settings SET value = ? WHERE key = 'mediums'").run(JSON.stringify(mediums));
    if (constraints) db.prepare("UPDATE settings SET value = ? WHERE key = 'constraints'").run(JSON.stringify(constraints));
    if (Array.isArray(body.checklist)) {
      // Items keep their id when the text is unchanged, so past days' checks stay attached.
      // Removed items are deactivated, not deleted.
      const items = body.checklist.map((x) => str(x, 200)).filter(Boolean).slice(0, 30);
      db.prepare('UPDATE checklist_items SET active = 0').run();
      items.forEach((text, i) => {
        const hit = db.prepare('SELECT id FROM checklist_items WHERE text = ? ORDER BY active DESC, id LIMIT 1').get(text);
        if (hit) db.prepare('UPDATE checklist_items SET active = 1, position = ? WHERE id = ?').run(i, hit.id);
        else db.prepare('INSERT INTO checklist_items (text, position) VALUES (?, ?)').run(text, i);
      });
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true };
});

route('GET', '/api/export', () => {
  const out = {};
  for (const t of ['ideas', 'sessions', 'checklist_items', 'checks', 'days', 'reviews', 'settings']) {
    out[t] = db.prepare(`SELECT * FROM ${t}`).all();
  }
  return out;
});

// ---- server ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new HttpError(413, 'too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'bad json')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') return send(res, 200, { ok: true });
  if (BASE && url.pathname === BASE) { res.writeHead(301, { Location: BASE + '/' }); return res.end(); }
  if (!url.pathname.startsWith(BASE + '/')) return send(res, 404, { error: 'not found' });
  const p = url.pathname.slice(BASE.length);

  if (p.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = p.match(r.re); if (!m) continue;
      try {
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
        return send(res, 200, r.fn({ m, q: url.searchParams, body }));
      } catch (e) {
        if (!e.status) console.error(e);
        return send(res, e.status || 500, { error: e.status ? e.message : 'server error' });
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method' });
  const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, { error: 'not found' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'not found' });
    send(res, 200, data, TYPES[path.extname(file)] || 'application/octet-stream');
  });
});

server.listen(PORT, () => console.log(`spark listening on :${PORT}${BASE}/ (db ${DB_PATH})`));
const stop = () => server.close(() => { db.close(); process.exit(0); });
process.on('SIGTERM', stop); process.on('SIGINT', stop);
