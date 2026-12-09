// Spark: daily creative practice log. Zero dependencies: node:http + node:sqlite.
// Runs behind oauth2-proxy (single user), so there is no auth here.
//   node server.js                 serve on $PORT (default 8080) under $BASE_PATH (default /spark)
//   node server.js backup <file>   write a consistent copy of the DB (VACUUM INTO) for backups
// Optional: NTFY_URL (topic URL) + NTFY_TOKEN enable the daily reminder; APP_URL is its click target.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const BASE = (process.env.BASE_PATH ?? '/spark').replace(/\/$/, '');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'spark.db');
const PUBLIC = path.join(__dirname, 'public');
const PHOTO_DIR = process.env.PHOTO_DIR || path.join(path.dirname(DB_PATH), 'photos');
const NTFY_URL = process.env.NTFY_URL || '';
const NTFY_TOKEN = process.env.NTFY_TOKEN || '';
const APP_URL = process.env.APP_URL || '';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(PHOTO_DIR, { recursive: true });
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
  CREATE TABLE IF NOT EXISTS photos (
    id INTEGER PRIMARY KEY, day TEXT NOT NULL, session_id INTEGER, file TEXT NOT NULL, mime TEXT NOT NULL,
    size INTEGER NOT NULL, caption TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS photos_day ON photos(day);
  CREATE INDEX IF NOT EXISTS photos_session ON photos(session_id);
  CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, idea_id INTEGER, weeks TEXT NOT NULL DEFAULT '[]',
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS plan_items (
    id INTEGER PRIMARY KEY, plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    week INTEGER NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '', medium TEXT NOT NULL DEFAULT '', done_at TEXT, session_id INTEGER);
  CREATE INDEX IF NOT EXISTS plan_items_day ON plan_items(day);
`);

const DEFAULTS = {
  checklist: ['Phone in another room', 'Site blocker / Focus mode on', 'Water + snack nearby',
    'Constraint picked', 'If-then plan written'],
  mediums: ['Pixel art', 'Sketch', '3D / Blender', 'Animation', 'Music', 'Writing', 'Game design', '3D printing', 'Electronics'],
  // What kind of project an idea is. Ideas aren't only games: a 3D-printed ESP-NOW tamagotchi is "3D printing" + "Electronics".
  areas: ['Game', 'Art', '3D printing', 'Electronics', 'Music', 'Writing', 'Software'],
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
// Columns added after v1: create-if-missing so existing DBs migrate in place.
const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
if (!sessionCols.includes('study')) db.exec('ALTER TABLE sessions ADD COLUMN study INTEGER NOT NULL DEFAULT 0');
const ideaCols = db.prepare('PRAGMA table_info(ideas)').all().map((c) => c.name);
if (!ideaCols.includes('areas')) db.exec("ALTER TABLE ideas ADD COLUMN areas TEXT NOT NULL DEFAULT '[]'");
if (!sessionCols.includes('source')) db.exec("ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT ''");

DEFAULTS.reminder = { enabled: false, time: '19:00', days: [1, 2, 3, 4, 5, 6, 0], skipIfPracticed: true };
// Weekly review nudge: push on this weekday/time, and a banner on Today until the week has a reflection.
DEFAULTS.review = { enabled: true, day: 0, time: '19:00' };
for (const key of ['mediums', 'constraints', 'reminder', 'areas', 'review']) {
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
const photosFor = (ids) => {
  if (!ids.length) return {};
  const rows = db.prepare(`SELECT id, session_id, day, caption FROM photos WHERE session_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids);
  const by = {}; rows.forEach((r) => (by[r.session_id] ||= []).push(r)); return by;
};
const withPhotos = (sessions) => { const by = photosFor(sessions.map((s) => s.id)); return sessions.map((s) => ({ ...s, photos: by[s.id] || [] })); };
const str = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const int = (v) => Math.max(0, Math.min(100000, parseInt(v, 10) || 0));

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (cond, msg) => { if (!cond) throw new HttpError(400, msg); };

function stats(from, to) {
  const s = db.prepare(`SELECT COUNT(*) sessions, COALESCE(SUM(minutes),0) minutes,
    COALESCE(SUM(CASE WHEN study = 1 THEN minutes END),0) studyMinutes, COALESCE(SUM(study),0) studySessions,
    COUNT(DISTINCT day) days FROM sessions WHERE day BETWEEN ? AND ?`).get(from, to);
  const sources = db.prepare(`SELECT source, COUNT(*) sessions, SUM(minutes) minutes FROM sessions
    WHERE study = 1 AND source != '' AND day BETWEEN ? AND ? GROUP BY source ORDER BY MAX(day) DESC LIMIT 20`).all(from, to);
  const byMedium = db.prepare(`SELECT medium, unit, SUM(count) count, SUM(minutes) minutes, COUNT(*) sessions
    FROM sessions WHERE day BETWEEN ? AND ? GROUP BY medium, unit ORDER BY minutes DESC`).all(from, to);
  return { ...s, byMedium, sources };
}

// ---- API ----
const routes = [];
const route = (method, pattern, fn, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern + '$'), fn, raw: opts.raw });

route('GET', '/api/today', ({ q }) => {
  const day = q.get('day'); need(DAY.test(day || ''), 'day');
  const row = db.prepare('SELECT plan, constraint_text FROM days WHERE day = ?').get(day);
  const lastPlan = row?.plan ? row.plan
    : db.prepare("SELECT plan FROM days WHERE day < ? AND plan != '' ORDER BY day DESC LIMIT 1").get(day)?.plan ?? '';
  const month = day.slice(0, 7);
  return {
    day, plan: lastPlan, constraint: row?.constraint_text ?? '',
    checklist: checklist(day),
    sessions: withPhotos(db.prepare('SELECT * FROM sessions WHERE day = ? ORDER BY id').all(day)),
    monthDays: db.prepare('SELECT DISTINCT day FROM sessions WHERE day LIKE ? ORDER BY day').all(month + '-%').map((r) => r.day),
    mediums: getSetting('mediums'), constraints: getSetting('constraints'),
    reminder: { ...DEFAULTS.reminder, ...getSetting('reminder') },
    reviewDue: reviewDue(),
    drills: planToday(day),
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
  return withPhotos(db.prepare('SELECT * FROM sessions WHERE day BETWEEN ? AND ? ORDER BY day DESC, id DESC LIMIT 500').all(from, to));
});

route('POST', '/api/sessions', ({ body }) => {
  need(DAY.test(body.day || ''), 'day'); need(str(body.medium), 'medium');
  // study = the block included learning from a reference (video, book, tutorial); source says which one.
  const r = db.prepare(`INSERT INTO sessions (day, medium, minutes, count, unit, constraint_text, note, preflight, study, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(body.day, str(body.medium, 60), int(body.minutes), int(body.count),
    str(body.unit, 40), str(body.constraint, 300), str(body.note), body.preflight ? 1 : 0,
    body.study ? 1 : 0, body.study ? str(body.source, 500) : '');
  // Logging a session can tick off the plan drill it was for.
  if (body.plan_item_id) db.prepare('UPDATE plan_items SET done_at = COALESCE(done_at, ?), session_id = ? WHERE id = ?')
    .run(body.day, r.lastInsertRowid, Number(body.plan_item_id));
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(r.lastInsertRowid);
});

// Recent study sources, for the form's suggestions.
route('GET', '/api/sources', () => db.prepare(`SELECT source FROM sessions WHERE source != ''
  GROUP BY source ORDER BY MAX(id) DESC LIMIT 30`).all().map((r) => r.source));

route('DELETE', '/api/sessions/(\\d+)', ({ m }) => {
  // A session's photos stay in the gallery as loose photos for that day.
  db.prepare('UPDATE photos SET session_id = NULL WHERE session_id = ?').run(Number(m[1]));
  db.prepare('UPDATE plan_items SET session_id = NULL WHERE session_id = ?').run(Number(m[1]));
  db.prepare('DELETE FROM sessions WHERE id = ?').run(Number(m[1])); return { ok: true };
});

// ---- photos: raw image body (the browser resizes first), stored as files next to the DB ----
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const sniff = (b) => (b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.subarray(0, 4).toString('hex') === '89504e47' ? 'image/png'
  : b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null);

route('POST', '/api/photos', ({ q, raw }) => {
  const day = q.get('day'); need(DAY.test(day || ''), 'day');
  const mime = sniff(raw || Buffer.alloc(0)); need(mime, 'not a JPEG, PNG or WebP image');
  const sid = q.get('session_id') ? Number(q.get('session_id')) : null;
  if (sid) need(db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sid), 'session');
  const file = `${day}-${crypto.randomBytes(6).toString('hex')}.${IMAGE_TYPES[mime]}`;
  fs.writeFileSync(path.join(PHOTO_DIR, file), raw);
  const r = db.prepare('INSERT INTO photos (day, session_id, file, mime, size, caption) VALUES (?, ?, ?, ?, ?, ?)')
    .run(day, sid, file, mime, raw.length, str(q.get('caption'), 300));
  return db.prepare('SELECT id, session_id, day, caption FROM photos WHERE id = ?').get(r.lastInsertRowid);
}, { raw: 12e6 });

route('GET', '/api/photos', ({ q }) => db.prepare(`SELECT p.id, p.session_id, p.day, p.caption, s.medium, s.count, s.unit, s.note
  FROM photos p LEFT JOIN sessions s ON s.id = p.session_id WHERE p.day BETWEEN ? AND ? ORDER BY p.day DESC, p.id DESC LIMIT 1000`)
  .all(q.get('from') || '0000-00-00', q.get('to') || '9999-99-99'));

route('PATCH', '/api/photos/(\\d+)', ({ m, body }) => {
  if ('caption' in body) db.prepare('UPDATE photos SET caption = ? WHERE id = ?').run(str(body.caption, 300), Number(m[1]));
  return db.prepare('SELECT id, session_id, day, caption FROM photos WHERE id = ?').get(Number(m[1])) ?? {};
});

route('DELETE', '/api/photos/(\\d+)', ({ m }) => {
  const row = db.prepare('SELECT file FROM photos WHERE id = ?').get(Number(m[1]));
  if (row) { db.prepare('DELETE FROM photos WHERE id = ?').run(Number(m[1])); fs.rmSync(path.join(PHOTO_DIR, row.file), { force: true }); }
  return { ok: true };
});

const ideaRow = (r) => (r ? { ...r, areas: JSON.parse(r.areas || '[]') } : r);
const getIdea = (id) => ideaRow(db.prepare('SELECT * FROM ideas WHERE id = ?').get(id));
const cleanAreas = (v) => {
  const known = getSetting('areas');
  return Array.isArray(v) ? [...new Set(v.map((x) => str(x, 60)).filter((x) => known.includes(x)))] : [];
};
// "#electronics", "#3dprinting" or a unique prefix like "#3d" in the text picks the matching area(s).
const slug = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
const areasFromTags = (text) => {
  const areas = getSetting('areas');
  return [...new Set([...text.matchAll(/(?:^|\s)#([\w-]+)/g)].flatMap(([, tag]) => {
    const t = slug(tag); if (t.length < 2) return [];
    const exact = areas.filter((a) => slug(a) === t);
    if (exact.length) return exact;
    const prefix = areas.filter((a) => slug(a).startsWith(t));
    return prefix.length === 1 ? prefix : [];
  }))];
};

route('GET', '/api/ideas', ({ q }) => {
  const status = q.get('status'), search = q.get('q'), area = q.get('area');
  let sql = 'SELECT * FROM ideas WHERE 1=1'; const args = [];
  if (area) { sql += ' AND EXISTS (SELECT 1 FROM json_each(ideas.areas) WHERE value = ?)'; args.push(area); }
  if (status && STATUSES.includes(status)) { sql += ' AND status = ?'; args.push(status); }
  if (status === 'starred') sql += ' AND starred = 1';
  if (search) { sql += ' AND (text LIKE ? OR note LIKE ?)'; args.push(`%${search}%`, `%${search}%`); }
  return db.prepare(sql + ' ORDER BY id DESC LIMIT 1000').all(...args).map(ideaRow);
});

route('POST', '/api/ideas', ({ body }) => {
  const text = str(body.text, 500); need(text, 'text');
  const areas = [...new Set([...cleanAreas(body.areas), ...areasFromTags(text)])];
  const r = db.prepare('INSERT INTO ideas (text, areas) VALUES (?, ?)').run(text, JSON.stringify(areas));
  return getIdea(r.lastInsertRowid);
});

route('PATCH', '/api/ideas/(\\d+)', ({ m, body }) => {
  const id = Number(m[1]);
  if ('text' in body) { const t = str(body.text, 500); need(t, 'text'); db.prepare('UPDATE ideas SET text = ? WHERE id = ?').run(t, id); }
  if ('note' in body) db.prepare('UPDATE ideas SET note = ? WHERE id = ?').run(str(body.note, 10000), id);
  if ('status' in body) { need(STATUSES.includes(body.status), 'status'); db.prepare('UPDATE ideas SET status = ? WHERE id = ?').run(body.status, id); }
  if ('starred' in body) db.prepare('UPDATE ideas SET starred = ? WHERE id = ?').run(body.starred ? 1 : 0, id);
  if ('areas' in body) db.prepare('UPDATE ideas SET areas = ? WHERE id = ?').run(JSON.stringify(cleanAreas(body.areas)), id);
  db.prepare("UPDATE ideas SET updated_at = datetime('now') WHERE id = ?").run(id);
  const row = getIdea(id);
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
    picked: review.picked_idea_id ? getIdea(review.picked_idea_id) ?? null : null,
    planItems: db.prepare(`SELECT i.*, p.name plan, p.weeks FROM plan_items i JOIN plans p ON p.id = i.plan_id
      WHERE p.active = 1 AND i.day BETWEEN ? AND ? ORDER BY i.day, i.id`).all(from, to).map(planItem),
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

// ---- learning plans: dated drills (build / art / design) building up to weekly milestones ----
// A drill belongs to its day: a missed one shows as skipped, it never piles up. A milestone stays on Today until done.
const KINDS = ['build', 'art', 'design', 'milestone'];
const planItem = ({ weeks, ...i }) => ({ ...i, done: !!i.done_at, weekTitle: weeks ? JSON.parse(weeks)[i.week - 1] || '' : undefined });
const planSummary = (p) => ({ ...p, weeks: JSON.parse(p.weeks || '[]'), active: !!p.active,
  ...db.prepare('SELECT COUNT(*) total, COUNT(done_at) done, MIN(day) start, MAX(day) end FROM plan_items WHERE plan_id = ?').get(p.id) });
const getPlan = (id) => { const p = db.prepare('SELECT * FROM plans WHERE id = ?').get(id); if (!p) throw new HttpError(404, 'not found'); return p; };
function planToday(day) {
  const q = `SELECT i.*, p.name plan, p.weeks FROM plan_items i JOIN plans p ON p.id = i.plan_id WHERE p.active = 1`;
  const items = db.prepare(q + " AND i.day = ? ORDER BY i.kind = 'milestone', i.id").all(day).map(planItem);
  const milestone = db.prepare(q + " AND i.kind = 'milestone' AND i.done_at IS NULL AND i.day <= ? ORDER BY i.day LIMIT 1")
    .get(addDays(mondayOf(day), 6));
  if (!items.length && !milestone) return null;
  return { items, milestone: milestone ? planItem(milestone) : null };
}

route('GET', '/api/plans', () => db.prepare('SELECT * FROM plans ORDER BY active DESC, id DESC').all().map(planSummary));

route('GET', '/api/plans/(\\d+)', ({ m }) => {
  const p = getPlan(Number(m[1]));
  return { ...planSummary(p), idea: p.idea_id ? getIdea(p.idea_id) ?? null : null,
    items: db.prepare('SELECT * FROM plan_items WHERE plan_id = ? ORDER BY day, id').all(p.id).map(planItem) };
});

// Import: { name, idea_id?, weeks: [{ title, items: [{ day, kind, title, detail?, medium? }] }] }
route('POST', '/api/plans', ({ body }) => {
  const name = str(body.name, 200); need(name, 'name');
  need(Array.isArray(body.weeks) && body.weeks.length, 'weeks');
  db.exec('BEGIN');
  try {
    const r = db.prepare('INSERT INTO plans (name, idea_id, weeks) VALUES (?, ?, ?)')
      .run(name, body.idea_id ? Number(body.idea_id) : null, JSON.stringify(body.weeks.map((w) => str(w?.title, 200))));
    const ins = db.prepare('INSERT INTO plan_items (plan_id, week, day, kind, title, detail, medium) VALUES (?, ?, ?, ?, ?, ?, ?)');
    body.weeks.forEach((w, wi) => (Array.isArray(w?.items) ? w.items : []).forEach((it) => {
      need(DAY.test(it?.day || ''), `week ${wi + 1}: item day`); need(KINDS.includes(it.kind), `week ${wi + 1}: item kind`);
      need(str(it.title), `week ${wi + 1}: item title`);
      ins.run(r.lastInsertRowid, wi + 1, it.day, it.kind, str(it.title, 300), str(it.detail, 4000), str(it.medium, 60));
    }));
    db.exec('COMMIT');
    return planSummary(getPlan(r.lastInsertRowid));
  } catch (e) { db.exec('ROLLBACK'); throw e; }
});

route('PATCH', '/api/plans/(\\d+)', ({ m, body }) => {
  const id = getPlan(Number(m[1])).id;
  if ('name' in body) { const n = str(body.name, 200); need(n, 'name'); db.prepare('UPDATE plans SET name = ? WHERE id = ?').run(n, id); }
  if ('active' in body) db.prepare('UPDATE plans SET active = ? WHERE id = ?').run(body.active ? 1 : 0, id);
  if (Array.isArray(body.weeks)) db.prepare('UPDATE plans SET weeks = ? WHERE id = ?').run(JSON.stringify(body.weeks.map((w) => str(w, 200))), id);
  return planSummary(getPlan(id));
});

route('DELETE', '/api/plans/(\\d+)', ({ m }) => { db.prepare('DELETE FROM plans WHERE id = ?').run(Number(m[1])); return { ok: true }; });

route('PATCH', '/api/plan-items/(\\d+)', ({ m, body }) => {
  const id = Number(m[1]);
  need(db.prepare('SELECT 1 FROM plan_items WHERE id = ?').get(id), 'item');
  if ('done' in body) {
    const on = DAY.test(body.day || '') ? body.day : localDay();
    db.prepare('UPDATE plan_items SET done_at = ? WHERE id = ?').run(body.done ? on : null, id);
  }
  if ('day' in body && !('done' in body)) { need(DAY.test(body.day || ''), 'day'); db.prepare('UPDATE plan_items SET day = ? WHERE id = ?').run(body.day, id); }
  if ('title' in body) { const t = str(body.title, 300); need(t, 'title'); db.prepare('UPDATE plan_items SET title = ? WHERE id = ?').run(t, id); }
  if ('detail' in body) db.prepare('UPDATE plan_items SET detail = ? WHERE id = ?').run(str(body.detail, 4000), id);
  return planItem(db.prepare('SELECT * FROM plan_items WHERE id = ?').get(id));
});

route('POST', '/api/plans/(\\d+)/items', ({ m, body }) => {
  const id = getPlan(Number(m[1])).id, week = int(body.week);
  need(week >= 1, 'week'); need(DAY.test(body.day || ''), 'day'); need(KINDS.includes(body.kind), 'kind');
  const title = str(body.title, 300); need(title, 'title');
  const r = db.prepare('INSERT INTO plan_items (plan_id, week, day, kind, title, detail, medium) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, week, body.day, body.kind, title, str(body.detail, 4000), str(body.medium, 60));
  return planItem(db.prepare('SELECT * FROM plan_items WHERE id = ?').get(r.lastInsertRowid));
});

route('DELETE', '/api/plan-items/(\\d+)', ({ m }) => { db.prepare('DELETE FROM plan_items WHERE id = ?').run(Number(m[1])); return { ok: true }; });

route('GET', '/api/stats', ({ q }) => stats(q.get('from') || '0000-00-00', q.get('to') || '9999-99-99'));

route('GET', '/api/settings', () => ({
  checklist: db.prepare('SELECT id, text FROM checklist_items WHERE active = 1 ORDER BY position').all(),
  mediums: getSetting('mediums'), constraints: getSetting('constraints'), areas: getSetting('areas'),
  reminder: { ...DEFAULTS.reminder, ...getSetting('reminder') }, reminderConfigured: !!(NTFY_URL && NTFY_TOKEN),
  review: { ...DEFAULTS.review, ...getSetting('review') },
}));

route('PUT', '/api/settings', ({ body }) => {
  const list = (v, max) => (Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, 200) : null);
  db.exec('BEGIN');
  try {
    const mediums = list(body.mediums, 60), constraints = list(body.constraints, 300), areas = list(body.areas, 60);
    if (areas) db.prepare("UPDATE settings SET value = ? WHERE key = 'areas'").run(JSON.stringify(areas));
    if (mediums) db.prepare("UPDATE settings SET value = ? WHERE key = 'mediums'").run(JSON.stringify(mediums));
    if (constraints) db.prepare("UPDATE settings SET value = ? WHERE key = 'constraints'").run(JSON.stringify(constraints));
    if (body.reminder && typeof body.reminder === 'object') {
      const r = body.reminder;
      need(/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time || ''), 'reminder time');
      const days = Array.isArray(r.days) ? [...new Set(r.days.map(Number).filter((d) => d >= 0 && d <= 6))] : DEFAULTS.reminder.days;
      db.prepare("UPDATE settings SET value = ? WHERE key = 'reminder'")
        .run(JSON.stringify({ enabled: !!r.enabled, time: r.time, days, skipIfPracticed: !!r.skipIfPracticed }));
    }
    if (body.review && typeof body.review === 'object') {
      const r = body.review, day = Number(r.day);
      need(/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time || ''), 'review time');
      need(Number.isInteger(day) && day >= 0 && day <= 6, 'review day');
      db.prepare("UPDATE settings SET value = ? WHERE key = 'review'").run(JSON.stringify({ enabled: !!r.enabled, day, time: r.time }));
    }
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
  for (const t of ['ideas', 'sessions', 'checklist_items', 'checks', 'days', 'reviews', 'settings', 'photos', 'plans', 'plan_items']) {
    out[t] = db.prepare(`SELECT * FROM ${t}`).all();
  }
  return out;
});

// ---- daily reminder via ntfy ----
// Checked every 30 s in the pod's local time (TZ). Fires once per day, at or up to an hour after the set
// time, so a pod restart later in the evening doesn't send a stale nudge.
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

async function push({ title, body, click, tags = 'zap' }) {
  if (!NTFY_URL || !NTFY_TOKEN) throw new HttpError(400, 'ntfy is not configured on the server');
  const headers = { Authorization: `Bearer ${NTFY_TOKEN}`, Title: title, Tags: tags };
  if (APP_URL) headers.Click = APP_URL + (click || '');
  const res = await fetch(NTFY_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new HttpError(502, `ntfy answered ${res.status}`);
}
const setMark = (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  .run(key, JSON.stringify(value));
const getMark = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;

async function sendReminder(test = false) {
  const day = localDay();
  const plan = db.prepare("SELECT plan FROM days WHERE day <= ? AND plan != '' ORDER BY day DESC LIMIT 1").get(day)?.plan;
  const constraint = db.prepare('SELECT constraint_text FROM days WHERE day = ?').get(day)?.constraint_text;
  const drill = db.prepare(`SELECT i.kind, i.title FROM plan_items i JOIN plans p ON p.id = i.plan_id
    WHERE p.active = 1 AND i.day = ? AND i.done_at IS NULL ORDER BY i.kind = 'milestone', i.id LIMIT 1`).get(day);
  const body = [plan || 'Time for a small creative session. 10 minutes counts.',
    drill ? `Today's ${drill.kind}: ${drill.title}` : '', constraint && constraint !== drill?.title ? `Constraint: ${constraint}` : '']
    .filter(Boolean).join('\n');
  await push({ title: test ? 'Spark (test)' : 'Spark: your if-then time', body });
}

let reminderBusy = false;
async function reminderTick() {
  if (reminderBusy || !NTFY_URL || !NTFY_TOKEN) return;
  const r = { ...DEFAULTS.reminder, ...getSetting('reminder') };
  const now = new Date(), day = localDay(now);
  if (!r.enabled || !r.days.includes(now.getDay())) return;
  const [h, m] = r.time.split(':').map(Number);
  const late = now.getHours() * 60 + now.getMinutes() - (h * 60 + m);
  if (late < 0 || late > 60) return;
  if (getMark('reminder_sent') === JSON.stringify(day)) return;
  if (r.skipIfPracticed && db.prepare('SELECT 1 FROM sessions WHERE day = ?').get(day)) return;
  reminderBusy = true;
  try {
    await sendReminder();
    setMark('reminder_sent', day);
    console.log(`reminder sent for ${day}`);
  } catch (e) { console.error('reminder failed:', e.message); } finally { reminderBusy = false; }
}

// ---- weekly review ----
// Review day Sat/Sun reviews the current week (Mon-Sun); Mon-Fri reviews the week before. The review is "due"
// from that day's set time for 4 days, while the week has 2+ practice days but no reflection yet.
const mondayOf = (day) => { const d = new Date(day + 'T12:00:00'); return addDays(day, -((d.getDay() + 6) % 7)); };
function reviewWindow(now = new Date()) {
  const r = { ...DEFAULTS.review, ...getSetting('review') };
  if (!r.enabled) return null;
  const offset = r.day === 0 ? 6 : r.day === 6 ? 5 : r.day + 6; // days from the reviewed week's Monday
  for (const back of [0, 7, 14]) {
    const week = addDays(mondayOf(localDay(now)), -back);
    const due = new Date(`${addDays(week, offset)}T${r.time}:00`); // local time (TZ)
    if (now >= due && now - due < 4 * 864e5) return { week, due };
  }
  return null;
}
function reviewDue(now = new Date()) {
  const w = reviewWindow(now); if (!w) return null;
  if (db.prepare("SELECT 1 FROM reviews WHERE week = ? AND notes != ''").get(w.week)) return null;
  const s = stats(w.week, addDays(w.week, 6));
  if (s.days < 2) return null; // a one-day "week" (e.g. you started on a Sunday) isn't worth a review
  return { week: w.week, days: s.days, sessions: s.sessions, minutes: s.minutes,
    made: s.byMedium.reduce((a, m) => a + m.count, 0) };
}
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ' ' + (m % 60) + 'm' : ''}` : `${m}m`);
async function sendReview(test = false) {
  const d = reviewDue() || (test ? { week: mondayOf(localDay()), ...stats(mondayOf(localDay()), localDay()), made: 0 } : null);
  if (!d) throw new HttpError(400, 'nothing to review');
  const label = new Date(d.week + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  await push({
    title: test ? 'Spark (test): week review' : 'Spark: week review',
    body: `Week of ${label}: ${d.days} day${d.days === 1 ? '' : 's'} · ${d.sessions} session${d.sessions === 1 ? '' : 's'} · ${fmtMin(d.minutes)}`
      + `${d.made ? ` · ${d.made} things made` : ''}.\n15 minutes: look at the gallery, spot patterns, write 3 lines.`,
    click: `#/week?w=${d.week}`, tags: 'mag',
  });
}
let reviewBusy = false;
async function reviewTick() {
  if (reviewBusy || !NTFY_URL || !NTFY_TOKEN) return;
  const now = new Date(), w = reviewWindow(now);
  if (!w || now - w.due > 60 * 60e3 || getMark('review_sent') === JSON.stringify(w.week) || !reviewDue(now)) return;
  reviewBusy = true;
  try { await sendReview(); setMark('review_sent', w.week); console.log(`review nudge sent for week ${w.week}`); }
  catch (e) { console.error('review nudge failed:', e.message); } finally { reviewBusy = false; }
}
setInterval(() => { reminderTick(); reviewTick(); }, 30000).unref();

route('POST', '/api/reminder/test', async () => { await sendReminder(true); return { ok: true }; });
route('POST', '/api/review/test', async () => { await sendReview(true); return { ok: true }; });

// ---- server ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function readBody(req, rawLimit) {
  return new Promise((resolve, reject) => {
    const limit = rawLimit || 1e6;
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, 'too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (rawLimit) return resolve(Buffer.concat(chunks));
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

  const photo = req.method === 'GET' && p.match(/^\/api\/photos\/(\d+)\/file$/);
  if (photo) {
    const row = db.prepare('SELECT file, mime FROM photos WHERE id = ?').get(Number(photo[1]));
    if (!row) return send(res, 404, { error: 'not found' });
    return fs.readFile(path.join(PHOTO_DIR, row.file), (err, data) => {
      if (err) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': row.mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
      res.end(data);
    });
  }

  if (p.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = p.match(r.re); if (!m) continue;
      try {
        const hasBody = ['POST', 'PUT', 'PATCH'].includes(req.method);
        const data = hasBody ? await readBody(req, r.raw) : {};
        return send(res, 200, await r.fn({ m, q: url.searchParams, body: r.raw ? {} : data, raw: r.raw ? data : null }));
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
