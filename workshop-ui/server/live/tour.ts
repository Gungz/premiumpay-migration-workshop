import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connectCouchbase, COLLECTION } from '../../../node-ts/src/adapters/couchbase/couchbaseStore.ts';
import { keyOf } from '../../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import type { EntityName } from '../../../node-ts/src/adapters/entitySpecs.ts';
import { MemoryStore } from '../../../node-ts/src/adapters/inmemory/memoryStore.ts';
import { COLLECTIONS, connectMongo } from '../../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { createApp } from '../../../node-ts/src/app.ts';
import type { DataStore } from '../../../node-ts/src/ports.ts';
import { fakeSdk } from '../../../node-ts/test/fakes/fakeCouchbase.ts';
import { fakeMongoDriver } from '../../../node-ts/test/fakes/fakeMongo.ts';
import { json, shell } from '../format.ts';

/*
 * The PremiumPay tour (Welcome) and "same request, two databases" (Modules 1-3).
 * Three copies of the real API (node-ts createApp, real HTTP on 127.0.0.1) run side by side:
 *   couchbase  CouchbaseStore over the SDK stand-in from node-ts/test/fakes (KV, CAS, expiry, transactions)
 *   mongodb    MongoStore over the driver stand-in (CRUD, sessions, transactions; no aggregation)
 *   memory     the reference backend, which also answers the read models (360, aging, search)
 * Every step sends the same HTTP request to each one and shows what each database now stores.
 * The stand-ins do not parse SQL++ or run aggregations: those read models run on real clusters in Lab 4.
 */
type Backend = 'couchbase' | 'mongodb' | 'memory';
const BACKENDS: Backend[] = ['couchbase', 'mongodb', 'memory'];
const START = Date.parse('2026-11-19T02:00:00.000Z');

export const FIXTURES = {
  customers: [{ customerId: 'SG-000981', fullName: 'Tan Wei Ming', email: 'wm.tan@example.sg', city: 'Singapore' }],
  policies: [
    { policyNo: 'SG-POL-000123', customerId: 'SG-000981', annualPremium: '1840.50', effectiveDate: '2026-01-05', billing: { frequency: 'MONTHLY', method: 'CARD', dueDay: 5, graceDays: 31 } },
  ],
  claims: [{ claimId: 'SG-CLM-000045', policyNo: 'SG-POL-000123', claimedAmount: '5200.00', incidentDate: '2026-09-12', type: 'HOSPITALISATION', notes: 'Admitted to hospital for dengue fever, 4 nights ward stay' }],
};

interface Ref {
  entity: EntityName | 'counter';
  id: string;
  market?: 'sg' | 'id';
}
interface Vars {
  paymentId?: string;
  sessionId?: string;
}
interface Step {
  id: string;
  title: string;
  explain: string;
  method: 'GET' | 'POST';
  path: (v: Vars) => string;
  headers?: Record<string, string>;
  body?: (v: Vars) => unknown;
  /** Read models the stand-ins cannot run. */
  memoryOnly?: boolean;
  show?: (v: Vars) => Ref[];
  ledgerOf?: (v: Vars) => string | undefined;
  after?: (v: Vars, body: any) => void;
}

const settle = (v: Vars) => ({ type: 'PAYMENT', id: v.paymentId, status: 'SETTLED', gatewayRef: 'GW-TOUR-1', at: '2026-11-19T02:05:00Z' });

export const STEPS: Step[] = [
  {
    id: 'fixtures', title: 'Load a customer, a policy and a claim', method: 'POST', path: () => '/admin/fixtures', body: () => FIXTURES,
    explain: 'One repository call per entity. Couchbase stores the legacy shape (key prefix, `type`, `cust::` reference, dd/MM/yyyy date, premium as a string); MongoDB stores the target shape (`_id`, Decimal128, ISODate, `version`).',
    show: () => [{ entity: 'policy', id: 'SG-POL-000123' }, { entity: 'customer', id: 'SG-000981' }],
  },
  {
    id: 'invoices', title: 'Generate the premium installments', method: 'POST', path: () => '/policies/SG-POL-000123/invoices:generate', body: () => ({ throughPeriod: '2026-11' }),
    explain: 'Eleven monthly invoices. Invoice numbers come from an atomic counter: a binary counter document on Couchbase, `findOneAndUpdate` + `$inc` on MongoDB.',
    show: () => [{ entity: 'invoice', id: 'SG-POL-000123::2026-11' }, { entity: 'counter', id: 'invoice::SG' }],
  },
  {
    id: 'pay', title: 'Accept a payment (Idempotency-Key)', method: 'POST', path: () => '/payments', headers: { 'Idempotency-Key': 'tour-pay-1' }, body: () => ({ policyNo: 'SG-POL-000123', amount: '400.00', method: 'CARD' }),
    explain: 'The idempotency record and the payment session expire: Couchbase keeps expiry in document metadata (24 h, 15 min); MongoDB keeps an `expiresAt` field that a TTL index deletes.',
    after: (v, b) => {
      v.paymentId = b?.payment?.paymentId;
      v.sessionId = b?.payment?.sessionId ?? undefined;
    },
    show: (v) => [{ entity: 'payment', id: v.paymentId! }, { entity: 'idempotency', id: 'tour-pay-1', market: 'sg' }, ...(v.sessionId ? [{ entity: 'session' as const, id: v.sessionId }] : [])],
  },
  {
    id: 'settle', title: 'Gateway webhook: SETTLED', method: 'POST', path: () => '/webhooks/gateway', body: settle,
    explain: 'One transaction allocates the payment oldest-invoice-first, updates the policy (`recentPayments`, `outstanding`) and posts a balanced ledger. On Capella free tier the legacy app writes the ledger after commit (no Eventing); on EE the `pp_payment_settled` Eventing function does it asynchronously.',
    show: (v) => [{ entity: 'payment', id: v.paymentId! }, { entity: 'policy', id: 'SG-POL-000123' }],
    ledgerOf: (v) => v.paymentId,
  },
  {
    id: 'replay', title: 'The gateway retries the same webhook', method: 'POST', path: () => '/webhooks/gateway', body: settle,
    explain: 'Webhooks arrive at least once. The second delivery is recognised (`DUPLICATE`) and changes nothing: no second ledger posting.',
    ledgerOf: (v) => v.paymentId,
  },
  {
    id: 'p360', title: 'Policy 360', method: 'GET', path: () => '/policies/SG-POL-000123/360', memoryOnly: true,
    explain: 'A read model. Couchbase: one SQL++ statement with ANSI JOIN, NEST and subqueries (`policy360.sql`). MongoDB: `$lookup` stages (`policy360Pipeline`). Lab 4 ports it.',
  },
  {
    id: 'aging', title: 'Receivables aging', method: 'GET', path: () => '/reports/aging?market=SG&asOf=2026-11-19', memoryOnly: true,
    explain: 'SQL++ window functions (`aging.sql`) become `$setWindowFields` (`agingPipeline`).',
  },
  {
    id: 'search', title: 'Fuzzy customer search ("tan wei minh")', method: 'GET', path: () => '/search/customers?q=tan%20wei%20minh', memoryOnly: true,
    explain: 'Couchbase FTS match query with fuzziness 1 becomes Atlas Search `compound.must` of fuzzy `text` clauses (terms of 4+ characters). The misspelt "minh" still finds Tan Wei Ming.',
  },
];

interface Instance {
  name: Backend;
  store: DataStore;
  server: Server;
  url: string;
  vars: Vars;
  cb?: ReturnType<typeof fakeSdk>['cluster'];
  mongo?: ReturnType<typeof fakeMongoDriver>['server'];
}

interface World {
  now: number;
  inst: Instance[];
  done: string[];
  results: Map<string, unknown>;
  used: number;
}
/** One tour per browser (client id), so attendees on the venue network do not share state. */
const worlds = new Map<string, World>();
const MAX_WORLDS = 40;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function reset(client = 'default'): Promise<{ steps: Array<Pick<Step, 'id' | 'title' | 'explain' | 'method' | 'memoryOnly'> & { path: string }> }> {
  await close(client);
  if (worlds.size >= MAX_WORLDS) {
    const oldest = [...worlds.entries()].sort((a, b) => a[1].used - b[1].used)[0][0];
    await close(oldest);
  }
  const w: World = { now: START, inst: [], done: [], results: new Map(), used: Date.now() };
  const now = () => w.now;
  const opts = { admin: true, clock: () => new Date(w.now), notifier: { notify: async () => undefined } };
  for (const name of BACKENDS) {
    let store: DataStore;
    let cb: Instance['cb'];
    let mongo: Instance['mongo'];
    if (name === 'couchbase') {
      const f = fakeSdk(now);
      cb = f.cluster;
      store = await connectCouchbase({ CB_CONNSTR: 'couchbase://tour', CB_USERNAME: 'u', CB_PASSWORD: 'p', CB_SETTLEMENT_MODE: 'post-commit', CB_USE_UDFS: 'false' }, f.sdk);
    } else if (name === 'mongodb') {
      const f = fakeMongoDriver();
      mongo = f.server;
      store = await connectMongo({ MONGODB_URI: 'mongodb://tour', MONGODB_DB_PREFIX: 'premiumpay_' }, f.driver, { now });
    } else store = new MemoryStore({ now });
    const { server } = createApp(store, opts);
    w.inst.push({ name, store, server, url: await listen(server), vars: {}, cb, mongo });
  }
  worlds.set(client, w);
  return { steps: STEPS.map((s) => ({ id: s.id, title: s.title, explain: s.explain, method: s.method, memoryOnly: s.memoryOnly, path: s.path({ paymentId: '{paymentId}' }) })) };
}

export async function close(client?: string): Promise<void> {
  for (const k of client === undefined ? [...worlds.keys()] : [client]) {
    const w = worlds.get(k);
    if (!w) continue;
    worlds.delete(k);
    for (const i of w.inst) await new Promise((r) => i.server.close(r));
  }
}

const market = (r: Ref) => r.market ?? (r.id.startsWith('ID-') ? 'id' : 'sg');

function couchbaseDoc(i: Instance, r: Ref) {
  if (r.entity === 'counter') {
    const rec = i.cb!.data.get('_default.control')?.get(`counter::${r.id}`);
    return rec ? { where: '_default.control', key: `counter::${r.id}`, meta: `binary counter · cas ${rec.cas}`, text: String((rec.content as { value?: unknown }).value ?? rec.content) } : null;
  }
  const ks = `${market(r)}.${COLLECTION[r.entity]}`;
  const key = keyOf(r.entity, r.id);
  const rec = i.cb!.data.get(ks)?.get(key);
  if (!rec) return null;
  const exp = rec.expiresAt ? ` · expiry ${new Date(rec.expiresAt).toISOString()} (metadata, not in the JSON)` : '';
  return { where: `premiumpay.${ks}`, key, meta: `cas ${rec.cas}${exp}`, text: json(rec.content) };
}

function mongoDoc(i: Instance, r: Ref) {
  const coll = r.entity === 'counter' ? 'counters' : COLLECTIONS[r.entity];
  const ns = `premiumpay_${market(r)}.${coll}`;
  const doc = (i.mongo!.data.get(ns) as Map<string, { doc: unknown }> | undefined)?.get(r.id)?.doc;
  return doc ? { where: ns, key: `_id: '${r.id}'`, meta: r.entity === 'idempotency' || r.entity === 'session' ? 'deleted by the TTL index on expiresAt' : '', text: shell(doc) } : null;
}

function ledger(i: Instance, refId: string): string[] {
  if (i.name === 'couchbase') {
    return [...(i.cb!.data.get('sg.ledger')?.values() ?? [])].map((r) => r.content as Record<string, unknown>).filter((d) => d.refId === refId).map((d) => `${d.entryId}  ${d.account} ${d.side} ${d.amount}`);
  }
  if (i.name === 'mongodb') {
    return [...((i.mongo!.data.get('premiumpay_sg.ledger_entries') as Map<string, { doc: Record<string, unknown> }> | undefined)?.values() ?? [])]
      .map((r) => r.doc).filter((d) => d.refId === refId).map((d) => `${d._id}  ${d.account} ${d.side} Decimal128('${String(d.amount)}')`);
  }
  return [];
}

/**
 * Runs step `id`, first running any earlier step that has not run yet (the presenter may jump ahead).
 * A step that already ran returns its recorded result; `rerun` sends the request again (e.g. a replayed webhook).
 */
export async function step(id: string, client = 'default', rerun = false): Promise<unknown> {
  if (!worlds.has(client)) await reset(client);
  const w = worlds.get(client)!;
  w.used = Date.now();
  const k = STEPS.findIndex((x) => x.id === id);
  if (k < 0) throw new Error(`unknown tour step ${id}`);
  if (!rerun && w.results.has(id)) return { ...(w.results.get(id) as object), done: w.done };
  for (const p of STEPS.slice(0, k)) if (!p.memoryOnly && !w.done.includes(p.id)) await runStep(w, p);
  return runStep(w, STEPS[k]);
}

async function runStep(w: World, s: Step): Promise<unknown> {
  const id = s.id;
  w.now += 60_000;
  const results = [];
  for (const i of w.inst) {
    if (s.memoryOnly && i.name !== 'memory') {
      results.push({ backend: i.name, skipped: i.name === 'couchbase' ? 'SQL++ / FTS: runs on the lab cluster' : 'aggregation / $search: runs on Atlas' });
      continue;
    }
    const t0 = performance.now();
    const res = await fetch(i.url + s.path(i.vars), {
      method: s.method,
      headers: { 'content-type': 'application/json', ...(s.headers ?? {}) },
      ...(s.body ? { body: JSON.stringify(s.body(i.vars)) } : {}),
    });
    const body = await res.json();
    s.after?.(i.vars, body);
    const refs = s.show?.(i.vars) ?? [];
    const docs = i.name === 'couchbase' ? refs.map((r) => couchbaseDoc(i, r)) : i.name === 'mongodb' ? refs.map((r) => mongoDoc(i, r)) : [];
    const ref = s.ledgerOf?.(i.vars);
    results.push({ backend: i.name, status: res.status, ms: Math.round(performance.now() - t0), body, docs: docs.filter(Boolean), ledger: ref ? ledger(i, ref) : undefined });
  }
  if (!w.done.includes(id)) w.done.push(id);
  const out = { id, request: { method: s.method, path: s.path(w.inst[0].vars), headers: s.headers ?? {}, body: s.body?.(w.inst[0].vars) }, results };
  w.results.set(id, out);
  return { ...out, done: w.done };
}
