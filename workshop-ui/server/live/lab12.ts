import { readFileSync } from 'node:fs';
import { atlasPlan } from '../../../node-ts/tools/lib/atlasPlan.ts';
import { REPO as NODE_REPO } from '../../../node-ts/tools/lib/env.ts';
import { assess, inventoryMarkdown } from '../../../migration-toolkit/src/assess.ts';
import { loadValidators } from '../../../migration-toolkit/src/load.ts';
import { schemaErrors } from '../../../migration-toolkit/src/schema.ts';
import { MemDecimal } from '../../../migration-toolkit/src/target.ts';
import { fromRelaxed, relaxed, shell } from '../format.ts';
import { renderSlide } from '../markdown.ts';
import { dataset, migrated, traps } from './dataset.ts';

/*
 * Lab 1 (assess) and Lab 2 (target model) panels.
 *   assess      runs migration-toolkit assess on the offline dataset -> migration-inventory.md
 *   atlas-plan  everything `npm run setup:atlas` will create, grouped per collection
 *   validator   a $jsonSchema playground with the real atlas-assets validators and toolkit checker
 */
export async function lab1Assess(body: { reveal?: boolean }) {
  const dir = await dataset();
  const t0 = performance.now();
  const inv = await assess(dir);
  const ms = Math.round(performance.now() - t0);
  const md = inventoryMarkdown(inv, 'tiny dataset (data-generator profile "tiny", cbexport layout)');
  const html = renderSlide(md).html;
  return {
    ms,
    documents: inv.documents,
    bytes: inv.bytes,
    keyspaces: Object.keys(inv.keyspaces).length,
    binary: inv.binary,
    counters: inv.counters,
    html,
    markdown: md,
    answerKey: body?.reveal ? await traps() : undefined,
  };
}

const readJson = (rel: string) => JSON.parse(readFileSync(`${NODE_REPO}${rel}`, 'utf8'));

export async function lab2Plan() {
  const ops = atlasPlan(readJson, 'premiumpay_', ['sg']);
  const indexes = readJson('atlas-assets/indexes/indexes.json').collections as Record<string, Array<Record<string, unknown>>>;
  const byColl = new Map<string, { collection: string; validator: boolean; indexes: unknown[]; search: string[] }>();
  for (const op of ops) {
    const c = byColl.get(op.collection) ?? { collection: op.collection, validator: false, indexes: [], search: [] };
    if (op.kind === 'collection') c.validator = !!op.validator;
    if (op.kind === 'index') {
      const meta = indexes[op.collection]?.find((x) => x.name === op.options.name) ?? {};
      c.indexes.push({ name: op.options.name, key: op.key, options: Object.fromEntries(Object.entries(op.options).filter(([k]) => k !== 'name')), replaces: meta.replaces ?? null, serves: meta.serves ?? null });
    }
    if (op.kind === 'search') c.search.push(op.name);
    byColl.set(op.collection, c);
  }
  return { database: 'premiumpay_sg (premiumpay_id is identical)', operations: ops.length * 2, collections: [...byColl.values()] };
}

const SAMPLE_COLLS = ['payments', 'invoices', 'ledger_entries'] as const;

export async function lab2Samples() {
  const t = await migrated();
  const out: Record<string, string> = {};
  for (const c of SAMPLE_COLLS) {
    const docs = [...t.dbs.get('premiumpay_sg')!.get(c)!.docs.values()];
    const d = c === 'payments' ? docs.find((x) => (x.allocations as unknown[])?.length === 1 && x.status === 'SETTLED') ?? docs[0] : docs[0];
    out[c] = JSON.stringify(relaxed(d), null, 2);
  }
  return { collections: SAMPLE_COLLS, samples: out, validators: Object.fromEntries(SAMPLE_COLLS.map((c) => [c, JSON.stringify(loadValidators()[c], null, 2)])) };
}

export async function lab2Validate(body: { collection: string; doc: string }) {
  const v = loadValidators()[body.collection];
  if (!v) throw new Error(`no validator for ${body.collection} (validated: ${Object.keys(loadValidators()).join(', ')})`);
  let doc: unknown;
  try {
    doc = fromRelaxed(JSON.parse(body.doc), MemDecimal);
  } catch (e) {
    return { ok: false, parseError: (e as Error).message, errors: [] };
  }
  const errors = schemaErrors(v, doc);
  return { ok: errors.length === 0, errors, asShell: shell(doc) };
}
