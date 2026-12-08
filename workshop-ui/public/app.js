// PremiumPay workshop UI: one content source, four views.
//   #/                     home: agenda with live "now / next", entry points
//   #/guide/<id>           attendee guide: the whole session as a page, Option A/B, checkboxes, live panels
//   #/present/<id>/<n>     presenter: one slide per screen, agenda clock, notes drawer, overview
//   #/speaker              speaker console (second window): current + next slide, notes, timers
// No framework and no build: plain ES modules served by server/server.ts.
import { mountPanels } from './panels.js';

const app = document.getElementById('app');
const store = {
  get(k, d) {
    try {
      const v = JSON.parse(localStorage.getItem(k));
      return v ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    localStorage.setItem(k, JSON.stringify(v));
  },
};
const DEFAULTS = { option: 'both', offset: 0, rehearsal: '', rehearsalSetAt: 0, notes: false };
const S = { agenda: [], cache: new Map(), settings: { ...DEFAULTS, ...store.get('pp-settings', {}) } };
let cleanup = [];
const onCleanup = (f) => cleanup.push(f);
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('pp-deck') : null;

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---- clock and schedule ---------------------------------------------------------
function now() {
  const s = S.settings;
  if (s.rehearsal && /^\d\d?:\d\d$/.test(s.rehearsal)) {
    const [h, m] = s.rehearsal.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return new Date(d.getTime() + (Date.now() - (s.rehearsalSetAt || Date.now())));
  }
  return new Date();
}
function at(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m + Number(S.settings.offset || 0), 0, 0);
  return d;
}
export const slot = (s) => ({ start: at(s.start), end: at(s.end) });
const hm = (d) => d.toTimeString().slice(0, 5);
const mins = (ms) => Math.round(ms / 60000);
function schedule() {
  const n = now();
  const current = S.agenda.find((s) => slot(s).start <= n && n < slot(s).end) ?? null;
  const next = S.agenda.find((s) => slot(s).start > n) ?? null;
  return { n, current, next };
}
function slotText() {
  const { n, current, next } = schedule();
  if (current) return `<span class="slot">Now: ${esc(current.title)} · <b>${mins(slot(current).end - n)} min</b> left</span>`;
  if (next) return `<span class="slot">Next: ${esc(next.title)} at ${hm(slot(next).start)}</span>`;
  return '<span class="slot">Workshop day is over</span>';
}
/** Presenter status for the session on screen versus the agenda. */
function paceText(ses) {
  const n = now();
  const { start, end } = slot(ses);
  if (n < start) return `<span class="ok">starts ${hm(start)} (${mins(start - n)} min)</span>`;
  if (n < end) return `<span class="ok">${mins(end - n)} min left</span>`;
  return `<span class="late">${mins(n - end)} min over (ended ${hm(end)})</span>`;
}

// ---- data -----------------------------------------------------------------------
async function loadAgenda() {
  if (!S.agenda.length) S.agenda = (await (await fetch('/api/agenda')).json()).agenda;
  return S.agenda;
}
function session(id) {
  if (!S.cache.has(id)) {
    S.cache.set(id, fetch(`/api/session/${encodeURIComponent(id)}`).then(async (r) => {
      if (!r.ok) throw new Error((await r.json()).error);
      return r.json();
    }));
  }
  return S.cache.get(id);
}
export async function api(name, body) {
  const r = await fetch(`/api/live/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j;
}
const indexOf = (id) => S.agenda.findIndex((s) => s.id === id);

// ---- decoration: copy buttons, highlighting, tasks --------------------------------
const KW = {
  ts: 'const|let|var|function|return|async|await|if|else|for|of|in|new|throw|try|catch|export|import|from|type|interface|class|extends|this|null|undefined|true|false|while|break|continue|switch|case|default',
  sql: 'SELECT|FROM|WHERE|AND|OR|NOT|IN|AS|ON|JOIN|LEFT|NEST|UNNEST|GROUP|BY|ORDER|LIMIT|WITH|CASE|WHEN|THEN|ELSE|END|CREATE|INDEX|PRIMARY|IF|EXISTS|FUNCTION|REPLACE|LANGUAGE|JAVASCRIPT|RAW|META|OVER|PARTITION|DESC|ASC|BUILD|DISTINCT|ARRAY|FOR|NULL|TRUE|FALSE|VALUED|IS|INSERT|UPDATE|DELETE|EXECUTE',
  bash: 'cd|export|npm|run|node|docker|compose|cbexport|cbq|mongosh|atlas|curl|git|bash|source|set|if|then|fi|for|do|done',
};
KW.js = KW.ts;
function highlight(code, lang) {
  const kw = KW[lang] ? new RegExp(`^(?:${KW[lang]})$`, lang === 'sql' ? 'i' : '') : null;
  const comment = lang === 'sql' ? '--[^\\n]*' : lang === 'bash' || lang === 'ini' || lang === 'yaml' ? '#[^\\n]*' : '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/';
  const re = new RegExp(`(${comment})|("(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(\\b\\d+(?:\\.\\d+)?\\b)|([A-Za-z_$][\\w$]*)`, 'g');
  let out = '';
  let last = 0;
  for (const m of code.matchAll(re)) {
    out += esc(code.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1]) out += `<span class="tok-c">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="tok-s">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="tok-n">${esc(m[3])}</span>`;
    else out += kw && kw.test(m[4]) ? `<span class="tok-k">${esc(m[4])}</span>` : esc(m[4]);
  }
  return out + esc(code.slice(last));
}
function decorate(root) {
  for (const fig of root.querySelectorAll('figure.code')) {
    const code = fig.querySelector('pre code');
    if (!code || fig.dataset.done) continue;
    fig.dataset.done = '1';
    const lang = fig.dataset.lang;
    const text = code.textContent;
    if (lang !== 'text' && text.length < 40000) code.innerHTML = highlight(text, lang === 'sh' || lang === 'shell' ? 'bash' : lang);
    const b = document.createElement('button');
    b.className = 'copy';
    b.textContent = 'Copy';
    b.onclick = async () => {
      await navigator.clipboard?.writeText(text).catch(() => undefined);
      b.textContent = 'Copied';
      setTimeout(() => (b.textContent = 'Copy'), 1200);
    };
    fig.appendChild(b);
  }
  const done = store.get('pp-tasks', {});
  for (const cb of root.querySelectorAll('input.task')) {
    cb.checked = !!done[cb.dataset.task];
    cb.onchange = () => {
      const d = store.get('pp-tasks', {});
      if (cb.checked) d[cb.dataset.task] = true;
      else delete d[cb.dataset.task];
      store.set('pp-tasks', d);
      document.querySelectorAll('[data-prog]').forEach(updateProg);
    };
  }
}
function progressOf(meta, total) {
  const d = store.get('pp-tasks', {});
  const n = Object.keys(d).filter((k) => k.startsWith(`${meta.id}:`)).length;
  return total ? `${n}/${total} done` : '';
}
function updateProg(el) {
  const meta = S.agenda.find((s) => s.id === el.dataset.prog);
  const total = Number(el.dataset.total || 0);
  if (meta && total) el.textContent = progressOf(meta, total);
}
function bodyClass(view) {
  document.body.className = `view-${view} opt-${S.settings.option}${view === 'present' ? ' presenting' : ''}`;
}

// ---- chrome -----------------------------------------------------------------------
function topbar() {
  const o = S.settings.option;
  return `<header class="topbar">
    <a class="brand" href="#/"><span>PremiumPay</span><span class="muted" style="color:#8aa3ad;font-weight:400">·</span><span class="cb">Couchbase</span><span class="arrow">→</span><span>MongoDB Atlas</span></a>
    <span class="spacer"></span>
    <span class="clock"><span class="time" id="clock-time"></span><span id="clock-slot"></span></span>
    <span class="seg" title="Which Couchbase environment do you use?">
      <button data-opt="a" class="${o === 'a' ? 'on' : ''}">A · Capella</button><button data-opt="b" class="${o === 'b' ? 'on' : ''}">B · EE</button><button data-opt="both" class="${o === 'both' ? 'on' : ''}">Both</button>
    </span>
    <button class="iconbtn" id="settings-btn" title="Settings">⚙ Settings</button>
  </header>`;
}
function bindTopbar() {
  const tick = () => {
    const t = document.getElementById('clock-time');
    if (!t) return;
    t.textContent = now().toTimeString().slice(0, 8);
    document.getElementById('clock-slot').innerHTML = slotText();
  };
  tick();
  const iv = setInterval(tick, 1000);
  onCleanup(() => clearInterval(iv));
  for (const b of document.querySelectorAll('[data-opt]')) {
    b.onclick = () => {
      saveSettings({ option: b.dataset.opt });
      document.querySelectorAll('[data-opt]').forEach((x) => x.classList.toggle('on', x === b));
      bodyClass(document.body.classList.contains('view-guide') ? 'guide' : 'home');
    };
  }
  document.getElementById('settings-btn').onclick = openSettings;
}
function saveSettings(patch) {
  S.settings = { ...S.settings, ...patch };
  store.set('pp-settings', S.settings);
}
function openSettings() {
  const s = S.settings;
  const d = document.createElement('dialog');
  d.innerHTML = `<form class="dlg" method="dialog">
    <h3>Settings</h3>
    <label>Couchbase environment (Option call-outs)</label>
    <div class="hint">A = Capella free tier + shared cluster, B = instructor-hosted Enterprise Edition 8.0 VM.</div>
    <select name="option"><option value="both">Show both</option><option value="a">A · Capella</option><option value="b">B · Enterprise Edition</option></select>
    <label>Schedule offset (minutes)</label>
    <div class="hint">Started late? Shift every agenda slot, e.g. 10.</div>
    <input type="number" name="offset" value="${Number(s.offset) || 0}">
    <label>Rehearsal clock (HH:MM)</label>
    <div class="hint">Pretend it is this time now (dry runs). Empty = real time.</div>
    <input type="text" name="rehearsal" placeholder="10:20" value="${esc(s.rehearsal)}">
    <label><input type="checkbox" name="notes" ${s.notes ? 'checked' : ''}> Show instructor notes in the guide</label>
    <label><input type="checkbox" name="resetTasks"> Clear my lab checkboxes</label>
    <div class="row"><button class="btn secondary" value="cancel">Cancel</button><button class="btn" value="ok">Save</button></div>
  </form>`;
  document.body.appendChild(d);
  d.querySelector('[name=option]').value = s.option;
  d.addEventListener('close', () => {
    if (d.returnValue === 'ok') {
      const f = new FormData(d.querySelector('form'));
      const rehearsal = String(f.get('rehearsal') || '').trim();
      saveSettings({ option: f.get('option'), offset: Number(f.get('offset') || 0), rehearsal, rehearsalSetAt: rehearsal !== s.rehearsal ? Date.now() : s.rehearsalSetAt, notes: f.get('notes') === 'on' });
      if (f.get('resetTasks') === 'on') store.set('pp-tasks', {});
      render();
    }
    d.remove();
  });
  d.showModal();
}

// ---- home --------------------------------------------------------------------------
async function renderHome() {
  bodyClass('home');
  const { current, next } = schedule();
  const start = current ?? next ?? S.agenda[0];
  const rows = S.agenda.map((s) => {
    const { start: a, end: b } = slot(s);
    const n = now();
    const status = s === current ? '<span class="pill now">Now</span>' : s === next ? '<span class="pill next">Next</span>' : n >= b ? '<span class="pill done">Done</span>' : '';
    const brk = s.kind === 'break';
    return `<tr class="${brk ? 'break' : ''} ${s === current ? 'now' : ''}">
      <td class="time">${esc(s.start)}–${esc(s.end)}</td>
      <td><b>${esc(s.title)}</b>${s.summary ? `<div class="summary">${esc(s.summary)}</div>` : ''}</td>
      <td>${s.type ? `<span class="pill ${s.kind === 'lab' ? 'lab' : ''}">${esc(s.type)}</span>` : ''}</td>
      <td>${status}</td>
      <td class="links">${brk ? '' : `<a href="#/guide/${s.id}">Guide</a><a href="#/present/${s.id}">Present</a>`}</td>
    </tr>`;
  }).join('');
  app.innerHTML = `${topbar()}<main class="home">
    <section class="hero">
      <div class="eyebrow">One-day hands-on workshop · developers</div>
      <h1>Migrating PremiumPay, an insurance payments platform, from Couchbase Server 8.0 to MongoDB Atlas</h1>
      <p>Every session of the day in one place. Slides for the presenter, a step-by-step guide for attendees, and live demos that run the workshop's real code on a seeded offline dataset (no cluster or network needed).</p>
    </section>
    <section class="modes">
      <a class="mode" href="#/guide/${start.id}"><div class="eyebrow">Attendees</div><h2>Open the guide →</h2><p>Read along, copy commands, tick off lab steps, try the live demos. Pick your environment (Option A Capella or B Enterprise Edition) at the top.</p></a>
      <a class="mode" href="#/present/${start.id}"><div class="eyebrow">Instructor</div><h2>Present →</h2><p>Full-screen slides with the agenda clock. <kbd>←</kbd> <kbd>→</kbd> navigate, <kbd>N</kbd> notes, <kbd>S</kbd> speaker console, <kbd>O</kbd> overview, <kbd>F</kbd> full screen, <kbd>?</kbd> help.</p></a>
    </section>
    <h2>Agenda</h2>
    <table class="agenda"><thead><tr><th>Time</th><th>Session</th><th>Type</th><th></th><th></th></tr></thead><tbody>${rows}</tbody></table>
  </main>`;
  bindTopbar();
}

// ---- guide ---------------------------------------------------------------------------
async function renderGuide(id) {
  bodyClass('guide');
  const meta = S.agenda.find((s) => s.id === id);
  if (!meta) return (location.hash = '#/');
  const ses = await session(id);
  const k = indexOf(id);
  const prev = S.agenda[k - 1];
  const next = S.agenda[k + 1];
  const { current } = schedule();
  const side = S.agenda.map((s) => `<a href="#/guide/${s.id}" class="${s.id === id ? 'active' : ''} ${s.kind === 'break' ? 'break' : ''}">
      <span class="t">${esc(s.start)}</span><span>${esc(s.title)}${s === current ? '<span class="now-dot" title="on the agenda now"></span>' : ''}<span class="prog" data-prog="${s.id}" data-total="${s.id === id ? ses.tasks : 0}"></span></span></a>`).join('');
  const body = ses.slides.map((sl, i) => `<section class="g-slide ${esc(sl.cls)}" id="s-${i + 1}">${sl.html}${S.settings.notes && sl.notes ? `<details class="notes"><summary>Instructor notes</summary>${sl.notes}</details>` : ''}</section>`).join('');
  app.innerHTML = `${topbar()}<div class="guide">
    <nav class="side">${side}</nav>
    <main class="doc content">
      <div class="doc-head">
        <div class="meta"><span class="mono">${esc(ses.start)}–${esc(ses.end)}</span><span class="pill ${ses.kind === 'lab' ? 'lab' : ''}">${esc(ses.type)}</span>${ses.tasks ? `<span class="progress-mini" data-prog="${ses.id}" data-total="${ses.tasks}"></span>` : ''}</div>
        <h1>${esc(ses.title)}</h1>
        ${ses.summary ? `<div class="muted">${esc(ses.summary)}</div>` : ''}
        <div class="actions"><a class="btn" href="#/present/${id}">▶ Present this session</a>${prev ? `<a class="btn secondary" href="#/guide/${prev.id}">← ${esc(prev.title)}</a>` : ''}${next ? `<a class="btn secondary" href="#/guide/${next.id}">${esc(next.title)} →</a>` : ''}</div>
      </div>
      ${body}
      <div class="doc-foot">${prev ? `<a class="btn secondary" href="#/guide/${prev.id}">← ${esc(prev.title)}</a>` : '<span></span>'}${next ? `<a class="btn" href="#/guide/${next.id}">Next: ${esc(next.title)} →</a>` : ''}</div>
    </main>
  </div>`;
  bindTopbar();
  const main = app.querySelector('main.doc');
  decorate(main);
  document.querySelectorAll('[data-prog]').forEach(updateProg);
  mountPanels(main, { api, session: ses, view: 'guide', agenda: S.agenda, now, slot });
  window.scrollTo(0, 0);
}

// ---- presenter ------------------------------------------------------------------------
async function renderPresent(id, n) {
  bodyClass('present');
  let ses = await session(id);
  let i = Math.min(Math.max(1, Number(n) || 1), ses.slides.length) - 1;
  app.innerHTML = `<div class="deck">
    <div class="stage"><div class="frame"><div class="slide"></div></div></div>
    <div class="deck-progress"><div></div></div>
    <div class="deck-bar">
      <button data-a="home" title="Home (G)">⌂</button>
      <span class="sess"></span><span class="num"></span>
      <span class="spacer"></span>
      <span class="pace"></span>
      <span class="mono" id="deck-time"></span>
      <button data-a="prev" title="Previous (←)">←</button><button data-a="next" title="Next (→)">→</button>
      <button data-a="notes" title="Speaker notes (N)">Notes</button><button data-a="speaker" title="Speaker console (S)">Console</button><button data-a="overview" title="Overview (O)">Overview</button><button data-a="full" title="Full screen (F)">⛶</button><button data-a="help" title="Help (?)">?</button>
    </div></div>`;
  const stage = app.querySelector('.stage');
  const frame = app.querySelector('.frame');
  const slideEl = app.querySelector('.slide');
  const bar = app.querySelector('.deck-bar');
  let drawer = null;
  let overlay = null;
  let black = null;

  const fit = () => {
    const w = Math.min(stage.clientWidth - 24, ((stage.clientHeight - 24) * 16) / 9);
    frame.style.width = `${w}px`;
    frame.style.fontSize = `${w / 64}px`;
  };
  const tick = () => {
    bar.querySelector('#deck-time').textContent = now().toTimeString().slice(0, 5);
    bar.querySelector('.pace').innerHTML = paceText(ses);
  };
  const show = () => {
    const sl = ses.slides[i];
    slideEl.className = `slide ${sl.cls}`;
    slideEl.innerHTML = `<div class="content">${sl.html}</div>`;
    slideEl.scrollTop = 0;
    decorate(slideEl);
    mountPanels(slideEl, { api, session: ses, view: 'present', agenda: S.agenda, now, slot });
    bar.querySelector('.sess').textContent = ses.title;
    bar.querySelector('.num').textContent = `${i + 1} / ${ses.slides.length}`;
    app.querySelector('.deck-progress > div').style.width = `${((i + 1) / ses.slides.length) * 100}%`;
    history.replaceState(null, '', `#/present/${ses.id}/${i + 1}`);
    if (drawer) drawer.innerHTML = notesHtml();
    channel?.postMessage({ t: 'at', id: ses.id, n: i + 1 });
    tick();
  };
  const notesHtml = () => `<div class="content">${ses.slides[i].notes || '<p class="muted">No notes for this slide.</p>'}</div>`;
  const go = async (sid, k) => {
    if (sid !== ses.id) ses = await session(sid);
    i = k === 'last' ? ses.slides.length - 1 : Math.min(Math.max(0, k), ses.slides.length - 1);
    show();
  };
  const step = async (d) => {
    if (i + d >= 0 && i + d < ses.slides.length) return go(ses.id, i + d);
    const k = indexOf(ses.id) + d;
    if (k < 0 || k >= S.agenda.length) return;
    return go(S.agenda[k].id, d > 0 ? 0 : 'last');
  };
  const toggleNotes = () => {
    if (drawer) {
      drawer.remove();
      drawer = null;
      return;
    }
    drawer = document.createElement('div');
    drawer.className = 'drawer';
    drawer.innerHTML = notesHtml();
    app.appendChild(drawer);
  };
  const closeOverlay = () => {
    overlay?.remove();
    overlay = null;
  };
  const showOverview = () => {
    if (overlay) return closeOverlay();
    overlay = document.createElement('div');
    overlay.className = 'overlay';
    const tiles = ses.slides.map((s, k) => `<button class="tile ${k === i ? 'on' : ''}" data-go="${k}"><small>${k + 1}</small>${esc(s.title || '(untitled)')}</button>`).join('');
    const sessions = S.agenda.map((s) => `<button class="tile ${s.id === ses.id ? 'on' : ''}" data-ses="${s.id}"><small>${esc(s.start)}–${esc(s.end)} · ${esc(s.type || 'Break')}</small>${esc(s.title)}</button>`).join('');
    overlay.innerHTML = `<h2>${esc(ses.title)}</h2><div class="grid">${tiles}</div><h2 style="margin-top:28px">Agenda</h2><div class="grid">${sessions}</div>`;
    overlay.onclick = (e) => {
      const t = e.target.closest('[data-go],[data-ses]');
      if (!t) return closeOverlay();
      closeOverlay();
      if (t.dataset.go) go(ses.id, Number(t.dataset.go));
      else go(t.dataset.ses, 0);
    };
    app.appendChild(overlay);
  };
  const showHelp = () => {
    if (overlay) return closeOverlay();
    overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = `<h2>Presenter keys</h2><table>${[
      ['→ / Space / PageDown', 'next slide (continues into the next session)'], ['← / PageUp', 'previous slide'], ['Home / End', 'first / last slide'],
      ['N', 'speaker notes drawer'], ['S', 'open the speaker console (second screen)'], ['O', 'overview: slides and agenda'], ['F', 'full screen'],
      ['B', 'black screen'], ['G', 'home'], ['Esc', 'close overlays'],
    ].map(([k, v]) => `<tr><td><kbd>${k}</kbd></td><td>${v}</td></tr>`).join('')}</table><p class="muted">The footer compares this session with the agenda: minutes left, or minutes over.</p>`;
    overlay.onclick = closeOverlay;
    app.appendChild(overlay);
  };
  const openSpeaker = () => window.open('#/speaker', 'pp-speaker', 'width=1280,height=820');
  const full = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());

  bar.onclick = (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    ({ home: () => (location.hash = '#/'), prev: () => step(-1), next: () => step(1), notes: toggleNotes, speaker: openSpeaker, overview: showOverview, full, help: showHelp })[a]?.();
  };
  const key = (e) => {
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (black) {
      black.remove();
      black = null;
      return e.preventDefault();
    }
    const k = e.key;
    if (k === 'ArrowRight' || k === 'PageDown' || k === ' ') step(1);
    else if (k === 'ArrowLeft' || k === 'PageUp') step(-1);
    else if (k === 'Home') go(ses.id, 0);
    else if (k === 'End') go(ses.id, 'last');
    else if (k === 'n' || k === 'N') toggleNotes();
    else if (k === 's' || k === 'S') openSpeaker();
    else if (k === 'o' || k === 'O') showOverview();
    else if (k === 'f' || k === 'F') full();
    else if (k === 'g' || k === 'G') location.hash = '#/';
    else if (k === '?') showHelp();
    else if (k === 'b' || k === 'B') {
      black = document.createElement('div');
      black.className = 'blackout';
      document.body.appendChild(black);
    } else if (k === 'Escape') closeOverlay();
    else return;
    e.preventDefault();
  };
  const msg = (e) => {
    const m = e.data;
    if (m.t === 'hello') channel.postMessage({ t: 'at', id: ses.id, n: i + 1 });
    if (m.t === 'nav') step(m.dir);
    if (m.t === 'go') go(m.id, m.n - 1);
  };
  window.addEventListener('resize', fit);
  document.addEventListener('keydown', key);
  channel?.addEventListener('message', msg);
  const iv = setInterval(tick, 15000);
  onCleanup(() => {
    window.removeEventListener('resize', fit);
    document.removeEventListener('keydown', key);
    channel?.removeEventListener('message', msg);
    clearInterval(iv);
  });
  fit();
  show();
}

// ---- speaker console ------------------------------------------------------------------
function stubLive(html) {
  const d = document.createElement('div');
  d.innerHTML = html;
  for (const l of d.querySelectorAll('.live')) l.outerHTML = `<div class="live-stub">▶ live demo: ${esc(l.dataset.panel)}</div>`;
  return d.innerHTML;
}
async function renderSpeaker() {
  bodyClass('speaker');
  app.innerHTML = `<div class="speaker">
    <div class="sp-top"><span class="sp-time"></span><span class="sp-slot"></span><span class="label">on this slide</span><span class="sp-timer">0:00</span><span class="spacer" style="flex:1"></span>
      <button class="btn secondary small" data-d="-1">← Prev</button><button class="btn small" data-d="1">Next →</button></div>
    <div class="sp-left"><div class="label">Now <span class="sp-num"></span></div><div class="mini cur"></div><div class="label">Next</div><div class="mini next"></div></div>
    <div style="display:flex;flex-direction:column;gap:6px;min-height:0"><div class="label">Notes</div><div class="notes content"><p>Waiting for the presenter window… open <b>Present</b> in another window and press <kbd>S</kbd>.</p></div></div>
  </div>`;
  let since = Date.now();
  let atId = null;
  const fitMini = () => app.querySelectorAll('.mini').forEach((m) => (m.style.fontSize = `${m.clientWidth / 64}px`));
  const tick = () => {
    app.querySelector('.sp-time').textContent = now().toTimeString().slice(0, 8);
    const s = Math.floor((Date.now() - since) / 1000);
    app.querySelector('.sp-timer').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    const ses = S.agenda.find((x) => x.id === atId);
    app.querySelector('.sp-slot').innerHTML = ses ? `${esc(ses.title)} · ${paceText(ses)}` : slotText();
  };
  const paint = async (id, n) => {
    const ses = await session(id);
    if (id !== atId || Number(app.querySelector('.sp-num').dataset.n) !== n) since = Date.now();
    atId = id;
    const cur = ses.slides[n - 1];
    let nxt = ses.slides[n];
    let nxtLabel = '';
    if (!nxt) {
      const k = indexOf(id) + 1;
      if (S.agenda[k]) {
        const s2 = await session(S.agenda[k].id);
        nxt = s2.slides[0];
        nxtLabel = `<div class="label" style="padding:4px 8px">Next session: ${esc(s2.title)}</div>`;
      }
    }
    const num = app.querySelector('.sp-num');
    num.dataset.n = n;
    num.textContent = `${n} / ${ses.slides.length} · ${ses.title}`;
    app.querySelector('.mini.cur').innerHTML = `<div class="slide ${esc(cur.cls)}"><div class="content">${stubLive(cur.html)}</div></div>`;
    app.querySelector('.mini.next').innerHTML = nxt ? `${nxtLabel}<div class="slide ${esc(nxt.cls)}"><div class="content">${stubLive(nxt.html)}</div></div>` : '<p class="muted" style="padding:1em">End of the day</p>';
    app.querySelector('.notes').innerHTML = cur.notes || '<p class="muted">No notes for this slide.</p>';
    fitMini();
    tick();
  };
  const msg = (e) => e.data.t === 'at' && paint(e.data.id, e.data.n);
  const key = (e) => {
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') channel?.postMessage({ t: 'nav', dir: 1 });
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') channel?.postMessage({ t: 'nav', dir: -1 });
    else return;
    e.preventDefault();
  };
  app.querySelectorAll('[data-d]').forEach((b) => (b.onclick = () => channel?.postMessage({ t: 'nav', dir: Number(b.dataset.d) })));
  channel?.addEventListener('message', msg);
  document.addEventListener('keydown', key);
  window.addEventListener('resize', fitMini);
  const iv = setInterval(tick, 1000);
  onCleanup(() => {
    channel?.removeEventListener('message', msg);
    document.removeEventListener('keydown', key);
    window.removeEventListener('resize', fitMini);
    clearInterval(iv);
  });
  channel?.postMessage({ t: 'hello' });
  tick();
}

// ---- router ---------------------------------------------------------------------------
async function render() {
  for (const f of cleanup) f();
  cleanup = [];
  try {
    await loadAgenda();
    const [view, id, n] = location.hash.replace(/^#\/?/, '').split('/');
    if (view === 'guide' && id) await renderGuide(id);
    else if (view === 'present') await renderPresent(id || (schedule().current ?? S.agenda[0]).id, n);
    else if (view === 'speaker') await renderSpeaker();
    else await renderHome();
  } catch (e) {
    app.innerHTML = `<div class="home"><div class="err-box">Could not render this page: ${esc(e.message)}</div><p><a href="#/">Home</a></p></div>`;
    console.error(e);
  }
}
window.addEventListener('hashchange', render);
render();
