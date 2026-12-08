import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadAll, loadAgenda, resolveCode, UI_ROOT } from '../server/content.ts';
import { LIVE } from '../server/live/index.ts';

/*
 * The content is the deliverable: these tests keep it honest.
 *   - the agenda is exactly the one agreed with the customer (plan section 6)
 *   - every session renders, and every ```code snippet still exists in the repository
 *   - every :::live panel exists in the browser, and every server call it makes exists
 */
const AGENDA: Array<[string, string, string, string]> = [
  ['09:00', '09:20', 'Welcome', 'Slides + demo'],
  ['09:20', '10:00', 'Module 1', 'Slides'],
  ['10:00', '10:30', 'Lab 1', 'Hands-on'],
  ['10:30', '10:45', 'Break', ''],
  ['10:45', '11:15', 'Module 2', 'Slides'],
  ['11:15', '12:00', 'Lab 2', 'Hands-on'],
  ['12:00', '13:00', 'Lunch', ''],
  ['13:00', '13:50', 'Lab 3', 'Hands-on'],
  ['13:50', '15:00', 'Module 3 + Lab 4', 'Slides + hands-on'],
  ['15:00', '15:15', 'Break', ''],
  ['15:15', '16:15', 'Module 4 + Lab 5', 'Slides + hands-on'],
  ['16:15', '16:50', 'Module 5', 'Slides + demo'],
  ['16:50', '17:15', 'Migration playbook', 'Discussion'],
];
const panelsJs = readFileSync(path.join(UI_ROOT, 'public', 'panels.js'), 'utf8');

describe('content', () => {
  const sessions = loadAll();

  it('follows the agreed agenda, back to back, 09:00 to 17:15', () => {
    const agenda = loadAgenda();
    assert.equal(agenda.length, AGENDA.length);
    agenda.forEach((s, i) => {
      const [start, end, title, type] = AGENDA[i];
      assert.deepEqual([s.start, s.end, s.type], [start, end, type], s.file);
      assert.ok(s.title.startsWith(title), `${s.file}: "${s.title}" should start with "${title}"`);
      if (i > 0) assert.equal(s.start, agenda[i - 1].end, `${s.file} starts when the previous session ends`);
    });
    assert.equal(new Set(agenda.map((s) => s.id)).size, agenda.length, 'ids are unique');
  });

  it('every session renders, every slide has a title, sessions carry speaker notes', () => {
    for (const s of sessions) {
      assert.ok(s.slides.length >= 1, s.file);
      for (const [i, sl] of s.slides.entries()) assert.ok(sl.title, `${s.file} slide ${i + 1} has no heading`);
      if (s.kind !== 'break') assert.ok(s.slides.some((sl) => sl.notes), `${s.file} has no speaker notes`);
    }
    assert.ok(sessions.reduce((n, s) => n + s.slides.length, 0) >= 80);
  });

  it('every lab has steps to tick off and a checkpoint branch', () => {
    for (const s of sessions.filter((x) => x.kind === 'lab')) {
      assert.ok(s.tasks >= 5, `${s.file}: ${s.tasks} tasks`);
      assert.match(s.slides.map((x) => x.html).join(''), /callout checkpoint/, s.file);
    }
  });

  it('every live panel used in the content exists in public/panels.js', () => {
    const defined = new Set([...panelsJs.matchAll(/^panel\('([\w-]+)'/gm)].map((m) => m[1]));
    for (const s of sessions) for (const p of s.panels) assert.ok(defined.has(p), `${s.file} uses :::live ${p}, not defined in panels.js`);
    const used = new Set(sessions.flatMap((s) => s.panels));
    for (const p of defined) assert.ok(used.has(p), `panel ${p} is never used`);
  });

  it('every server call in public/panels.js has a handler', () => {
    const calls = new Set([...panelsJs.matchAll(/ctx\.api\('([\w/-]+)'/g)].map((m) => m[1]));
    assert.ok(calls.size >= 10);
    for (const c of calls) assert.ok(LIVE[c], `panels.js calls /api/live/${c}, which has no handler`);
  });

  it('code snippets: anchors, ranges and path safety', () => {
    const s = resolveCode({ file: 'node-ts/src/adapters/mongodb/pipelines.ts', from: 'export function policy360Pipeline', to: '}' });
    assert.match(s.code, /^export function policy360Pipeline[\s\S]*\$lookup[\s\S]*\n}$/);
    assert.match(s.caption, /pipelines\.ts` L\d+–\d+$/);
    assert.equal(resolveCode({ file: 'couchbase-assets/queries/aging.sql', from: 'WITH aged', lines: '1' }).code, 'WITH aged AS (');
    assert.throws(() => resolveCode({ file: '../etc/passwd' }), /outside the repository/);
    assert.throws(() => resolveCode({ file: 'node-ts/src/app.ts', from: 'no such text' }), /not found/);
  });
});
