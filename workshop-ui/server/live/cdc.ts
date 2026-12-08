import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadExport } from '../../../data-generator/src/load-couchbase.ts';
import { applyToTarget, changeEventsFor, type DcpEnvelope, type OutMessage, STREAMED_KEYSPACES, topicOf, transformMessages } from '../../../migration-toolkit/src/cdc/forward.ts';
import { reverseChange } from '../../../migration-toolkit/src/cdc/reverse.ts';
import { exportExtras } from '../../../migration-toolkit/src/export-extras.ts';
import { load, loadValidators } from '../../../migration-toolkit/src/load.ts';
import { memoryTarget } from '../../../migration-toolkit/src/target.ts';
import { sourceTotals } from '../../../migration-toolkit/src/totals.ts';
import { validate } from '../../../migration-toolkit/src/validate.ts';
import { FakeCluster } from '../../../migration-toolkit/test/fakes/fakeCluster.ts';
import { json, shell } from '../format.ts';
import { dataset, NOW, ROOT } from './dataset.ts';

/*
 * Module 5: the Lab 6 cutover, simulated end to end with the real pipeline code
 * (migration-toolkit/src/cdc/forward.ts is what the cdc-transform container runs).
 *   Couchbase      an in-memory bucket loaded with the tiny dataset (migration-toolkit/test/fakes)
 *   source         every change after "connector started" becomes a RawJsonWithMetadataSourceHandler record
 *   snapshot       cbexport + export-extras + totals while the app keeps writing
 *   sink           MongoDB change events applied as the sink connector does (replace / delete by _id)
 * Then both orders are compared: the runbook's (snapshot, then sink) and the tempting wrong one.
 */
const P = 'premiumpay_';

async function exportOf(c: FakeCluster, name: string): Promise<string> {
  await mkdir(ROOT, { recursive: true });
  const d = await mkdtemp(path.join(ROOT, `${name}-`));
  await mkdir(path.join(d, 'export'), { recursive: true });
  await writeFile(path.join(d, 'export', 'premiumpay.jsonl'), `${STREAMED_KEYSPACES.flatMap((k) => c.cbexportLines(k)).join('\n')}\n`);
  await exportExtras(d, c.source());
  await writeFile(path.join(d, 'control-totals.json'), JSON.stringify(await sourceTotals(d, { now: NOW })));
  return d;
}

let cached: Promise<unknown> | null = null;
export function cdcRun(): Promise<unknown> {
  cached ??= run();
  return cached;
}

async function run() {
  const opts = { dbPrefix: P, now: NOW, validators: loadValidators() };
  const timeline: Array<{ phase: string; what: string; detail?: string }> = [];
  const c = new FakeCluster(NOW);
  await loadExport(await dataset(), c.kv(), { now: NOW });
  timeline.push({ phase: 'source', what: `Couchbase bucket premiumpay holds ${c.live().length} items`, detail: 'the tiny dataset, loaded with data-generator load:couchbase' });

  c.startStream();
  timeline.push({ phase: 'stream', what: 'Source connector started (couchbase.stream.from = SAVED_OFFSET_OR_NOW)', detail: 'from now on every mutation, deletion and expiration lands in Kafka; the sink does not exist yet' });

  const inv = c.find('sg.invoices', (d) => d.status === 'OPEN' && Number(d.outstanding) > 0)!;
  const half = (d: Record<string, unknown>) => Math.round(Number(d.amount) * 50) / 100;
  c.mutate('sg', 'invoices', inv.key, (d) => Object.assign(d, { paid: half(d), outstanding: Number(d.amount) - half(d), status: 'PARTIAL' }));
  timeline.push({ phase: 'app', what: `App: part-payment on ${inv.key} → PARTIAL` });

  const snapshot = await exportOf(c, 'cdc-snapshot');
  timeline.push({ phase: 'snapshot', what: 'Snapshot: scripts/export.sh (cbexport per keyspace + export-extras + totals)', detail: 'cbexport is not a point-in-time copy; anything written during or after it must come from the stream' });

  c.mutate('sg', 'invoices', inv.key, (d) => Object.assign(d, { paid: d.amount, outstanding: 0, status: 'PAID' }));
  const cust = c.find('sg.customers', () => true)!;
  const newCust = 'cust::SG-999001';
  c.upsert('sg', 'customers', newCust, { ...(cust.value as Record<string, unknown>), customerId: 'SG-999001', fullName: 'New Customer', email: 'new.customer@example.sg' });
  const outbox = c.find('sg.outbox', () => true)!.key;
  c.remove('sg', 'outbox', outbox);
  const pay = c.find('sg.payments', (d) => d.status === 'FAILED')!.key;
  c.mutate('sg', 'payments', pay, (d) => Object.assign(d, { amount: 'N/A' }));
  const idem = c.find('sg.idempotency', () => true)!.key;
  c.remove('sg', 'idempotency', idem, 'expiration');
  const receipt = 'receipt::SG-PAY-CDC-DEMO';
  c.upsert('_default', '_default', receipt, Buffer.from('%PDF-1.4 receipt written during the sync'));
  for (const w of [
    `App: ${inv.key} paid in full → PAID`, `App: new customer ${newCust}`, `Outbox relay deletes ${outbox}`,
    `Someone writes amount "N/A" into ${pay}`, `${idem} expires (24 h TTL)`, `App stores a PDF receipt ${receipt} (binary)`,
  ]) timeline.push({ phase: 'app', what: w });

  const streamed = new Set(STREAMED_KEYSPACES.map((k) => topicOf(k)));
  const records = c.stream!.filter((r) => streamed.has(r.topic));
  const messages = records.map((r) => {
    const env = JSON.parse(r.value.toString()) as DcpEnvelope;
    const out = changeEventsFor(r.topic, env, opts);
    const { content, ...meta } = env;
    return {
      topic: r.topic, key: r.key, event: env.event, envelope: json({ ...meta, ...(content !== undefined ? { content: '{ … document … }' } : {}) }),
      outcome: out.reason ? `${out.outcome}: ${out.reason}` : out.outcome,
      changes: out.events.map((e) => ({ op: e.operationType, ns: `${e.ns.db}.${e.ns.coll}`, id: String(e.documentKey._id) })),
    };
  });
  const backlog: OutMessage[] = transformMessages(records, opts);
  const sample = backlog.find((m) => JSON.parse(m.value).operationType === 'replace');
  timeline.push({ phase: 'freeze', what: 'Freeze: app user read-only, lag 0, final export', detail: `${records.length} change records waiting (${backlog.length} MongoDB change events after the transform); the PDF receipt is not among them` });
  const final = await exportOf(c, 'cdc-final');

  const sink = async (t: ReturnType<typeof memoryTarget>) => {
    for (const m of backlog) await applyToTarget(t, m.value);
  };
  const runbook = memoryTarget();
  await load(snapshot, runbook, { now: NOW });
  await sink(runbook);
  await load(final, runbook, { now: NOW, binaryOnly: true });
  const wrong = memoryTarget();
  await sink(wrong);
  await load(snapshot, wrong, { now: NOW });
  await load(final, wrong, { now: NOW, binaryOnly: true });

  const sg = (t: ReturnType<typeof memoryTarget>, coll: string, id: string) => t.dbs.get(`${P}sg`)?.get(coll)?.docs.get(id);
  const truth = (ks: string, key: string) => c.items.get(`${ks}|${key}`);
  const hasFile = async (t: ReturnType<typeof memoryTarget>) => {
    for await (const f of t.files(`${P}sg`, 'receipts')) if (f.metadata.legacyKey === receipt) return true;
    return false;
  };
  const state = (d: Record<string, unknown> | undefined, f: (d: Record<string, unknown>) => string = () => 'present') => (d ? f(d) : 'absent');
  const tracked = [
    { what: `invoice ${inv.key.slice(5)}`, couchbase: String((truth('sg.invoices', inv.key)!.value as Record<string, unknown>).status), runbook: state(sg(runbook, 'invoices', inv.key.slice(5)), (d) => String(d.status)), wrong: state(sg(wrong, 'invoices', inv.key.slice(5)), (d) => String(d.status)) },
    { what: 'new customer SG-999001', couchbase: 'present', runbook: state(sg(runbook, 'customers', 'SG-999001')), wrong: state(sg(wrong, 'customers', 'SG-999001')) },
    { what: `deleted outbox event ${outbox.slice(7, 19)}…`, couchbase: 'absent', runbook: state(sg(runbook, 'outbox', outbox.slice(7))), wrong: state(sg(wrong, 'outbox', outbox.slice(7))) },
    { what: `payment with amount "N/A"`, couchbase: 'invalid', runbook: state(sg(runbook, 'payments', pay.slice(5)), () => 'present (old version)') + (runbook.dbs.get(`${P}migration`)?.get('migration_rejects')?.docs.has(`sg.payments|${pay}`) ? ' + in migration_rejects' : ''), wrong: state(sg(wrong, 'payments', pay.slice(5)), () => 'present (old version)') },
    { what: 'expired idempotency key', couchbase: 'absent', runbook: state(sg(runbook, 'idempotency_keys', idem.slice(6))), wrong: state(sg(wrong, 'idempotency_keys', idem.slice(6))) },
    { what: 'new PDF receipt (binary)', couchbase: 'present', runbook: (await hasFile(runbook)) ? 'in GridFS (binary-only)' : 'absent', wrong: (await hasFile(wrong)) ? 'in GridFS (binary-only)' : 'absent' },
  ];
  const vr = await validate(final, runbook, { now: NOW, sampleRate: 0.05 });
  const vw = await validate(final, wrong, { now: NOW, sampleRate: 0.05 });

  // Rollback: what the reverse sync writes back to Couchbase for a document the MongoDB app changed.
  const pol = [...runbook.dbs.get(`${P}sg`)!.get('policies')!.docs.values()].find((d) => d.status === 'IN_FORCE')!;
  const after = { ...pol, outstanding: pol.outstanding, version: Number(pol.version) + 1 };
  const w = reverseChange({ operationType: 'replace', ns: { db: `${P}sg`, coll: 'policies' }, documentKey: { _id: pol._id }, fullDocument: after }, { dbPrefix: P, now: NOW });
  return {
    timeline,
    messages,
    sampleEvent: sample ? JSON.stringify(JSON.parse(sample.value), null, 2) : null,
    tracked,
    validation: { runbook: vr.checks, wrong: vw.checks },
    reverse: { atlas: shell(after, 0, { maxArray: 2 }), couchbase: w && w.op === 'upsert' ? { keyspace: `premiumpay.${w.scope}.${w.collection}`, key: w.key, text: json(w.value) } : null },
  };
}
