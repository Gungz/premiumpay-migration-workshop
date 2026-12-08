// Live panels. A Markdown block `:::live <name> k=v ...` becomes <div class="live" data-panel="name">;
// mountPanels() finds them and calls the panel below. Each panel calls POST /api/live/<handler>
// (server/live/), which runs the workshop's real code on the offline tiny dataset.
// Results are memoised per page load, so moving between slides does not re-run a demo.

const PANELS = {};
const memo = new Map();
const panel = (name, fn) => (PANELS[name] = fn);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pre = (text) => `<pre class="doc-text">${esc(text)}</pre>`;
const res = (ok, t) => `<span class="res ${ok ? 'pass' : 'fail'}">${t ?? (ok ? 'PASS' : 'FAIL')}</span>`;
const CLIENT = sessionStorage.getItem('pp-client') ?? (() => {
  const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  sessionStorage.setItem('pp-client', id);
  return id;
})();

export function mountPanels(root, ctx) {
  for (const el of root.querySelectorAll('.live[data-panel]')) {
    if (el.dataset.mounted) continue;
    const name = el.dataset.panel;
    const fn = PANELS[name];
    if (!fn) {
      el.insertAdjacentHTML('afterbegin', `<div class="panel-head"><span class="title">Unknown live panel "${esc(name)}"</span></div>`);
      continue;
    }
    el.dataset.mounted = '1';
    el.classList.add('mounted');
    const box = document.createElement('div');
    el.appendChild(box);
    try {
      fn(box, JSON.parse(el.dataset.args || '{}'), ctx);
    } catch (e) {
      box.innerHTML = `<div class="err-box">${esc(e.message)}</div>`;
    }
  }
}

/** Standard panel chrome: header with title, LIVE badge and buttons; returns the body element. */
function frame(box, title, buttons = '') {
  box.innerHTML = `<div class="panel-head"><span class="badge">LIVE</span><span class="title">${title}</span><span class="grow"></span>${buttons}</div><div class="panel-body"></div>`;
  return box.querySelector('.panel-body');
}
async function busy(el, label, f) {
  el.innerHTML = `<p class="muted"><span class="spinner"></span> ${esc(label)}…</p>`;
  try {
    await f();
  } catch (e) {
    el.innerHTML = `<div class="err-box">${esc(e.message)}</div>`;
  }
}
/** Runs `f` once per key per page load; later mounts get the same promise. */
const waiters = new Map();
const once = (key, f) => {
  if (!memo.has(key)) {
    memo.set(key, f().catch((e) => (memo.delete(key), Promise.reject(e))));
    for (const cb of waiters.get(key) ?? []) cb(memo.get(key));
    waiters.delete(key);
  }
  return memo.get(key);
};
/** Several panels can show one result (two views of the CDC run on one slide): render all when any one runs. */
const whenRun = (key, box, cb) => {
  if (memo.has(key)) return cb(memo.get(key));
  const list = waiters.get(key) ?? [];
  list.push((p) => box.isConnected && cb(p));
  waiters.set(key, list);
};
const docCard = (d) => `<div class="doc-card"><div class="where"><span><b>${esc(d.where)}</b> · ${esc(d.key)}</span><span>${esc(d.meta ?? '')}</span></div>${pre(d.text)}</div>`;

// ---- agenda and breaks ---------------------------------------------------------------------
panel('agenda', (box, _a, ctx) => {
  const body = frame(box, 'Today');
  const paint = () => {
    const n = ctx.now();
    body.innerHTML = `<table class="checks">${ctx.agenda.map((s) => {
      const { start, end } = ctx.slot(s);
      const cur = start <= n && n < end;
      return `<tr style="${cur ? 'background:var(--mint);font-weight:700' : s.kind === 'break' ? 'color:var(--ink-3)' : ''}"><td class="mono nowrap">${esc(s.start)}–${esc(s.end)}</td><td>${esc(s.title)}</td><td class="nowrap small">${esc(s.type)}</td></tr>`;
    }).join('')}</table>`;
  };
  paint();
  const iv = setInterval(() => (box.isConnected ? paint() : clearInterval(iv)), 30000);
});

panel('countdown', (box, _a, ctx) => {
  const end = ctx.slot(ctx.session).end;
  box.innerHTML = `<div class="countdown"><div class="muted">We restart at</div><div class="big">${end.toTimeString().slice(0, 5)}</div><div class="left muted"></div></div>`;
  const t = () => {
    if (!box.isConnected) return clearInterval(iv);
    const s = Math.max(0, Math.round((end - ctx.now()) / 1000));
    box.querySelector('.left').textContent = s ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : 'time to start';
  };
  t();
  const iv = setInterval(t, 1000);
});

// ---- tour: the same API request on Couchbase, MongoDB and the reference backend ----------------
const tour = { steps: null, results: new Map(), done: new Set() };
panel('tour', (box, args, ctx) => {
  const only = args.steps ? args.steps.split(',') : null;
  const compact = args.compact === 'true'; // slides: explanation, status and the stored documents only
  const body = frame(box, 'PremiumPay API · the same request on three backends', '<button class="btn secondary small" data-reset>Reset data</button>');
  let selected = args.auto ?? null;
  const paint = () => {
    const steps = (tour.steps ?? []).filter((s) => !only || only.includes(s.id));
    const r = selected ? tour.results.get(selected) : null;
    body.innerHTML = `<div class="steps">${steps.map((s) => `<button class="step ${s.id === selected ? 'on' : ''} ${tour.done.has(s.id) ? 'done' : ''}" data-step="${s.id}"><span class="m">${s.method}</span>${esc(s.title)}</button>`).join('')}</div><div class="out">${r ? result(r) : '<p class="muted">Pick a step. Earlier steps run automatically if you skip ahead; click a selected step again to resend its request.</p>'}</div>`;
  };
  const result = (r) => {
    const s = tour.steps.find((x) => x.id === r.id);
    const req = `${r.request.method} ${r.request.path}${Object.entries(r.request.headers).map(([k, v]) => `\n${k}: ${v}`).join('')}${r.request.body ? `\n\n${JSON.stringify(r.request.body, null, 2)}` : ''}`;
    const by = Object.fromEntries(r.results.map((x) => [x.backend, x]));
    const status = r.results.map((x) => x.skipped ? `<span class="status skip">${x.backend}: ${esc(x.skipped)}</span>` : `<span class="status ${x.status < 300 ? 'ok' : 'err'}">${x.backend} ${x.status} · ${x.ms} ms</span>`).join('');
    const shown = s.memoryOnly ? by.memory : by.couchbase;
    const responseText = JSON.stringify(shown?.body, null, 2) ?? '';
    const docs = (x) => (x?.docs?.length ? x.docs.map(docCard).join('') : '') + (x?.ledger?.length ? `<div class="doc-card"><div class="where"><b>ledger entries for this payment</b><span>${x.ledger.length} lines</span></div>${pre(x.ledger.join('\n'))}</div>` : '');
    const stored = s.memoryOnly ? '' : `<div class="cols2" style="margin-top:8px">
        <div><div class="side-title cb"><span class="dot cb"></span>Couchbase stores (legacy app)</div>${docs(by.couchbase) || '<p class="muted small">nothing new</p>'}</div>
        <div><div class="side-title mdb"><span class="dot mdb"></span>MongoDB stores (migrated app)</div>${docs(by.mongodb) || '<p class="muted small">nothing new</p>'}</div>
      </div>`;
    const reqLines = req.split('\n').length;
    const reqHtml = reqLines > 10 ? `<details><summary class="small mono">${esc(req.split('\n')[0])} · ${reqLines} lines</summary><div class="req">${esc(req)}</div></details>` : `<div class="req">${esc(req)}</div>`;
    const exchange = compact && !s.memoryOnly ? `<div class="req">${esc(req.split('\n')[0])}</div>` : `<div class="cols2"><div><div class="side-title">Request</div>${reqHtml}</div>
      <div><div class="side-title">Response <span class="muted small" style="text-transform:none">(${s.memoryOnly ? 'reference backend' : 'Couchbase app'})</span></div><details ${s.memoryOnly ? 'open' : ''}><summary class="small">${esc(responseText.length)} characters of JSON</summary>${pre(responseText.length > 6000 ? `${responseText.slice(0, 6000)}\n…` : responseText)}</details></div></div>`;
    return `<div class="explain">${md(s.explain)}</div>${exchange}<div class="status-row">${status}</div>${stored}`;
  };
  const run = (id, rerun = false) => busy(body.querySelector('.out') ?? body, `${id}`, async () => {
    selected = id;
    const r = await ctx.api('tour/step', { id, client: CLIENT, rerun });
    tour.done = new Set(r.done);
    tour.results.set(id, r);
    paint();
  });
  body.onclick = (e) => {
    const b = e.target.closest('[data-step]');
    if (!b) return;
    // A second click on the selected step sends the request again (e.g. the webhook replay).
    run(b.dataset.step, b.dataset.step === selected && tour.results.has(selected));
  };
  box.querySelector('[data-reset]').onclick = () => busy(body, 'resetting the three backends', async () => {
    tour.steps = (await ctx.api('tour/reset', { client: CLIENT })).steps;
    tour.results.clear();
    tour.done.clear();
    selected = null;
    paint();
  });
  busy(body, 'starting three copies of the API', async () => {
    if (!tour.steps) tour.steps = (await once('tour-reset', () => ctx.api('tour/reset', { client: CLIENT }))).steps;
    paint();
    if (selected && !tour.results.get(selected)) run(selected);
  });
});
// Tiny inline Markdown for server-provided explanations (`code`, **bold**).
const md = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');

// ---- Lab 1: assess ------------------------------------------------------------------------
panel('assess', (box, args, ctx) => {
  const body = frame(box, 'npm run assess · migration-toolkit on the tiny dataset', '<button class="btn small" data-run>Run assess</button><button class="btn secondary small" data-key>Answer key</button>');
  const show = (r) => {
    const sec = args.section;
    body.innerHTML = `<div class="chips"><span class="chip">documents <b>${r.documents}</b></span><span class="chip">JSON <b>${(r.bytes / 1048576).toFixed(1)} MB</b></span><span class="chip">keyspaces <b>${r.keyspaces}</b></span><span class="chip">binary values <b>${r.binary.count}</b></span><span class="chip">counters <b>${esc(Object.entries(r.counters).map(([k, v]) => `${k}=${v}`).join(', '))}</b></span><span class="chip">ran in <b>${r.ms} ms</b></span></div><div class="content scroll report">${r.html}</div><div class="key"></div>`;
    if (sec) {
      const rep = body.querySelector('.report');
      const h = rep.querySelector(`h2#${CSS.escape(sec)}`);
      if (h) {
        let keep = false;
        for (const n of [...rep.children]) {
          if (n === h) keep = true;
          else if (keep && n.tagName === 'H2') keep = false;
          if (!keep) n.remove();
        }
        rep.classList.remove('scroll');
      }
    }
  };
  const run = () => busy(body, 'reading 8,644 exported documents', async () => show(await once('assess', () => ctx.api('assess'))));
  box.querySelector('[data-run]').onclick = run;
  box.querySelector('[data-key]').onclick = () => busy(body, 'loading traps.json', async () => {
    const r = await once('assess', () => ctx.api('assess'));
    const k = await once('answer-key', () => ctx.api('assess', { reveal: true }));
    show(r);
    const a = k.answerKey;
    body.querySelector('.key').innerHTML = `<div class="callout answer"><div class="callout-title">Answer key · data-generator traps.json (instructor)</div>${pre(JSON.stringify({ floatNoise: a.floatNoise, stringAmounts: a.stringAmounts, v1Payments: a.v1Payments, emailMissing: a.emailMissing, emailNull: a.emailNull, defaultCollection: a.defaultCollection, oversized: a.oversized, receipts: a.receipts, expiring: a.expiring, junk: a.junk }, null, 2))}</div>`;
  });
  if (args.auto) run();
  else {
    body.innerHTML = '<p class="muted">Runs <code>assess()</code> from <code>migration-toolkit/src/assess.ts</code> on the export directory and renders <code>migration-inventory.md</code>.</p>';
    whenRun('assess', box, (p) => busy(body, 'reading 8,644 exported documents', async () => show(await p)));
  }
});

// ---- Lab 2: target model -------------------------------------------------------------------
panel('atlas-plan', (box, _a, ctx) => {
  const body = frame(box, 'npm run setup:atlas -- --dry-run · what will be created');
  busy(body, 'reading atlas-assets', async () => {
    const p = await once('atlas-plan', () => ctx.api('atlas-plan'));
    body.innerHTML = `<p class="small muted">Per market database · ${esc(p.database)}</p><div class="scroll"><table class="checks"><thead><tr><th>Collection</th><th>$jsonSchema</th><th>Indexes (Equality, Sort, Range)</th><th>Atlas Search</th></tr></thead><tbody>${p.collections.map((c) => `<tr><td class="mono">${esc(c.collection)}</td><td>${c.validator ? res(true, 'validator') : ''}</td><td>${c.indexes.map((i) => `<div><span class="mono">${esc(i.name)}</span> <span class="mono small">${esc(JSON.stringify(i.key))}</span>${Object.keys(i.options).length ? ` <span class="mono small muted">${esc(JSON.stringify(i.options))}</span>` : ''}${i.replaces ? `<div class="small muted">replaces ${esc(i.replaces)}</div>` : i.serves ? `<div class="small muted">${esc(i.serves)}</div>` : ''}</div>`).join('') || '<span class="muted small">_id only</span>'}</td><td class="mono small">${esc(c.search.join(', '))}</td></tr>`).join('')}</tbody></table></div>`;
  });
});

const BREAKERS = {
  'Money as a double': (d) => {
    const k = Object.keys(d).find((x) => d[x] && typeof d[x] === 'object' && '$numberDecimal' in d[x]);
    if (k) d[k] = Number(d[k].$numberDecimal);
  },
  'Date as dd/MM/yyyy text': (d) => {
    const k = Object.keys(d).find((x) => d[x] && typeof d[x] === 'object' && '$date' in d[x]);
    if (k) d[k] = `${d[k].$date.slice(8, 10)}/${d[k].$date.slice(5, 7)}/${d[k].$date.slice(0, 4)}`;
  },
  'Legacy key in a reference': (d) => {
    if (typeof d.customerId === 'string') d.customerId = `cust::${d.customerId}`;
    else if (typeof d.policyNo === 'string') d.policyNo = `policy::${d.policyNo}`;
  },
  'Drop schemaVersion': (d) => {
    delete d.schemaVersion;
  },
  'Unknown status': (d) => {
    if ('status' in d) d.status = 'PAID_MAYBE';
    else if ('side' in d) d.side = 'DEBIT';
  },
};
panel('validator', (box, args, ctx) => {
  const body = frame(box, '$jsonSchema playground · atlas-assets/validators');
  busy(body, 'loading validators and a migrated sample', async () => {
    const s = await once('validator-samples', () => ctx.api('validator/samples'));
    let coll = args.collection ?? 'payments';
    body.innerHTML = `<div class="steps"><select data-coll>${s.collections.map((c) => `<option ${c === coll ? 'selected' : ''}>${c}</option>`).join('')}</select>
      <button class="btn small" data-check>Check</button><button class="btn secondary small" data-sample>Reset sample</button>
      ${Object.keys(BREAKERS).map((b) => `<button class="step" data-break="${esc(b)}">✗ ${esc(b)}</button>`).join('')}</div>
      <div class="cols2"><div><div class="side-title">Document (relaxed Extended JSON)</div><textarea spellcheck="false"></textarea></div>
      <div><div class="side-title">Result</div><div class="result"></div><details style="margin-top:8px"><summary class="small">Validator</summary><div class="vtext"></div></details></div></div>`;
    const ta = body.querySelector('textarea');
    const out = body.querySelector('.result');
    const load = () => {
      ta.value = s.samples[coll];
      body.querySelector('.vtext').innerHTML = pre(s.validators[coll]);
      check();
    };
    const check = async () => {
      const r = await ctx.api('validator/check', { collection: coll, doc: ta.value });
      out.innerHTML = r.parseError ? `<div class="err-box">Not valid JSON: ${esc(r.parseError)}</div>` : r.ok ? `<div class="ok-box">✓ The server would accept this document</div>${pre(r.asShell)}` : `<div class="err-box"><b>Document failed validation (code 121)</b><ul>${r.errors.map((e) => `<li class="mono small">${esc(e)}</li>`).join('')}</ul></div>${pre(r.asShell)}`;
    };
    body.querySelector('[data-coll]').onchange = (e) => {
      coll = e.target.value;
      load();
    };
    body.querySelector('[data-check]').onclick = check;
    body.querySelector('[data-sample]').onclick = load;
    for (const b of body.querySelectorAll('[data-break]')) {
      b.onclick = () => {
        try {
          const d = JSON.parse(ta.value);
          BREAKERS[b.dataset.break](d);
          ta.value = JSON.stringify(d, null, 2);
          check();
        } catch (e) {
          out.innerHTML = `<div class="err-box">${esc(e.message)}</div>`;
        }
      };
    }
    load();
  });
});

// ---- Lab 3: traps, transform, rehearse --------------------------------------------------------
panel('traps', (box, args, ctx) => {
  const body = frame(box, 'Planted traps · source document → transformRecord()');
  busy(body, 'reading the export', async () => {
    const { traps } = await once('traps', () => ctx.api('traps'));
    const list = args.only ? traps.filter((t) => args.only.split(',').includes(t.id)) : traps;
    let cur = args.trap ?? list[0].id;
    const paint = () => {
      const t = list.find((x) => x.id === cur) ?? list[0];
      body.innerHTML = `<div class="trap-list">${list.map((x) => `<button class="step ${x.id === t.id ? 'on' : ''}" data-trap="${x.id}">${esc(x.title)}</button>`).join('')}</div>
        <div class="explain"><b>${esc(t.title)}</b> · <span class="small">${esc(t.count)}</span><br>${md(t.lesson)}${t.note ? `<br><span class="small">${md(t.note)}</span>` : ''}</div>
        ${t.missing ? '<p class="muted">No example in this dataset.</p>' : `<div class="cols2">
          <div><div class="side-title cb"><span class="dot cb"></span>Couchbase · ${esc(t.source.keyspace)}</div>
            <div class="doc-card"><div class="where"><span><b>${esc(t.source.key)}</b></span><span>${esc(t.source.meta)}</span></div>
            ${t.source.editable ? `<textarea spellcheck="false" style="border-radius:0;border:0;min-height:300px">${esc(t.source.editable)}</textarea>` : pre(t.source.text)}</div>
            ${t.source.editable ? '<button class="btn small" data-run>Run transformRecord on my edit</button> <button class="btn secondary small" data-undo>Undo edits</button>' : ''}</div>
          <div><div class="side-title mdb"><span class="dot mdb"></span>Outcome</div><div class="outcome">${outcome(t.outcome)}</div></div></div>`}`;
      const ta = body.querySelector('textarea');
      body.querySelector('[data-run]')?.addEventListener('click', async () => {
        const o = body.querySelector('.outcome');
        o.innerHTML = '<span class="spinner"></span>';
        const r = await ctx.api('transform', { key: t.source.key, scope: t.source.keyspace.split('.')[0], collection: t.source.keyspace.split('.')[1], value: ta.value, expiry: t.source.expiry });
        o.innerHTML = outcome(r);
      });
      body.querySelector('[data-undo]')?.addEventListener('click', paint);
    };
    const outcome = (o) => {
      if (o.kind === 'error') return `<div class="err-box">${esc(o.detail)}</div>`;
      if (o.kind === 'reject') return `<div class="err-box"><b>reject · ${esc(o.reason)}</b><br>${esc(o.detail)}<br><span class="small">→ premiumpay_migration.migration_rejects, with the raw document</span></div>`;
      if (o.kind === 'skip') return `<div class="callout info"><b>skipped · ${esc(o.reason)}</b> (${o.reason === 'EXPIRED' ? 'already expired: Couchbase would not return it either' : 'system document'})</div>`;
      return `${o.split ? `<div class="ok-box">split into ${o.split} chunks (bucket pattern)</div>` : ''}${o.writes.map((w) => `<div class="doc-card"><div class="where"><b>${esc(w.ns)}</b><span>${o.entity ?? ''}</span></div>${pre(w.text)}</div>`).join('')}`;
    };
    body.onclick = (e) => {
      const b = e.target.closest('[data-trap]');
      if (!b) return;
      cur = b.dataset.trap;
      paint();
    };
    paint();
  });
});

panel('rehearse', (box, args, ctx) => {
  const body = frame(box, 'npm run rehearse · load + validate in memory, with a bug planted if you like');
  busy(body, 'loading options', async () => {
    const opts = await once('rehearse-options', () => ctx.api('rehearse/options'));
    const pre_ = (args.sabotage ?? '').split(',').filter(Boolean);
    body.innerHTML = `<div class="sab">${Object.entries(opts).map(([k, o]) => `<label><input type="checkbox" value="${k}" ${pre_.includes(k) ? 'checked' : ''}><span><b>${esc(o.title)}</b> <span class="b">${esc(o.bug)}</span></span></label>`).join('')}</div>
      <button class="btn small" data-run>Migrate + validate</button> <span class="muted small">no box ticked = the correct transformer</span><div class="out" style="margin-top:10px"></div>`;
    const out = body.querySelector('.out');
    body.querySelector('[data-run]').onclick = () => busy(out, 'transform, load (unordered batches), validate', async () => {
      const sabotage = [...body.querySelectorAll('.sab input:checked')].map((x) => x.value);
      const r = await ctx.api('rehearse', { sabotage });
      const L = r.load;
      const expected = new Set(sabotage.map((s) => opts[s].caughtBy));
      out.innerHTML = `<div class="chips"><span class="chip">read <b>${L.read}</b></span><span class="chip">written <b>${L.written}</b></span><span class="chip">GridFS files <b>${L.files}</b></span><span class="chip">counters <b>${L.counters}</b></span><span class="chip">rejected <b>${esc(JSON.stringify(L.rejected))}</b></span><span class="chip">indexes before/after load <b>${L.indexes.before}/${L.indexes.after}</b></span><span class="chip">load <b>${L.ms} ms</b> · validate <b>${r.validate.ms} ms</b></span></div>
        <div style="margin:6px 0">${r.validate.ok ? '<div class="ok-box">✓ validation PASSED: this target may be cut over</div>' : '<div class="err-box"><b>✗ validation FAILED</b>: the cutover gate stays closed</div>'}</div>
        <table class="checks"><tbody>${r.validate.checks.map((c) => `<tr${!c.ok && expected.has(c.name) ? ' style="background:var(--cb-soft)"' : ''}><td>${res(c.ok)}</td><td><b>${esc(c.name)}</b></td><td class="small">${esc(c.detail)}</td></tr>`).join('')}</tbody></table>
        ${r.validate.totalsDiffs.length ? `<details open><summary class="small"><b>First control-total differences</b></summary><table class="checks small"><tr><th>section</th><th>key</th><th>expected</th><th>found</th></tr>${r.validate.totalsDiffs.map((d) => `<tr><td>${esc(d.section)}</td><td class="mono">${esc(d.key)}</td><td class="mono">${esc(d.expected)}</td><td class="mono">${esc(d.actual)}</td></tr>`).join('')}</table></details>` : ''}`;
    });
  });
});

// ---- Lab 4: concurrency ----------------------------------------------------------------------
panel('concurrency', (box, _a, ctx) => {
  const body = frame(box, 'CAS vs version · getAndLock vs lease (both adapters, real repository code)', '<button class="btn small" data-run>Run</button>');
  const show = (r) => {
    body.innerHTML = `<div class="cols2">${r.results.map((b) => `<div><div class="side-title ${b.backend === 'couchbase' ? 'cb' : 'mdb'}"><span class="dot ${b.backend === 'couchbase' ? 'cb' : 'mdb'}"></span>${b.backend === 'couchbase' ? 'Couchbase adapter' : 'MongoDB adapter'}</div>
      <table class="checks small">${b.log.map((l) => `<tr><td class="nowrap"><b>${esc(l.who)}</b></td><td><div class="mono" style="font-size:0.85em">${esc(l.op)}</div><div>${l.ok ? '' : '⚠ '}${esc(l.result)}</div></td></tr>`).join('')}</table></div>`).join('')}</div>`;
  };
  box.querySelector('[data-run]').onclick = () => busy(body, 'two requests, two workers', async () => show(await once('concurrency', () => ctx.api('concurrency'))));
  whenRun('concurrency', box, (p) => busy(body, 'two requests, two workers', async () => show(await p)));
  if (!memo.has('concurrency')) body.innerHTML = '<p class="muted">Two requests read the same policy and both try to write. Then two payout workers race for the same claim.</p>';
});

// ---- Lab 5: golden parity, at-least-once ---------------------------------------------------------
panel('golden', (box, _a, ctx) => {
  const body = frame(box, 'Golden parity · legacy UDFs vs migrated domain services', '<button class="btn small" data-run>Run parity</button>');
  const show = (r) => {
    const R = r.refund;
    const I = r.installments;
    const rows = R.rows.filter((x, k) => !x.match || k % 16 === 5).slice(0, 14);
    body.innerHTML = `<div class="chips"><span class="chip">proRataRefund <b>${R.matched}/${R.total}</b> ${res(R.matched === R.total, R.matched === R.total ? 'MATCH' : 'DIFF')}</span><span class="chip">calcInstallments <b>${I.matched}/${I.cases}</b> ${res(I.matched === I.cases, I.matched === I.cases ? 'MATCH' : 'DIFF')}</span><span class="chip">golden source <b>${esc(R.source)}</b></span></div>
      ${R.source === 'reference-model' ? '<div class="callout warn small"><div class="callout-title">Before the workshop</div>The golden file still holds reference values. In the dry run, <code>npm run golden:capture -- --profile ee</code> re-evaluates every row with <code>EXECUTE FUNCTION proRataRefund(...)</code> on Couchbase 8.0 and rewrites it.</div>' : ''}
      <div class="cols2"><div><div class="side-title">proRataRefund (inline SQL++ UDF) · sample rows</div><table class="checks small mono"><tr><th>paid</th><th>coverage</th><th>cancel</th><th>golden</th><th>domain</th><th></th></tr>${rows.map((x) => `<tr><td>${x.paidMinor}</td><td>${x.coverageFrom.slice(5)}→${x.coverageTo.slice(5)}</td><td>${x.cancelDate.slice(5)}</td><td>${x.refundMinor}</td><td>${x.domain}</td><td>${res(x.match, x.match ? '=' : '≠')}</td></tr>`).join('')}</table></div>
      <div><div class="side-title">calcInstallments (JS library UDF, run in a sandbox) · first 4 installments</div><p class="small mono">${esc(JSON.stringify(I.example.input))}</p><div class="cols2"><div><div class="small"><b>legacy UDF</b></div>${pre(JSON.stringify(I.example.legacy.map((x) => ({ n: x.installmentNo, due: x.dueDate, minor: x.amountMinor })), null, 1))}</div><div><div class="small"><b>domain service</b></div>${pre(JSON.stringify(I.example.domain.map((x) => ({ n: x.installmentNo, due: x.dueDate, minor: x.amountMinor })), null, 1))}</div></div></div></div>`;
  };
  box.querySelector('[data-run]').onclick = () => busy(body, '320 refund rows, 450 schedules', async () => show(await once('golden', () => ctx.api('golden'))));
  whenRun('golden', box, (p) => busy(body, '320 refund rows, 450 schedules', async () => show(await p)));
  if (!memo.has('golden')) body.innerHTML = '<p class="muted">Runs the same inputs through the legacy logic and the migrated TypeScript, and compares every output.</p>';
});

panel('replay', (box, _a, ctx) => {
  const body = frame(box, 'At-least-once: the "payment settled" change delivered twice', '<button class="btn small" data-run>Deliver twice</button>');
  const show = (r) => {
    const tbl = (rows, cols) => `<table class="checks small"><tr>${cols.map((c) => `<th>${c[0]}</th>`).join('')}</tr>${rows.map((x) => `<tr>${cols.map((c) => `<td class="${c[2] ?? ''}">${esc(c[1](x))}</td>`).join('')}</tr>`).join('')}</table>`;
    body.innerHTML = `<div class="cols2">
      <div><div class="side-title cb"><span class="dot cb"></span>Couchbase Eventing · pp_payment_settled OnUpdate</div>
        ${tbl(r.eventing, [['delivery', (x) => x.delivery], ['ledger entries', (x) => x.ledgerEntries], ['CRM calls', (x) => x.crmCalls], ['Idempotency-Key sent', (x) => x.idempotencyKeys.at(-1) ?? 'none', 'mono']])}
        <p class="small">Ledger: insert-if-absent, so replay-safe. CRM: <b>called twice, with nothing to deduplicate on</b> except business fields.</p></div>
      <div><div class="side-title mdb"><span class="dot mdb"></span>Atlas Database Trigger · outboxRelay</div>
        ${tbl(r.trigger, [['delivery', (x) => x.delivery], ['result', (x) => x.result, 'mono'], ['CRM calls', (x) => x.crmCalls], ['Idempotency-Key sent', (x) => `${x.idempotencyKeys.at(-1)?.slice(0, 8)}…`, 'mono']])}
        <p class="small">Ledger: written in the payment's own transaction, not by the trigger. CRM: called again on redelivery too, but <b>with the same Idempotency-Key</b> (the outbox event id), so the receiver deduplicates.</p></div></div>
      <div class="explain"><b>Takeaway.</b> Neither Eventing nor Atlas Triggers deliver exactly once. Design every side effect to be idempotent: a stable event id, and a receiver that remembers it.</div>`;
  };
  box.querySelector('[data-run]').onclick = () => busy(body, 'running both handlers twice', async () => show(await once('replay', () => ctx.api('replay'))));
  whenRun('replay', box, (p) => busy(body, 'running both handlers twice', async () => show(await p)));
  if (!memo.has('replay')) body.innerHTML = '<p class="muted">Runs the legacy Eventing function and the Atlas Trigger function, each fed the same change twice.</p>';
});

// ---- Module 5: CDC cutover --------------------------------------------------------------------
panel('cdc', (box, args, ctx) => {
  const view = args.view ?? 'all';
  const titles = { timeline: 'Lab 6 simulation · what happens, in order', messages: 'Kafka · what the source connector publishes, and what the transform makes of it', compare: 'Snapshot + stream · runbook order vs wrong order', validate: 'Validation after the freeze', reverse: 'Rollback · the reverse sync writes the legacy shape', all: 'Lab 6 CDC cutover, simulated' };
  const body = frame(box, titles[view] ?? titles.all, '<button class="btn small" data-run>Run simulation</button>');
  const parts = {
    timeline: (r) => `<ol class="timeline">${r.timeline.map((t) => `<li><span class="ph ${t.phase}">${esc(t.phase)}</span><span>${esc(t.what)}${t.detail ? `<div class="small muted">${esc(t.detail)}</div>` : ''}</span></li>`).join('')}</ol>`,
    messages: (r) => `<div class="scroll"><table class="checks small"><tr><th>topic</th><th>key</th><th>DCP event</th><th>transform</th><th>MongoDB change event(s) → sink</th></tr>${r.messages.map((m) => `<tr><td class="mono">${esc(m.topic)}</td><td class="mono">${esc(m.key)}</td><td>${esc(m.event)}</td><td>${esc(m.outcome)}</td><td class="mono">${m.changes.map((c) => `${esc(c.op)} ${esc(c.ns)} ${esc(c.id.length > 28 ? `${c.id.slice(0, 28)}…` : c.id)}`).join('<br>') || '<span class="muted">none</span>'}</td></tr>`).join('')}</table></div>
      <details><summary class="small">One record before and after the transform</summary><div class="cols2"><div><div class="small"><b>source record (RawJsonWithMetadataSourceHandler)</b></div>${pre(r.messages[0].envelope)}</div><div><div class="small"><b>sink record (canonical Extended JSON)</b></div>${pre(r.sampleEvent ?? '')}</div></div></details>`,
    compare: (r) => `<table class="checks"><tr><th>document</th><th><span class="dot cb"></span> Couchbase (truth)</th><th>runbook: snapshot → sink</th><th>wrong: sink → snapshot</th></tr>${r.tracked.map((t) => {
      const good = (v) => (v === t.couchbase || (t.couchbase === 'invalid' && /rejects/.test(v)) || (t.couchbase === 'present' && /present|GridFS/.test(v)) ? 'state-good' : 'state-bad');
      return `<tr><td>${esc(t.what)}</td><td class="mono">${esc(t.couchbase)}</td><td class="mono ${good(t.runbook)}">${esc(t.runbook)}</td><td class="mono ${good(t.wrong)}">${esc(t.wrong)}</td></tr>`;
    }).join('')}</table>`,
    validate: (r) => `<div class="cols2">${[['runbook order', r.validation.runbook], ['wrong order', r.validation.wrong]].map(([n, checks]) => `<div><div class="side-title">${n} ${res(checks.every((c) => c.ok))}</div><table class="checks small">${checks.map((c) => `<tr><td>${res(c.ok)}</td><td>${esc(c.name)}</td></tr>`).join('')}</table></div>`).join('')}</div>`,
    reverse: (r) => `<div class="cols2"><div><div class="side-title mdb"><span class="dot mdb"></span>Atlas change event (fullDocument)</div>${pre(r.reverse.atlas)}</div><div><div class="side-title cb"><span class="dot cb"></span>Reverse sync upsert · ${esc(r.reverse.couchbase?.keyspace)} · ${esc(r.reverse.couchbase?.key)}</div>${pre(r.reverse.couchbase?.text ?? '')}</div></div>`,
  };
  const show = (r) => {
    body.innerHTML = view === 'all' ? Object.entries(parts).map(([k, f]) => `<h4>${titles[k]}</h4>${f(r)}`).join('') : parts[view](r);
  };
  const run = () => busy(body, 'load bucket, stream, snapshot, transform, sink, validate (both orders)', async () => show(await once('cdc', () => ctx.api('cdc'))));
  box.querySelector('[data-run]').onclick = run;
  if (args.auto) run();
  else {
    body.innerHTML = '<p class="muted">Runs the Lab 6 pipeline code end to end on an in-memory Couchbase bucket and MongoDB target.</p>';
    whenRun('cdc', box, (p) => busy(body, 'load bucket, stream, snapshot, transform, sink, validate (both orders)', async () => show(await p)));
  }
});

export const PANEL_NAMES = Object.keys(PANELS);
