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

// ---- photos ----
// Small PNG/WebP files (pixel art exports, screenshots) go up untouched so pixels stay crisp. Anything big
// (phone camera shots) is scaled to 2048px on the long side and re-encoded as JPEG in the browser.
async function prepareImage(file) {
  const small = file.size <= 8e6 && /^image\/(png|webp)$/.test(file.type);
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!bmp) { if (small || file.type === 'image/jpeg') return file; throw new Error(`Can't read ${file.name}`); }
  const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
  if ((small || (file.type === 'image/jpeg' && file.size <= 2e6)) && scale === 1) { bmp.close?.(); return file; }
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', 0.85));
}
async function uploadPhotos(files, { day, sessionId } = {}) {
  let n = 0;
  for (const f of files) {
    try {
      const blob = await prepareImage(f);
      const qs = new URLSearchParams({ day }); if (sessionId) qs.set('session_id', sessionId);
      const res = await fetch('api/photos?' + qs, { method: 'POST', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' }, credentials: 'same-origin' });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.status);
      n++;
    } catch (e) { toast(`Upload failed: ${e.message}`); }
  }
  if (n) toast(`${n} photo${n === 1 ? '' : 's'} added`);
  return n;
}
const photoUrl = (id) => `api/photos/${id}/file`;
// Tiny images (pixel art) get nearest-neighbour scaling instead of blur.
const pxFix = (img) => { if (img.naturalWidth && img.naturalWidth <= 256) img.classList.add('px'); };
document.addEventListener('load', (e) => { if (e.target.tagName === 'IMG' && e.target.dataset.photo) pxFix(e.target); }, true);
const thumb = (p) => `<button type="button" class="thumb" data-open-photo="${p.id}" aria-label="Open photo${p.caption ? ': ' + esc(p.caption) : ''}">
  <img src="${photoUrl(p.id)}" data-photo="${p.id}" alt="${esc(p.caption)}" loading="lazy" decoding="async"></button>`;

function openPhoto(id, list, after) {
  const i = list.findIndex((p) => String(p.id) === String(id)); if (i < 0) return;
  const p = list[i];
  let dlg = $('#lightbox');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'lightbox'; document.body.append(dlg); dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }); }
  const meta = [p.day && fmtDay(p.day, { weekday: 'short', month: 'short', day: 'numeric' }), p.medium, p.count ? `${p.count} ${p.unit}` : ''].filter(Boolean).map(esc).join(' · ');
  dlg.innerHTML = `
    <div class="lb-img"><img src="${photoUrl(p.id)}" data-photo="${p.id}" alt="${esc(p.caption)}"></div>
    <div class="lb-bar">
      <div class="lb-meta">${meta}${p.note ? `<div class="muted small">${esc(p.note)}</div>` : ''}</div>
      <input id="lb-caption" value="${esc(p.caption)}" maxlength="300" placeholder="Caption" aria-label="Caption">
      <div class="lb-actions">
        <button class="icon" id="lb-prev" aria-label="Previous photo" ${i === 0 ? 'disabled' : ''}>←</button>
        <button class="icon" id="lb-next" aria-label="Next photo" ${i === list.length - 1 ? 'disabled' : ''}>→</button>
        <a class="button" href="${photoUrl(p.id)}" target="_blank" rel="noopener">Full size</a>
        <button class="ghost danger" id="lb-del">Delete</button>
        <button class="primary" id="lb-close">Done</button>
      </div>
    </div>`;
  if (!dlg.open) dlg.showModal();
  $('#lb-close', dlg).addEventListener('click', () => dlg.close());
  $('#lb-prev', dlg).addEventListener('click', () => openPhoto(list[i - 1].id, list, after));
  $('#lb-next', dlg).addEventListener('click', () => openPhoto(list[i + 1].id, list, after));
  $('#lb-caption', dlg).addEventListener('change', async (e) => { p.caption = e.target.value; await api('PATCH', 'photos/' + p.id, { caption: p.caption }); toast('Caption saved'); });
  $('#lb-del', dlg).addEventListener('click', async () => {
    if (!confirm('Delete this photo?')) return;
    await api('DELETE', 'photos/' + p.id); dlg.close(); after?.();
  });
}

// ---- quick capture (every screen) ----
$('#capture').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#capture-input'); const text = input.value.trim();
  if (!text) return;
  const saved = await api('POST', 'ideas', { text });
  input.value = ''; toast(saved.areas?.length ? `Idea saved · ${saved.areas.join(', ')}` : 'Idea saved');
  if (route() === 'ideas') renderIdeas();
});

// ---- router ----
const route = () => (location.hash.replace(/^#\/?/, '').split('?')[0] || 'today');
const views = { today: renderToday, ideas: renderIdeas, log: renderLog, gallery: renderGallery, week: renderWeek, settings: renderSettings, plan: renderPlan };
function go() {
  const r = views[route()] ? route() : 'today';
  $$('nav a').forEach((a) => {
    a.classList.toggle('active', a.dataset.nav === r);
    if (a.dataset.nav === r) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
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
    <header class="page-head">
      <h1>${esc(fmtDay(day))}</h1>
      <p class="sub">Small, short, and stop while it's still fun.</p>
    </header>
    ${t.reviewDue ? `<a class="review-banner" href="#/week?w=${t.reviewDue.week}">
      <span class="rb-icon" aria-hidden="true">🔍</span>
      <span class="rb-text"><strong>Your week's ready to review</strong>
        <span>${t.reviewDue.days} day${t.reviewDue.days === 1 ? '' : 's'} · ${t.reviewDue.sessions} session${t.reviewDue.sessions === 1 ? '' : 's'} · ${fmtMin(t.reviewDue.minutes)}${t.reviewDue.made ? ` · ${t.reviewDue.made} made` : ''}. About 15 minutes.</span></span>
      <span class="rb-go" aria-hidden="true">→</span></a>` : ''}
    ${drillCard(t.drills, day)}

    <section class="card step">
      <h2><span class="step-n" aria-hidden="true">1</span>Pre-flight <span class="pill ${ready ? 'done' : ''}" id="pf-count">${done}/${all}</span></h2>
      <ul class="checklist">${t.checklist.map((c) => `
        <li><label><input type="checkbox" data-check="${c.id}" ${c.checked ? 'checked' : ''}><span>${esc(c.text)}</span></label></li>`).join('')}
      </ul>
    </section>

    <section class="card step">
      <h2><span class="step-n" aria-hidden="true">2</span>If-then plan</h2>
      <input id="plan" value="${esc(t.plan)}" maxlength="300" aria-label="If-then plan" placeholder="When I sit down with coffee after work, I will sketch for 10 minutes" enterkeyhint="done">
      <p class="hint">Specific trigger → specific action. Carries over from your last plan.
        ${t.reminder?.enabled ? `Reminder at <a href="#/settings">${esc(t.reminder.time)}</a>.` : '<a href="#/settings">Add a reminder</a>'}</p>
    </section>

    <section class="card step">
      <h2><span class="step-n" aria-hidden="true">3</span>Constraint</h2>
      <div class="constraint ${t.constraint ? '' : 'empty'}" id="constraint-show" aria-live="polite">${t.constraint ? esc(t.constraint) : 'No blank canvases. Roll one or write your own.'}</div>
      <div class="constraint-edit">
        <input id="constraint" value="${esc(t.constraint)}" maxlength="300" placeholder="Write your own" aria-label="Constraint" enterkeyhint="done">
        <button id="roll" title="Random constraint from your list">🎲 Roll</button>
      </div>
      <p class="hint">Want something wilder? <a href="../idea-dice/" target="_blank" rel="noopener">Idea Dice ↗</a></p>
    </section>

    <section class="card step timer" aria-label="Session timer">
      <h2><span class="step-n" aria-hidden="true">4</span>Go</h2>
      <div class="presets" id="presets" role="group" aria-label="Session length">
        ${[10, 15, 25].map((m) => `<button class="chip" data-min="${m}" aria-pressed="${m === preset}">${m} min</button>`).join('')}
        <input type="number" id="custom-min" min="1" max="240" inputmode="numeric" placeholder="other" aria-label="Custom minutes" value="${[10, 15, 25].includes(preset) ? '' : preset}">
      </div>
      <div class="clock" id="clock" role="timer">${pad(preset)}:00</div>
      <div class="timer-actions">
        <button class="primary big" id="start">${ready ? 'Start' : 'Start anyway'}</button>
        <button class="big" id="stop" hidden>Stop and log</button>
        <button class="ghost" id="log-now">Log without timer</button>
      </div>
      ${ready ? '' : '<p class="hint">Pre-flight isn\'t done yet. You can still start; it just gets noted.</p>'}
    </section>

    <section class="card log-card" id="log-card" hidden></section>

    <h2 class="section-label">Done today</h2>
    <section class="card">
      <h2>Sessions <span class="muted small">${t.sessions.length} session${t.sessions.length === 1 ? '' : 's'}</span></h2>
      ${t.sessions.length ? `<ul class="list">${t.sessions.map(sessionItem).join('')}</ul>` : '<p class="empty-state">Nothing yet. 10 minutes counts.</p>'}
    </section>

    <section class="card">
      <h2>This month <span class="muted small">${t.monthDays.length} day${t.monthDays.length === 1 ? '' : 's'} practiced</span></h2>
      ${monthGrid(day, t.monthDays)}
      <p class="hint" style="text-align:center">No streaks here. Missing a day doesn't undo anything.</p>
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
  // Today's plan drill is the constraint unless you've already picked one.
  const drill = t.drills?.items.find((i) => !i.done);
  if (drill && !t.constraint) setConstraint(drill.title);
  $$('[data-drill-done]').forEach((b) => b.addEventListener('click', async () => {
    const done = b.getAttribute('aria-pressed') !== 'true';
    await api('PATCH', 'plan-items/' + b.dataset.drillDone, { done, day });
    if (done) toast('Drill done.'); renderToday();
  }));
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
    const lastMedium = drill?.medium && t.mediums.includes(drill.medium) ? drill.medium : store.get('medium', t.mediums[0]);
    card.innerHTML = `
      <h2>What did you make?</h2>
      <form id="log-form" class="stack">
        <div role="group" aria-labelledby="medium-label"><label id="medium-label">Medium</label><div class="chips" id="mediums">${t.mediums.map((m) =>
          `<button type="button" class="chip" data-medium="${esc(m)}" aria-pressed="${m === lastMedium}">${esc(m)}</button>`).join('')}</div></div>
        <div class="grid2">
          <div><label for="count">How many?</label>
            <div class="row" style="flex-wrap:nowrap"><input type="number" id="count" min="0" value="1" inputmode="numeric" style="width:5.5rem;flex:none">
            <input id="unit" list="units" value="${esc(store.get('unit', 'sketches'))}" class="grow" aria-label="Unit"></div></div>
          <div><label for="minutes">Minutes</label><input type="number" id="minutes" min="0" inputmode="numeric" value="${mins}"></div>
        </div>
        <datalist id="units">${UNITS.map((u) => `<option value="${u}">`).join('')}</datalist>
        <div><label for="note">One thing you noticed <span style="font-weight:400">(optional)</span></label><input id="note" maxlength="2000" placeholder="Silhouettes read better with fewer details"></div>
        <div class="study-box">
          <label class="switch"><input type="checkbox" id="study" ${store.get('study', false) ? 'checked' : ''}><span>Study session <span class="muted">(learned from a video, book or tutorial)</span></span></label>
          <div id="source-wrap" ${store.get('study', false) ? '' : 'hidden'}>
            <label for="source">Studying from</label>
            <input id="source" list="sources" maxlength="500" value="${esc(store.get('source', ''))}" placeholder="Saint11: hue shifting, or a YouTube link" autocomplete="off">
            <datalist id="sources"></datalist>
          </div>
        </div>
        ${drill ? `<label class="switch"><input type="checkbox" id="drill-done" checked><span>Completes today's drill: ${esc(drill.title)}</span></label>` : ''}
        <div><label for="log-photos">Photos <span style="font-weight:400">(optional)</span></label>
          <input type="file" id="log-photos" accept="image/*" multiple></div>
        <div class="log-actions"><button class="primary" type="submit">Log it</button><button type="button" class="ghost" id="log-cancel">Cancel</button></div>
      </form>`;
    let medium = lastMedium;
    $$('#mediums .chip').forEach((b) => b.addEventListener('click', () => {
      medium = b.dataset.medium; $$('#mediums .chip').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    }));
    $('#log-cancel').addEventListener('click', () => { card.hidden = true; });
    $('#study').addEventListener('change', (e) => { $('#source-wrap').hidden = !e.target.checked; if (e.target.checked) $('#source').focus(); });
    api('GET', 'sources').then((list) => { $('#sources').innerHTML = list.map((x) => `<option value="${esc(x)}">`).join(''); }).catch(() => {});
    $('#log-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.submitter; if (btn) btn.disabled = true;
      const unit = $('#unit').value.trim(), study = $('#study').checked, source = $('#source').value.trim();
      const files = [...$('#log-photos').files];
      try {
        const saved = await api('POST', 'sessions', {
          day, medium, minutes: $('#minutes').value, count: $('#count').value, unit,
          constraint: $('#constraint').value, note: $('#note').value, preflight, study, source,
          plan_item_id: drill && $('#drill-done')?.checked ? drill.id : null,
        });
        store.set('medium', medium); store.set('unit', unit); store.set('study', study); if (study) store.set('source', source);
        if (files.length) await uploadPhotos(files, { day, sessionId: saved.id });
        toast('Logged. Nice.'); renderToday();
      } finally { if (btn) btn.disabled = false; }
    });
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('#count').focus({ preventScroll: true });
  }

  bindSessionActions(t.sessions, renderToday);
}

function sessionItem(s) {
  const what = s.count ? `${s.count} ${esc(s.unit)}` : esc(s.unit || 'Session');
  return `<li class="session">
    <div class="body">
      <div class="what">${what} <span class="muted">· ${esc(s.medium)} · ${fmtMin(s.minutes)}</span></div>
      ${s.constraint_text ? `<div class="meta"><span aria-hidden="true">⛓ </span>${esc(s.constraint_text)}</div>` : ''}
      ${s.study ? `<div class="meta study"><span aria-hidden="true">📚 </span>Study${s.source ? ': ' + linkify(s.source) : ''}</div>` : ''}
      ${s.note ? `<div class="note">${esc(s.note)}</div>` : ''}
      ${s.preflight ? '' : '<div class="meta">no pre-flight</div>'}
      <div class="thumbs">${(s.photos || []).map(thumb).join('')}
        <label class="add" title="Add photos"><input type="file" accept="image/*" multiple class="visually-hidden" data-upload-session="${s.id}" data-day="${s.day}"><span aria-hidden="true">+</span><span class="add-label" aria-hidden="true">Photo</span><span class="visually-hidden">Add photos to this session</span></label>
      </div>
    </div>
    <button class="ghost danger icon" data-del-session="${s.id}" aria-label="Delete session" title="Delete">✕</button>
  </li>`;
}
// A source that's a URL becomes a link; anything else (book title, channel name) stays text.
const linkify = (src) => (/^https?:\/\/\S+$/.test(src)
  ? `<a href="${esc(src)}" target="_blank" rel="noopener">${esc(src.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60))}</a>` : esc(src));

function bindSessionActions(sessions, after) {
  $$('[data-del-session]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this session? Its photos stay in the gallery.')) return;
    await api('DELETE', 'sessions/' + b.dataset.delSession); after();
  }));
  $$('[data-upload-session]').forEach((inp) => inp.addEventListener('change', async () => {
    if (await uploadPhotos([...inp.files], { day: inp.dataset.day, sessionId: inp.dataset.uploadSession })) after();
  }));
  const photos = sessions.flatMap((s) => (s.photos || []).map((p) => ({ ...p, medium: s.medium, count: s.count, unit: s.unit, note: s.note })));
  $$('[data-open-photo]').forEach((b) => b.addEventListener('click', () => openPhoto(b.dataset.openPhoto, photos, after)));
}

// ---- plan drills ----
const KIND_LABEL = { build: 'Build', art: 'Art', design: 'Design', milestone: 'Milestone' };
const kindPill = (k) => `<span class="pill kind ${esc(k)}">${KIND_LABEL[k] || esc(k)}</span>`;

function drillCard(p, day) {
  if (!p) return '';
  const ms = p.milestone && !p.items.some((i) => i.id === p.milestone.id) ? p.milestone : null;
  const planId = (p.items[0] || p.milestone).plan_id;
  return `<section class="card drill">
    <h2>${p.items.length ? "Today's drill" : 'No drill today'} <a class="end small" href="#/plan?id=${planId}">Plan →</a></h2>
    ${p.items.map((i) => `<div class="drill-item ${i.done ? 'done' : ''}">
      <div class="drill-meta">${kindPill(i.kind)}<span class="muted small">${esc(i.plan)} · Week ${i.week}${i.weekTitle ? ': ' + esc(i.weekTitle) : ''}</span></div>
      <div class="drill-title">${esc(i.title)}</div>
      ${i.detail ? `<div class="drill-detail">${esc(i.detail)}</div>` : ''}
      <button class="small ${i.done ? 'done' : ''}" data-drill-done="${i.id}" aria-pressed="${i.done}">${i.done ? '✓ Done' : 'Mark done'}</button>
    </div>`).join('')}
    ${p.items.length ? '' : '<p class="hint" style="margin-top:0">Rest day in the plan. A free session still counts.</p>'}
    ${ms ? `<p class="milestone-line"><span aria-hidden="true">🏁 </span>Milestone${ms.day < day ? ' (carried over)' : ` · ${esc(fmtDay(ms.day, { weekday: 'short' }))}`}: <strong>${esc(ms.title)}</strong></p>` : ''}
  </section>`;
}

// One plan item as a list row. A drill whose day passed undone is "skipped" (fine, it doesn't stack);
// a milestone that's past due is "carried over" until it's done.
function planItemRow(i, { edit = false } = {}) {
  const day = today();
  const status = i.done ? '' : i.day === day ? '<span class="pill today">Today</span>'
    : i.day < day ? (i.kind === 'milestone' ? '<span class="pill late">Carried over</span>' : '<span class="pill">Skipped</span>') : '';
  return `<li class="plan-item ${i.done ? 'done' : ''} ${!i.done && i.day < day && i.kind !== 'milestone' ? 'skipped' : ''}" data-item="${i.id}">
    <input type="checkbox" data-item-done="${i.id}" ${i.done ? 'checked' : ''} aria-label="Done: ${esc(i.title)}">
    <div class="body">
      <div class="pi-meta"><span class="pi-day">${esc(fmtDay(i.day, { weekday: 'short', month: 'short', day: 'numeric' }))}</span>${kindPill(i.kind)}${status}</div>
      <div class="pi-title">${esc(i.title)}</div>
      ${i.detail ? `<div class="pi-detail">${esc(i.detail)}</div>` : ''}
      ${edit ? `<details class="pi-edit"><summary>Edit</summary>
        <div class="stack">
          <div class="grid2"><div><label>Day</label><input type="date" data-f="day" value="${esc(i.day)}"></div><div></div></div>
          <div><label>Title</label><input data-f="title" value="${esc(i.title)}" maxlength="300"></div>
          <div><label>Details</label><textarea data-f="detail" maxlength="4000">${esc(i.detail)}</textarea></div>
          <div class="row"><button type="button" class="primary small" data-item-save="${i.id}">Save</button>
            <button type="button" class="ghost danger small" data-item-del="${i.id}">Delete</button></div>
        </div></details>` : ''}
    </div>
  </li>`;
}
function bindPlanItems(after) {
  $$('[data-item-done]').forEach((cb) => cb.addEventListener('change', async () => {
    await api('PATCH', 'plan-items/' + cb.dataset.itemDone, { done: cb.checked, day: today() }); after();
  }));
  $$('[data-item-save]').forEach((b) => b.addEventListener('click', async () => {
    const li = b.closest('.plan-item'); const f = (k) => $(`[data-f="${k}"]`, li).value;
    await api('PATCH', 'plan-items/' + b.dataset.itemSave, { day: f('day'), title: f('title'), detail: f('detail') });
    toast('Saved'); after();
  }));
  $$('[data-item-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this item from the plan?')) return;
    await api('DELETE', 'plan-items/' + b.dataset.itemDel); after();
  }));
}

// ---- Plan ----
async function renderPlan() {
  const id0 = new URLSearchParams(location.hash.split('?')[1] || '').get('id');
  const plans = await api('GET', 'plans');
  const pick = plans.find((p) => String(p.id) === id0) || plans.find((p) => p.active) || plans[0];
  if (!pick) {
    view.innerHTML = `<header class="page-head"><h1>Plan</h1></header>
      <p class="empty-state"><strong>No learning plan yet</strong>Import one in <a href="#/settings">Settings</a>.</p>`;
    return;
  }
  const p = await api('GET', 'plans/' + pick.id);
  const day = today(), mon = monday(day);
  const weeks = {}; p.items.forEach((i) => (weeks[i.week] ||= []).push(i));
  const nums = Object.keys(weeks).map(Number).sort((a, b) => a - b);
  // Open this week's section, or the next one coming up if today is between weeks / before the plan starts.
  const current = nums.find((n) => weeks[n].some((i) => i.day >= mon && i.day <= addDays(mon, 6)))
    ?? nums.find((n) => weeks[n].some((i) => i.day >= day)) ?? nums[nums.length - 1];
  const skipped = p.items.filter((i) => !i.done && i.day < day && i.kind !== 'milestone').length;
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;

  view.innerHTML = `
    <header class="page-head">
      <h1>${esc(p.name)}</h1>
      ${p.idea ? `<p class="sub">For: ${esc(p.idea.text)}</p>` : ''}
    </header>
    ${plans.length > 1 ? `<select id="plan-pick" aria-label="Plan" style="margin-bottom:var(--s3)">${plans.map((x) =>
      `<option value="${x.id}" ${x.id === p.id ? 'selected' : ''}>${esc(x.name)}${x.active ? '' : ' (paused)'}</option>`).join('')}</select>` : ''}
    <section class="card">
      <h2>Progress <span class="muted small">${p.done} of ${p.total} · ${pct}%</span></h2>
      <div class="split-bar" role="img" aria-label="${pct}% done"><div class="fill practice" style="flex:${p.done}"></div><div style="flex:${p.total - p.done}"></div></div>
      <p class="hint">${esc(fmtDay(p.start, { month: 'short', day: 'numeric' }))} – ${esc(fmtDay(p.end, { month: 'short', day: 'numeric' }))}.
        ${skipped ? `${skipped} skipped, and that's fine: missed drills don't stack up. Milestones carry over until done.` : 'Missed drills get skipped, not stacked. Milestones carry over until done.'}</p>
    </section>
    ${nums.map((n) => { const list = weeks[n], d = list.filter((i) => i.done).length;
      return `<details class="card plan-week" ${n === current ? 'open' : ''}>
        <summary><span class="pw-title">Week ${n}${p.weeks[n - 1] ? ': ' + esc(p.weeks[n - 1]) : ''}</span>
          <span class="pill ${d === list.length ? 'done' : ''}">${d}/${list.length}</span></summary>
        <ul class="list plan-items">${list.map((i) => planItemRow(i, { edit: true })).join('')}</ul>
        <details class="pi-edit pi-add"><summary>+ Add to week ${n}</summary>
          <form class="stack" data-add-week="${n}">
            <div class="grid2"><div><label>Day</label><input type="date" name="day" value="${esc(list[list.length - 1].day)}" required></div>
              <div><label>Kind</label><select name="kind">${Object.entries(KIND_LABEL).map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></div></div>
            <div><label>Title</label><input name="title" maxlength="300" required></div>
            <div><label>Details</label><textarea name="detail" maxlength="4000"></textarea></div>
            <div><button class="primary small">Add</button></div>
          </form></details>
      </details>`; }).join('')}`;
  $('#plan-pick')?.addEventListener('change', (e) => { location.hash = '#/plan?id=' + e.target.value; });
  bindPlanItems(renderPlan);
  $$('[data-add-week]').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault(); const d = Object.fromEntries(new FormData(f));
    await api('POST', `plans/${p.id}/items`, { ...d, week: Number(f.dataset.addWeek) }); toast('Added'); renderPlan();
  }));
  if (current !== nums[0]) $('.plan-week[open]')?.scrollIntoView({ block: 'start' });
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
  const area = store.get('ideaArea', '');
  const params = new URLSearchParams();
  if (filter !== 'all') params.set('status', filter);
  if (q) params.set('q', q);
  if (area) params.set('area', area);
  const [ideas, settings] = await Promise.all([api('GET', 'ideas?' + params), api('GET', 'settings')]);
  const areas = settings.areas;

  view.innerHTML = `
    <header class="page-head">
      <h1>Ideas</h1>
      <p class="sub">Games, prints, circuits, anything. Add <span class="tag">#electronics</span> or <span class="tag">#game</span> while typing to tag an area. Star the ones with "huh, wait" energy.</p>
    </header>
    <div class="toolbar">
      <input type="search" id="idea-q" placeholder="Search ideas" aria-label="Search ideas" value="${esc(q)}">
      <select id="idea-area" aria-label="Filter by area"><option value="">All areas</option>${areas.map((a) =>
        `<option ${a === area ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
      <button id="copy-md" title="Copy as Markdown for the vault Idea-Log">Copy as MD</button>
    </div>
    <div class="chips filters" role="group" aria-label="Filter ideas">${['all', 'starred', ...STATUSES].map((f) =>
      `<button class="chip" data-filter="${f}" aria-pressed="${f === filter}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}</div>
    <section class="card">
      ${ideas.length ? `<ul class="list">${ideas.map((i) => ideaItem(i, areas)).join('')}</ul>` : `<p class="empty-state">${q || area || filter !== 'all' ? '<strong>No matches</strong>Try another filter or search.' : '<strong>No ideas yet</strong>Quantity first: type anything into the bar at the top. Sort it out later.'}</p>`}
    </section>`;

  $$('[data-filter]').forEach((b) => b.addEventListener('click', () => { store.set('ideaFilter', b.dataset.filter); renderIdeas(); }));
  $('#idea-area').addEventListener('change', (e) => { store.set('ideaArea', e.target.value); renderIdeas(); });
  let qt; $('#idea-q').addEventListener('input', (e) => {
    clearTimeout(qt); qt = setTimeout(() => { store.set('ideaQuery', e.target.value.trim()); renderIdeas().then(() => { const i = $('#idea-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }); }, 250);
  });
  $('#copy-md').addEventListener('click', async () => {
    const md = ideas.map((i) => `- [${i.created_at.slice(0, 10)}] **${i.text}**${i.starred ? ' ⭐' : ''}${i.areas.length ? ' · ' + i.areas.join(', ') : ''} · ${i.status} · spark`).join('\n');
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
    $$('[data-area]', li).forEach((b) => b.addEventListener('click', async () => {
      b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
      const picked = $$('[data-area]', li).filter((x) => x.getAttribute('aria-pressed') === 'true').map((x) => x.dataset.area);
      const saved = await api('PATCH', 'ideas/' + id, { areas: picked });
      $('.area-pills', li).innerHTML = areaPills(saved.areas);
    }));
    $('[data-del]', li).addEventListener('click', async () => {
      if (!confirm('Delete this idea? Shelving keeps it for parts.')) return;
      await api('DELETE', 'ideas/' + id); renderIdeas();
    });
  });
}
const areaPills = (list) => list.map((a) => `<span class="pill area">${esc(a)}</span>`).join('');
function ideaItem(i, areas) {
  return `<li class="idea ${i.status === 'picked' ? 'status-picked' : ''}" data-id="${i.id}">
    <button class="ghost star icon" aria-pressed="${!!i.starred}" aria-label="Star">★</button>
    <div class="body">
      <div class="text">${tagify(i.text)}</div>
      <div class="idea-meta">
        <span>${esc(fmtDay(i.created_at.slice(0, 10), { month: 'short', day: 'numeric' }))}</span>
        <select aria-label="Status">${STATUSES.map((s) => `<option ${s === i.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
        <span class="area-pills">${areaPills(i.areas)}</span>
      </div>
      <details><summary>${i.note ? 'Note and areas' : 'Add a note or area'}</summary>
        <div class="chips area-chips" role="group" aria-label="Areas">${areas.map((a) =>
          `<button type="button" class="chip small" data-area="${esc(a)}" aria-pressed="${i.areas.includes(a)}">${esc(a)}</button>`).join('')}</div>
        <textarea maxlength="10000" placeholder="What's the smallest version you could make in one evening?">${esc(i.note)}</textarea>
      </details>
    </div>
    <button class="ghost danger icon" data-del aria-label="Delete idea" title="Delete">✕</button>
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
    <header class="page-head split">
      <h1>${esc(parse(from).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</h1>
      <div class="pager"><button class="icon" id="prev" aria-label="Previous month">←</button><button class="icon" id="next" aria-label="Next month" ${month >= today().slice(0, 7) ? 'disabled' : ''}>→</button></div>
    </header>
    <div class="tiles">
      <div class="tile"><div class="n">${s.days}</div><div class="l">days practiced</div></div>
      <div class="tile"><div class="n">${s.sessions}</div><div class="l">sessions</div></div>
      <div class="tile"><div class="n">${fmtMin(s.minutes)}</div><div class="l">total time</div></div>
      <div class="tile"><div class="n">${s.byMedium.reduce((a, m) => a + m.count, 0)}</div><div class="l">things made</div></div>
    </div>
    ${s.byMedium.length ? `<section class="card"><h2>Output</h2>${bars(s.byMedium)}</section>` : ''}
    ${studyCard(s)}
    <section class="card">
      ${sessions.length ? Object.entries(byDay).map(([d, list]) => `
        <div class="day-head">${esc(fmtDay(d))}</div><ul class="list">${list.map(sessionItem).join('')}</ul>`).join('')
        : '<p class="empty-state"><strong>Nothing logged this month</strong><a href="#/today">Start a 10-minute session</a></p>'}
    </section>`;
  $('#prev').addEventListener('click', () => { store.set('logMonth', shift(-1)); renderLog(); });
  $('#next').addEventListener('click', () => { store.set('logMonth', shift(1)); renderLog(); });
  bindSessionActions(sessions, renderLog);
}

function studyCard(s) {
  if (!s.studySessions) return '';
  const practice = s.minutes - s.studyMinutes;
  return `<section class="card"><h2>Study vs. practice <span class="muted small">${s.studySessions} study session${s.studySessions === 1 ? '' : 's'}</span></h2>
    <div class="split-bar" role="img" aria-label="${fmtMin(s.studyMinutes)} in study sessions, ${fmtMin(practice)} pure practice">
      <div class="fill study" style="flex:${s.studyMinutes}"></div><div class="fill practice" style="flex:${practice}"></div></div>
    <div class="row small muted" style="justify-content:space-between"><span>📚 Study ${fmtMin(s.studyMinutes)}</span><span>Practice ${fmtMin(practice)}</span></div>
    ${s.sources.length ? `<h3 class="sources-h">Learning from</h3><ul class="sources">${s.sources.map((x) =>
      `<li><span>${linkify(x.source)}</span><span class="muted small">${x.sessions}× · ${fmtMin(x.minutes)}</span></li>`).join('')}</ul>` : ''}
  </section>`;
}

function bars(rows) {
  const max = Math.max(...rows.map((r) => r.minutes), 1);
  return `<div class="bars">${rows.map((r) => `
    <div class="bar"><span>${esc(r.medium)}</span>
      <div class="track"><div class="fill" style="width:${Math.max(3, (r.minutes / max) * 100)}%"></div></div>
      <span class="muted small">${r.count ? `${r.count} ${esc(r.unit)} · ` : ''}${fmtMin(r.minutes)}</span></div>`).join('')}</div>`;
}

// ---- Gallery ----
async function renderGallery() {
  const month = store.get('galleryMonth', today().slice(0, 7));
  const from = month + '-01', to = month + '-31';
  const photos = await api('GET', `photos?from=${from}&to=${to}`);
  const shift = (n) => { const d = parse(from); d.setMonth(d.getMonth() + n); return ymd(d).slice(0, 7); };
  const isCurrent = month >= today().slice(0, 7);

  view.innerHTML = `
    <header class="page-head split">
      <h1>${esc(parse(from).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</h1>
      <div class="pager"><button class="icon" id="prev" aria-label="Previous month">←</button><button class="icon" id="next" aria-label="Next month" ${isCurrent ? 'disabled' : ''}>→</button></div>
    </header>
    <p class="sub" style="margin-top:-.5rem">Everything you made. Flip back a few months to see how far you've come.</p>
    <div class="gallery">
      ${isCurrent ? `<label class="add" title="Add photos for today"><input type="file" accept="image/*" multiple class="visually-hidden" id="gallery-add"><span aria-hidden="true">+</span><span class="visually-hidden">Add photos for today</span></label>` : ''}
      ${photos.map((p) => `<figure>${thumb(p)}${p.caption || p.medium ? `<figcaption>${esc(p.caption || p.medium)}</figcaption>` : ''}</figure>`).join('')}
    </div>
    ${photos.length ? '' : `<p class="empty-state"><strong>No photos this month</strong>Snap your sketchbook or export a sprite when you log a session.</p>`}`;
  $('#prev').addEventListener('click', () => { store.set('galleryMonth', shift(-1)); renderGallery(); });
  $('#next').addEventListener('click', () => { store.set('galleryMonth', shift(1)); renderGallery(); });
  $('#gallery-add')?.addEventListener('change', async (e) => { if (await uploadPhotos([...e.target.files], { day: today() })) renderGallery(); });
  $$('[data-open-photo]').forEach((b) => b.addEventListener('click', () => openPhoto(b.dataset.openPhoto, photos, renderGallery)));
}

// ---- Week ----
async function renderWeek() {
  // #/week?w=YYYY-MM-DD (from the review banner or push) jumps to that week.
  const w0 = new URLSearchParams(location.hash.split('?')[1] || '').get('w');
  if (w0 && /^\d{4}-\d{2}-\d{2}$/.test(w0)) { store.set('week', monday(w0)); history.replaceState(null, '', '#/week'); }
  const start = store.get('week', monday(today()));
  const [w, ideas] = await Promise.all([api('GET', 'weeks/' + start), api('GET', 'ideas')]);
  const candidates = ideas.filter((i) => i.status === 'seed' || i.id === w.review.picked_idea_id)
    .sort((a, b) => b.starred - a.starred || b.id - a.id);
  const on = new Set(w.practicedDays);
  const isCurrent = start === monday(today());

  view.innerHTML = `
    <header class="page-head split">
      <h1>Week of ${esc(fmtDay(start, { month: 'short', day: 'numeric' }))}</h1>
      <div class="pager"><button class="icon" id="prev" aria-label="Previous week">←</button><button class="icon" id="next" aria-label="Next week" ${isCurrent ? 'disabled' : ''}>→</button></div>
    </header>
    <section class="card">
      <div class="week-dots">${[0, 1, 2, 3, 4, 5, 6].map((i) => { const d = addDays(start, i);
        return `<div><div class="dot ${on.has(d) ? 'on' : ''}"></div>${esc(fmtDay(d, { weekday: 'short' }))}<span class="visually-hidden">${on.has(d) ? ': practiced' : ''}</span></div>`; }).join('')}</div>
    </section>
    <div class="tiles">
      <div class="tile"><div class="n">${w.days}</div><div class="l">days practiced</div></div>
      <div class="tile"><div class="n">${w.sessions}</div><div class="l">sessions</div></div>
      <div class="tile"><div class="n">${fmtMin(w.minutes)}</div><div class="l">total time</div></div>
      <div class="tile"><div class="n">${w.ideasCaptured}</div><div class="l">ideas captured</div></div>
    </div>
    ${w.byMedium.length ? `<section class="card"><h2>Output</h2>${bars(w.byMedium)}</section>` : ''}
    ${studyCard(w)}
    ${w.planItems.length ? `<section class="card">
      <h2>Plan <a class="end small" href="#/plan?id=${w.planItems[0].plan_id}">Whole plan →</a></h2>
      <ul class="list plan-items">${w.planItems.map((i) => planItemRow(i)).join('')}</ul>
    </section>` : ''}
    <section class="card">
      <h2>This week's project</h2>
      <p class="hint" style="margin:0 0 .75rem">Pick the seed with the most "huh, wait" energy and make the smallest version in one evening: grey boxes for a game, a breadboard for electronics, a test print for 3D. Then 5 minutes with it: spark or shelve.</p>
      <select id="pick" aria-label="This week's project"><option value="">Choose an idea</option>${candidates.map((i) =>
        `<option value="${i.id}" ${i.id === w.review.picked_idea_id ? 'selected' : ''}>${i.starred ? '★ ' : ''}${esc(i.text)}${i.areas.length ? ' (' + esc(i.areas.join(', ')) + ')' : ''}</option>`).join('')}</select>
    </section>
    <section class="card">
      <h2>Reflection</h2>
      <p class="hint" style="margin:0 0 .75rem">Look at the gallery, read your notes in a row, then three lines. Saving this clears the review reminder.</p>
      <textarea id="notes" aria-label="Reflection" placeholder="Got better at: …&#10;Keeps going wrong: …&#10;Next week's focus: …">${esc(w.review.notes)}</textarea>
    </section>`;

  const shift = (n) => { store.set('week', addDays(start, 7 * n)); renderWeek(); };
  $('#prev').addEventListener('click', () => shift(-1));
  $('#next').addEventListener('click', () => shift(1));
  $('#pick').addEventListener('change', async (e) => { await api('PUT', 'weeks/' + start, { picked_idea_id: e.target.value || null }); toast(e.target.value ? 'Picked. Make the smallest version this week.' : 'Cleared'); });
  $('#notes').addEventListener('change', async (e) => { await api('PUT', 'weeks/' + start, { notes: e.target.value }); toast('Saved'); });
  bindPlanItems(renderWeek);
}

// ---- Settings ----
async function renderSettings() {
  const [s, plans] = await Promise.all([api('GET', 'settings'), api('GET', 'plans')]);
  view.innerHTML = `
    <header class="page-head"><h1>Settings</h1></header>
    <form id="settings">
      <section class="card"><h2>Daily reminder</h2>
        ${s.reminderConfigured ? '' : '<p class="hint" style="margin-top:0">ntfy isn\'t configured on the server, so reminders can\'t be sent yet.</p>'}
        <label class="switch"><input type="checkbox" id="rem-on" ${s.reminder.enabled ? 'checked' : ''}><span>Push a nudge to my phone at my if-then time</span></label>
        <div class="rem-grid">
          <div><label for="rem-time">Time</label><input type="time" id="rem-time" value="${esc(s.reminder.time)}" required></div>
          <div role="group" aria-labelledby="rem-days-l"><label id="rem-days-l">Days</label>
            <div class="chips rem-days">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<button type="button" class="chip day" data-day="${d}" aria-pressed="${s.reminder.days.includes(d)}">${'SMTWTFS'[d]}<span class="visually-hidden">${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d]}</span></button>`).join('')}</div></div>
        </div>
        <label class="switch"><input type="checkbox" id="rem-skip" ${s.reminder.skipIfPracticed ? 'checked' : ''}><span>Skip it if I've already logged a session that day</span></label>
        <div class="row"><button type="button" id="rem-test" ${s.reminderConfigured ? '' : 'disabled'}>Send a test</button>
          <span class="hint" style="margin:0">Arrives in ntfy on the <strong>homelab</strong> topic, with your if-then plan and today's constraint.</span></div>
      </section>
      <section class="card"><h2>Weekly review</h2>
        <label class="switch"><input type="checkbox" id="rev-on" ${s.review.enabled ? 'checked' : ''}><span>Remind me to review my week (push + a banner on Today until I write the reflection)</span></label>
        <div class="rem-grid">
          <div><label for="rev-day">Day</label><select id="rev-day">${[0, 1, 2, 3, 4, 5, 6].map((d) =>
            `<option value="${d}" ${d === s.review.day ? 'selected' : ''}>${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d]}</option>`).join('')}</select></div>
          <div><label for="rev-time">Time</label><input type="time" id="rev-time" value="${esc(s.review.time)}" required></div>
        </div>
        <p class="hint">Saturday or Sunday reviews the week that's ending; a weekday reviews last week.</p>
        <div class="row"><button type="button" id="rev-test" ${s.reminderConfigured ? '' : 'disabled'}>Send a test</button></div>
      </section>
      <section class="card"><h2><label for="checklist">Pre-flight checklist</label></h2>
        <textarea id="checklist" rows="6">${esc(s.checklist.map((c) => c.text).join('\n'))}</textarea>
        <p class="hint">One per line. Keep it short: friction you remove, not chores you add.</p></section>
      <section class="card"><h2><label for="mediums">Mediums</label></h2>
        <textarea id="mediums" rows="6">${esc(s.mediums.join('\n'))}</textarea></section>
      <section class="card"><h2><label for="areas">Idea areas</label></h2>
        <textarea id="areas" rows="6">${esc(s.areas.join('\n'))}</textarea>
        <p class="hint">One per line. Typing <span class="tag">#name</span> (no spaces, or a unique start like <span class="tag">#3d</span>) in an idea tags it.</p></section>
      <section class="card"><h2><label for="constraints">Constraints</label></h2>
        <textarea id="constraints" rows="12">${esc(s.constraints.join('\n'))}</textarea>
        <p class="hint">The 🎲 on Today picks from this list.</p></section>
      <div class="form-actions"><button class="primary" type="submit">Save</button><a href="api/export" download="spark-export.json">Export all data (JSON)</a></div>
    </form>
    <section class="card"><h2>Learning plans</h2>
      ${plans.length ? `<ul class="list">${plans.map((p) => `<li class="row plan-row">
        <a class="grow" href="#/plan?id=${p.id}">${esc(p.name)}</a><span class="muted small">${p.done}/${p.total}</span>
        <label class="switch" style="margin:0"><input type="checkbox" data-plan-active="${p.id}" ${p.active ? 'checked' : ''}><span>On Today</span></label>
        <button class="ghost danger icon" data-plan-del="${p.id}" aria-label="Delete plan ${esc(p.name)}">✕</button></li>`).join('')}</ul>`
        : '<p class="hint" style="margin-top:0">No plans yet.</p>'}
      <details class="pi-edit" style="margin-top:var(--s3)"><summary>Import a plan (JSON)</summary>
        <textarea id="plan-json" rows="8" spellcheck="false" placeholder='{"name": "…", "weeks": [{"title": "…", "items": [{"day": "2027-01-04", "kind": "build", "title": "…", "detail": "…", "medium": "Electronics"}]}]}'></textarea>
        <p class="hint">Kinds: build, art, design, milestone. Ask Claude to write one for a project.</p>
        <button type="button" id="plan-import">Import</button>
      </details>
    </section>`;
  $$('[data-plan-active]').forEach((cb) => cb.addEventListener('change', async () => {
    await api('PATCH', 'plans/' + cb.dataset.planActive, { active: cb.checked }); toast(cb.checked ? 'Plan shows on Today' : 'Plan paused');
  }));
  $$('[data-plan-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this plan and its progress? Sessions you logged stay.')) return;
    await api('DELETE', 'plans/' + b.dataset.planDel); renderSettings();
  }));
  $('#plan-import').addEventListener('click', async () => {
    let body; try { body = JSON.parse($('#plan-json').value); } catch { toast("That isn't valid JSON"); return; }
    const p = await api('POST', 'plans', body); toast(`Imported ${p.total} items`); location.hash = '#/plan?id=' + p.id;
  });
  const lines = (id) => $('#' + id).value.split('\n').map((x) => x.trim()).filter(Boolean);
  $$('.chip.day').forEach((b) => b.addEventListener('click', () => b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'))));
  $('#rem-test').addEventListener('click', async () => { await api('POST', 'reminder/test'); toast('Test sent. Check your phone.'); });
  $('#rev-test').addEventListener('click', async () => { await api('POST', 'review/test'); toast('Test sent. Check your phone.'); });
  $('#settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('PUT', 'settings', {
      checklist: lines('checklist'), mediums: lines('mediums'), constraints: lines('constraints'), areas: lines('areas'),
      reminder: { enabled: $('#rem-on').checked, time: $('#rem-time').value, skipIfPracticed: $('#rem-skip').checked,
        days: $$('.chip.day').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => Number(b.dataset.day)) },
      review: { enabled: $('#rev-on').checked, day: Number($('#rev-day').value), time: $('#rev-time').value },
    });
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
