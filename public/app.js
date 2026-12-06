'use strict';
// Spark front end: hash-routed views over the JSON API. All URLs are relative, so the app works
// under any base path (/spark/ on the lab, / or /spark/ locally).

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const view = $('#view');

async function api(method, url, body) {
  let res;
  try {
    res = await fetch('api/' + url, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch (e) {
    // An expired SSO session redirects to Keycloak cross-origin, which fetch reports as a network error.
    toast('Connection lost. Reload to sign in again.'); throw e;
  }
  // oauth2-proxy session expired: the API call gets redirected to Keycloak. Reload to sign in.
  if (res.redirected || res.status === 401 || res.status === 403) { location.reload(); throw new Error('auth'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { toast(data.error || 'Something went wrong'); throw new Error(data.error || res.status); }
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

const store = {
  get(k, d) { try { const v = localStorage.getItem('spark:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('spark:' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('spark:' + k); } catch {} },
};

// ---- dates (always the browser's local day) ----
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const today = () => ymd(new Date());
const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return ymd(d); };
const monday = (s) => { const d = parse(s); return addDays(s, -((d.getDay() + 6) % 7)); };
const fmtDay = (s, opts = { weekday: 'long', month: 'short', day: 'numeric' }) => parse(s).toLocaleDateString(undefined, opts);
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60 ? (m % 60) + 'm' : ''}`.trim() : `${m}m`);
const tagify = (s) => esc(s).replace(/(^|\s)(#[\w-]+)/g, '$1<span class="tag">$2</span>');

// ---- quick capture (every screen) ----
$('#capture').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#capture-input'); const text = input.value.trim();
  if (!text) return;
  await api('POST', 'ideas', { text });
  input.value = ''; toast('Idea saved');
  if (route() === 'ideas') renderIdeas();
});

// ---- router ----
const route = () => (location.hash.replace(/^#\/?/, '').split('?')[0] || 'today');
const views = { today: renderToday, ideas: renderIdeas, log: renderLog, week: renderWeek, settings: renderSettings };
function go() {
  const r = views[route()] ? route() : 'today';
  $$('nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === r));
  clearInterval(timerTick);
  views[r]().catch((e) => { if (e.message !== 'auth') view.innerHTML = `<p class="empty-state">Couldn't load (${esc(e.message)}).</p>`; });
}
window.addEventListener('hashchange', go);

// ---- Today ----
let timerTick;
const UNITS = ['sketches', 'thumbnails', 'sprites', 'frames', 'tiles', 'models', 'studies', 'bars', 'pages', 'ideas', 'levels'];

let renderedDay;
async function renderToday() {
  const day = today(); renderedDay = day;
  const t = await api('GET', 'today?day=' + day);
  const done = t.checklist.filter((c) => c.checked).length, all = t.checklist.length;
  const ready = all > 0 && done === all;
  const timer = store.get('timer', null); // { endsAt, minutes, day } while running
  const preset = store.get('preset', 10);

  view.innerHTML = `
    <h1>${esc(fmtDay(day))}</h1>
    <p class="muted small" style="margin-top:-.25rem">Small, short, and stop while it's still fun.</p>

    <section class="card">
      <h2>Pre-flight <span class="pill ${ready ? 'done' : ''}" id="pf-count">${done}/${all}</span></h2>
      <ul class="checklist">${t.checklist.map((c) => `
        <li><label><input type="checkbox" data-check="${c.id}" ${c.checked ? 'checked' : ''}><span>${esc(c.text)}</span></label></li>`).join('')}
      </ul>
    </section>

    <section class="card">
      <h2>If-then plan</h2>
      <input id="plan" value="${esc(t.plan)}" maxlength="300" placeholder="When I sit down with coffee after work, I will sketch for 10 minutes">
      <p class="hint">Specific trigger → specific action. Carries over from your last plan.</p>
    </section>

    <section class="card">
      <h2>Constraint <span class="row">
        <button class="ghost small" id="roll" title="Random constraint">🎲 Roll</button>
        <a class="small" href="../idea-dice/" target="_blank" rel="noopener">Idea Dice ↗</a></span></h2>
      <div class="constraint ${t.constraint ? '' : 'empty'}" id="constraint-show">${t.constraint ? esc(t.constraint) : 'No blank canvases. Roll one or write your own.'}</div>
      <input id="constraint" value="${esc(t.constraint)}" maxlength="300" placeholder="Or type your own constraint">
    </section>

    <section class="card timer">
      <h2>Session</h2>
      <div class="row presets" id="presets">
        ${[10, 15, 25].map((m) => `<button class="chip" data-min="${m}" aria-pressed="${m === preset}">${m} min</button>`).join('')}
        <input type="number" id="custom-min" min="1" max="240" placeholder="min" aria-label="Custom minutes" value="${[10, 15, 25].includes(preset) ? '' : preset}">
      </div>
      <div class="clock" id="clock">${pad(preset)}:00</div>
      <div class="row" style="justify-content:center">
        <button class="primary" id="start">${ready ? 'Start' : 'Start anyway'}</button>
        <button id="stop" hidden>Stop</button>
        <button class="ghost" id="log-now">Log without timer</button>
      </div>
      ${ready ? '' : '<p class="hint">Pre-flight isn\'t done yet. You can still start, it just gets noted.</p>'}
    </section>

    <section class="card" id="log-card" hidden></section>

    <section class="card">
      <h2>Today <span class="muted small">${t.sessions.length} session${t.sessions.length === 1 ? '' : 's'}</span></h2>
      ${t.sessions.length ? `<ul class="list">${t.sessions.map(sessionItem).join('')}</ul>` : '<p class="empty-state">Nothing yet. 10 minutes counts.</p>'}
    </section>

    <section class="card">
      <h2>This month <span class="muted small">${t.monthDays.length} day${t.monthDays.length === 1 ? '' : 's'} practiced</span></h2>
      ${monthGrid(day, t.monthDays)}
      <p class="hint">No streaks here. Missing a day doesn't undo anything.</p>
    </section>`;

  // checklist
  $$('[data-check]').forEach((cb) => cb.addEventListener('change', async () => {
    const list = await api('PUT', `days/${day}/checks/${cb.dataset.check}`, { checked: cb.checked });
    const d = list.filter((c) => c.checked).length;
    const pill = $('#pf-count'); pill.textContent = `${d}/${list.length}`; pill.classList.toggle('done', d === list.length);
    const startBtn = $('#start'); if (!store.get('timer')) startBtn.textContent = d === list.length ? 'Start' : 'Start anyway';
    if (d === list.length) toast('Pre-flight done. Go make something small.');
  }));

  // plan + constraint autosave
  const saveDay = (field, val) => api('PUT', 'days/' + day, { [field]: val });
  $('#plan').addEventListener('change', (e) => saveDay('plan', e.target.value).then(() => toast('Plan saved')));
  const setConstraint = (val) => {
    $('#constraint').value = val;
    const show = $('#constraint-show'); show.textContent = val || 'No blank canvases. Roll one or write your own.';
    show.classList.toggle('empty', !val);
    saveDay('constraint', val);
  };
  $('#constraint').addEventListener('change', (e) => setConstraint(e.target.value.trim()));
  $('#roll').addEventListener('click', () => {
    const pool = t.constraints.filter((c) => c !== $('#constraint').value);
    if (pool.length) setConstraint(pool[Math.floor(Math.random() * pool.length)]);
  });

  // timer
  let minutes = preset;
  const clock = $('#clock');
  const show = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); clock.textContent = `${pad(Math.floor(s / 60))}:${pad(s % 60)}`; };
  const setMinutes = (m) => {
    minutes = m; store.set('preset', m); show(m * 60000);
    $$('#presets .chip').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.min) === m)));
  };
  $$('#presets .chip').forEach((b) => b.addEventListener('click', () => { if (!store.get('timer')) { $('#custom-min').value = ''; setMinutes(Number(b.dataset.min)); } }));
  $('#custom-min').addEventListener('change', (e) => { const m = Math.min(240, Math.max(1, Number(e.target.value) || 0)); if (m && !store.get('timer')) setMinutes(m); });

  const running = (tm) => {
    $('#start').hidden = true; $('#stop').hidden = false; clock.classList.add('running');
    const tick = () => {
      const left = tm.endsAt - Date.now(); show(left);
      document.title = `${clock.textContent} · Spark`;
      if (left <= 0) finish(tm, true);
    };
    tick(); timerTick = setInterval(tick, 250);
  };
  const finish = (tm, completed) => {
    clearInterval(timerTick); store.del('timer'); document.title = 'Spark'; clock.classList.remove('running');
    $('#start').hidden = false; $('#stop').hidden = true;
    const used = completed ? tm.minutes : Math.max(1, Math.round((Date.now() - (tm.endsAt - tm.minutes * 60000)) / 60000));
    if (completed) chime();
    show(minutes * 60000);
    openLog(used, tm.preflight);
  };
  $('#start').addEventListener('click', () => {
    unlockAudio();
    const tm = { endsAt: Date.now() + minutes * 60000, minutes, day, preflight: $$('[data-check]').every((c) => c.checked) };
    store.set('timer', tm); running(tm);
  });
  $('#stop').addEventListener('click', () => finish(store.get('timer'), false));
  $('#log-now').addEventListener('click', () => openLog(minutes, $$('[data-check]').every((c) => c.checked)));
  if (timer) { if (timer.endsAt > Date.now()) running(timer); else finish(timer, true); }

  // log form
  function openLog(mins, preflight) {
    const card = $('#log-card'); card.hidden = false;
    const lastMedium = store.get('medium', t.mediums[0]);
    card.innerHTML = `
      <h2>What did you make?</h2>
      <form id="log-form" class="stack">
        <div><label>Medium</label><div class="chips" id="mediums">${t.mediums.map((m) =>
          `<button type="button" class="chip" data-medium="${esc(m)}" aria-pressed="${m === lastMedium}">${esc(m)}</button>`).join('')}</div></div>
        <div class="grid2">
          <div><label for="count">How many?</label>
            <div class="row"><input type="number" id="count" min="0" value="1" style="width:6rem">
            <input id="unit" list="units" value="${esc(store.get('unit', 'sketches'))}" class="grow" aria-label="Unit"></div></div>
          <div><label for="minutes">Minutes</label><input type="number" id="minutes" min="0" value="${mins}"></div>
        </div>
        <datalist id="units">${UNITS.map((u) => `<option value="${u}">`).join('')}</datalist>
        <div><label for="note">One thing you noticed</label><input id="note" maxlength="2000" placeholder="Silhouettes read better with fewer details"></div>
        <div class="row"><button class="primary" type="submit">Log it</button><button type="button" class="ghost" id="log-cancel">Cancel</button></div>
      </form>`;
    let medium = lastMedium;
    $$('#mediums .chip').forEach((b) => b.addEventListener('click', () => {
      medium = b.dataset.medium; $$('#mediums .chip').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    }));
    $('#log-cancel').addEventListener('click', () => { card.hidden = true; });
    $('#log-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const unit = $('#unit').value.trim();
      await api('POST', 'sessions', {
        day, medium, minutes: $('#minutes').value, count: $('#count').value, unit,
        constraint: $('#constraint').value, note: $('#note').value, preflight,
      });
      store.set('medium', medium); store.set('unit', unit);
      toast('Logged. Nice.'); renderToday();
    });
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('#count').focus({ preventScroll: true });
  }

  bindSessionDeletes(renderToday);
}

function sessionItem(s) {
  const what = s.count ? `${s.count} ${esc(s.unit)}` : esc(s.unit || 'Session');
  return `<li class="session">
    <div class="body">
      <div class="what">${what} <span class="muted">· ${esc(s.medium)} · ${fmtMin(s.minutes)}</span></div>
      ${s.constraint_text ? `<div class="meta">⛓ ${esc(s.constraint_text)}</div>` : ''}
      ${s.note ? `<div class="note">${esc(s.note)}</div>` : ''}
      ${s.preflight ? '' : '<div class="meta">pre-flight skipped</div>'}
    </div>
    <button class="ghost danger small" data-del-session="${s.id}" aria-label="Delete session">✕</button>
  </li>`;
}
function bindSessionDeletes(after) {
  $$('[data-del-session]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this session?')) return;
    await api('DELETE', 'sessions/' + b.dataset.delSession); after();
  }));
}

function monthGrid(day, onDays) {
  const first = parse(day.slice(0, 8) + '01');
  const lead = (first.getDay() + 6) % 7;
  const dim = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const on = new Set(onDays);
  const cells = ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d) => `<div class="dow">${d}</div>`);
  for (let i = 0; i < lead; i++) cells.push('<div class="d blank"></div>');
  for (let i = 1; i <= dim; i++) {
    const d = `${day.slice(0, 8)}${pad(i)}`;
    cells.push(`<div class="d ${on.has(d) ? 'on' : ''} ${d === day ? 'today' : ''}" title="${d}">${i}</div>`);
  }
  return `<div class="month">${cells.join('')}</div>`;
}

// chime: synthesised, no audio file. Safari needs the context unlocked by a user gesture.
let audio;
function unlockAudio() { try { audio = audio || new AudioContext(); audio.resume(); } catch {} }
function chime() {
  try {
    unlockAudio();
    [523.25, 659.25, 783.99].forEach((f, i) => {
      const o = audio.createOscillator(), g = audio.createGain(), t0 = audio.currentTime + i * 0.18;
      o.type = 'sine'; o.frequency.value = f; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.9); o.start(t0); o.stop(t0 + 1);
    });
  } catch {}
}

// ---- Ideas ----
const STATUSES = ['seed', 'picked', 'prototyped', 'shelved'];
async function renderIdeas() {
  const filter = store.get('ideaFilter', 'all');
  const q = store.get('ideaQuery', '');
  const params = new URLSearchParams();
  if (filter !== 'all') params.set('status', filter);
  if (q) params.set('q', q);
  const ideas = await api('GET', 'ideas?' + params);

  view.innerHTML = `
    <h1>Ideas</h1>
    <p class="muted small" style="margin-top:-.25rem">Capture with the bar above. Star the ones with "huh, wait" energy.</p>
    <div class="row" style="margin-bottom:.75rem">
      <input type="search" id="idea-q" class="grow" placeholder="Search" value="${esc(q)}">
      <button id="copy-md" title="Copy as Markdown for the vault Idea-Log">Copy as Markdown</button>
    </div>
    <div class="chips" style="margin-bottom:1rem">${['all', 'starred', ...STATUSES].map((f) =>
      `<button class="chip" data-filter="${f}" aria-pressed="${f === filter}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}</div>
    <section class="card">
      ${ideas.length ? `<ul class="list">${ideas.map(ideaItem).join('')}</ul>` : `<p class="empty-state">${q || filter !== 'all' ? 'No matches.' : 'No ideas yet. Quantity first: type anything above.'}</p>`}
    </section>`;

  $$('[data-filter]').forEach((b) => b.addEventListener('click', () => { store.set('ideaFilter', b.dataset.filter); renderIdeas(); }));
  let qt; $('#idea-q').addEventListener('input', (e) => {
    clearTimeout(qt); qt = setTimeout(() => { store.set('ideaQuery', e.target.value.trim()); renderIdeas().then(() => { const i = $('#idea-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }); }, 250);
  });
  $('#copy-md').addEventListener('click', async () => {
    const md = ideas.map((i) => `- [${i.created_at.slice(0, 10)}] **${i.text}**${i.starred ? ' ⭐' : ''} · ${i.status} · spark`).join('\n');
    try { await navigator.clipboard.writeText(md); toast(`Copied ${ideas.length} idea${ideas.length === 1 ? '' : 's'}`); } catch { toast('Clipboard blocked'); }
  });
  $$('.idea').forEach((li) => {
    const id = li.dataset.id;
    $('.star', li).addEventListener('click', async (e) => {
      const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
      await api('PATCH', 'ideas/' + id, { starred: on }); e.currentTarget.setAttribute('aria-pressed', String(on));
    });
    $('select', li).addEventListener('change', async (e) => {
      await api('PATCH', 'ideas/' + id, { status: e.target.value }); li.classList.toggle('status-picked', e.target.value === 'picked'); toast('Updated');
    });
    $('textarea', li).addEventListener('change', async (e) => { await api('PATCH', 'ideas/' + id, { note: e.target.value }); toast('Note saved'); });
    $('[data-del]', li).addEventListener('click', async () => {
      if (!confirm('Delete this idea? Shelving keeps it for parts.')) return;
      await api('DELETE', 'ideas/' + id); renderIdeas();
    });
  });
}
function ideaItem(i) {
  return `<li class="idea ${i.status === 'picked' ? 'status-picked' : ''}" data-id="${i.id}">
    <button class="ghost star" aria-pressed="${!!i.starred}" aria-label="Star">★</button>
    <div class="body">
      <div>${tagify(i.text)}</div>
      <div class="row small muted" style="margin-top:.25rem">
        <span>${esc(fmtDay(i.created_at.slice(0, 10), { month: 'short', day: 'numeric' }))}</span>
        <select aria-label="Status">${STATUSES.map((s) => `<option ${s === i.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
      </div>
      <details><summary>${i.note ? 'Note' : 'Add a note'}</summary>
        <textarea maxlength="10000" placeholder="Core verb? What would the 5-minute prototype be?">${esc(i.note)}</textarea>
      </details>
    </div>
    <button class="ghost danger small" data-del aria-label="Delete idea">✕</button>
  </li>`;
}

// ---- Log ----
async function renderLog() {
  const month = store.get('logMonth', today().slice(0, 7));
  const from = month + '-01', to = month + '-31';
  const [sessions, s] = await Promise.all([api('GET', `sessions?from=${from}&to=${to}`), api('GET', `stats?from=${from}&to=${to}`)]);
  const shift = (n) => { const d = parse(from); d.setMonth(d.getMonth() + n); return ymd(d).slice(0, 7); };
  const byDay = {}; sessions.forEach((x) => (byDay[x.day] ||= []).push(x));

  view.innerHTML = `
    <div class="row" style="justify-content:space-between;margin-bottom:.75rem">
      <h1 style="margin:0">${esc(parse(from).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</h1>
      <div class="row"><button id="prev" aria-label="Previous month">←</button><button id="next" aria-label="Next month" ${month >= today().slice(0, 7) ? 'disabled' : ''}>→</button></div>
    </div>
    <div class="tiles">
      <div class="tile"><div class="n">${s.days}</div><div class="l">days practiced</div></div>
      <div class="tile"><div class="n">${s.sessions}</div><div class="l">sessions</div></div>
      <div class="tile"><div class="n">${fmtMin(s.minutes)}</div><div class="l">total time</div></div>
      <div class="tile"><div class="n">${s.byMedium.reduce((a, m) => a + m.count, 0)}</div><div class="l">things made</div></div>
    </div>
    ${s.byMedium.length ? `<section class="card"><h2>Output</h2>${bars(s.byMedium)}</section>` : ''}
    <section class="card">
      ${sessions.length ? Object.entries(byDay).map(([d, list]) => `
        <div class="day-head">${esc(fmtDay(d))}</div><ul class="list">${list.map(sessionItem).join('')}</ul>`).join('')
        : '<p class="empty-state">No sessions this month.</p>'}
    </section>`;
  $('#prev').addEventListener('click', () => { store.set('logMonth', shift(-1)); renderLog(); });
  $('#next').addEventListener('click', () => { store.set('logMonth', shift(1)); renderLog(); });
  bindSessionDeletes(renderLog);
}

function bars(rows) {
  const max = Math.max(...rows.map((r) => r.minutes), 1);
  return `<div class="bars">${rows.map((r) => `
    <div class="bar"><span>${esc(r.medium)}</span>
      <div class="track"><div class="fill" style="width:${Math.max(3, (r.minutes / max) * 100)}%"></div></div>
      <span class="muted small">${r.count ? `${r.count} ${esc(r.unit)} · ` : ''}${fmtMin(r.minutes)}</span></div>`).join('')}</div>`;
}

// ---- Week ----
async function renderWeek() {
  const start = store.get('week', monday(today()));
  const [w, ideas] = await Promise.all([api('GET', 'weeks/' + start), api('GET', 'ideas')]);
  const candidates = ideas.filter((i) => i.status === 'seed' || i.id === w.review.picked_idea_id)
    .sort((a, b) => b.starred - a.starred || b.id - a.id);
  const on = new Set(w.practicedDays);
  const isCurrent = start === monday(today());

  view.innerHTML = `
    <div class="row" style="justify-content:space-between;margin-bottom:.75rem">
      <h1 style="margin:0">Week of ${esc(fmtDay(start, { month: 'short', day: 'numeric' }))}</h1>
      <div class="row"><button id="prev" aria-label="Previous week">←</button><button id="next" aria-label="Next week" ${isCurrent ? 'disabled' : ''}>→</button></div>
    </div>
    <section class="card">
      <div class="week-dots">${[0, 1, 2, 3, 4, 5, 6].map((i) => { const d = addDays(start, i);
        return `<div><div class="dot ${on.has(d) ? 'on' : ''}"></div>${esc(fmtDay(d, { weekday: 'short' }))}</div>`; }).join('')}</div>
    </section>
    <div class="tiles">
      <div class="tile"><div class="n">${w.days}</div><div class="l">days practiced</div></div>
      <div class="tile"><div class="n">${w.sessions}</div><div class="l">sessions</div></div>
      <div class="tile"><div class="n">${fmtMin(w.minutes)}</div><div class="l">total time</div></div>
      <div class="tile"><div class="n">${w.ideasCaptured}</div><div class="l">ideas captured</div></div>
    </div>
    ${w.byMedium.length ? `<section class="card"><h2>Output</h2>${bars(w.byMedium)}</section>` : ''}
    <section class="card">
      <h2>This week's prototype</h2>
      <p class="hint" style="margin:0 0 .5rem">Pick the seed with the most "huh, wait" energy. One evening, grey boxes, then a 5-minute spark test.</p>
      <select id="pick"><option value="">Choose an idea</option>${candidates.map((i) =>
        `<option value="${i.id}" ${i.id === w.review.picked_idea_id ? 'selected' : ''}>${i.starred ? '★ ' : ''}${esc(i.text)}</option>`).join('')}</select>
    </section>
    <section class="card">
      <h2>Reflection</h2>
      <textarea id="notes" placeholder="What showed up again? What was fun? What would you try next week?">${esc(w.review.notes)}</textarea>
    </section>`;

  const shift = (n) => { store.set('week', addDays(start, 7 * n)); renderWeek(); };
  $('#prev').addEventListener('click', () => shift(-1));
  $('#next').addEventListener('click', () => shift(1));
  $('#pick').addEventListener('change', async (e) => { await api('PUT', 'weeks/' + start, { picked_idea_id: e.target.value || null }); toast(e.target.value ? 'Picked. Prototype it this week.' : 'Cleared'); });
  $('#notes').addEventListener('change', async (e) => { await api('PUT', 'weeks/' + start, { notes: e.target.value }); toast('Saved'); });
}

// ---- Settings ----
async function renderSettings() {
  const s = await api('GET', 'settings');
  view.innerHTML = `
    <h1>Settings</h1>
    <form id="settings" class="stack">
      <section class="card"><h2>Pre-flight checklist</h2>
        <textarea id="checklist" rows="6">${esc(s.checklist.map((c) => c.text).join('\n'))}</textarea>
        <p class="hint">One per line. Keep it short: friction you remove, not chores you add.</p></section>
      <section class="card"><h2>Mediums</h2>
        <textarea id="mediums" rows="6">${esc(s.mediums.join('\n'))}</textarea></section>
      <section class="card"><h2>Constraints</h2>
        <textarea id="constraints" rows="12">${esc(s.constraints.join('\n'))}</textarea>
        <p class="hint">The 🎲 on Today picks from this list.</p></section>
      <div class="row"><button class="primary" type="submit">Save</button><a href="api/export" download="spark-export.json">Export all data (JSON)</a></div>
    </form>`;
  const lines = (id) => $('#' + id).value.split('\n').map((x) => x.trim()).filter(Boolean);
  $('#settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('PUT', 'settings', { checklist: lines('checklist'), mediums: lines('mediums'), constraints: lines('constraints') });
    toast('Settings saved');
  });
}

// Coming back to the tab on a new day (or after the timer ran out in the background) should refresh Today.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || route() !== 'today') return;
  const tm = store.get('timer', null);
  if (renderedDay !== today() || (tm && tm.endsAt <= Date.now())) go();
});
go();
