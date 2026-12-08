import { type EntityName, type FieldSpec, SPECS } from '../../node-ts/src/adapters/entitySpecs.ts';
import { KEY_PREFIX } from '../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import { BSON_LIMIT } from './schema.ts';
import { type Doc, readCounters, readExpiry, readManifest, readRecords } from './source.ts';
import { entityOf, isTxnRecord } from './transform.ts';

/*
 * Step 0 of the playbook: inventory the source before writing any transform rule.
 * Profiles every keyspace (counts, sizes, key patterns, `type` values in _default) and every
 * typed field (how money and dates are actually stored, missing vs null), then writes
 * migration-inventory.md: the evidence attendees turn into transform rules in Lab 3.
 */
export interface FieldProfile {
  [kind: string]: number;
}

export interface Inventory {
  documents: number;
  bytes: number;
  keyspaces: Record<string, { count: number; bytes: number; maxBytes: number; maxKey: string; prefixes: Record<string, number>; types: Record<string, number> }>;
  fields: Record<string, Record<string, FieldProfile>>;
  shapes: Record<string, Record<string, number>>;
  oversized: Array<{ key: string; keyspace: string; bytes: number }>;
  unknown: Array<{ key: string; keyspace: string; type: unknown }>;
  /** Couchbase transaction metadata (_txn:...) found in the export: system documents, skipped by the transformer. */
  txnRecords: number;
  expiry: Record<string, number>;
  binary: { count: number; bytes: number; contentTypes: Record<string, number> };
  counters: Record<string, number>;
}

const inc = (o: Record<string, number>, k: string, n = 1) => (o[k] = (o[k] ?? 0) + n);

export function kindOf(v: unknown, as: 'money' | 'date' | 'ts'): string {
  if (v === undefined) return 'missing';
  if (v === null) return 'null';
  if (typeof v === 'number') {
    // IDR has no minor unit and S$150.00 is the JSON number 150, so integers are ordinary here.
    if (as === 'money') return !Number.isInteger(v) && String(v).replace(/^-?\d+\./, '').length > 2 ? 'number (float noise)' : 'number';
    return v > 1e11 ? 'number (epoch ms)' : 'number (epoch s)';
  }
  if (typeof v === 'string') {
    if (as === 'money') return /^-?\d+(\.\d+)?$/.test(v) ? 'string (decimal)' : `string (non-numeric: "${v.slice(0, 12)}")`;
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(v)) return 'string (dd/MM/yyyy)';
    if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return 'string (ISO date-time)';
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'string (ISO date)';
    return 'string (other)';
  }
  return typeof v;
}

function profileFields(acc: Record<string, FieldProfile>, spec: FieldSpec, doc: Doc, path = '') {
  for (const as of ['money', 'date', 'ts'] as const) for (const f of spec[as] ?? []) inc((acc[path + f] ??= {}), kindOf(doc[f], as));
  for (const [f, sub] of Object.entries(spec.nested ?? {})) {
    const v = doc[f];
    const items = Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : [];
    for (const x of items) if (x && typeof x === 'object') profileFields(acc, sub, x as Doc, `${path}${f}.`);
  }
}

const OPTIONAL_FIELDS: Partial<Record<EntityName, string[]>> = { customer: ['email', 'phone'], payment: ['idempotencyKey', 'sessionId', 'amountMinor', 'amount'] };

export async function assess(dir: string): Promise<Inventory> {
  const inv: Inventory = { documents: 0, bytes: 0, keyspaces: {}, fields: {}, shapes: {}, oversized: [], unknown: [], txnRecords: 0, expiry: {}, binary: { count: 0, bytes: 0, contentTypes: {} }, counters: {} };
  for await (const r of readRecords(dir)) {
    inv.documents++;
    inv.bytes += r.bytes;
    const ks = `${r.scope}.${r.collection}`;
    const k = (inv.keyspaces[ks] ??= { count: 0, bytes: 0, maxBytes: 0, maxKey: '', prefixes: {}, types: {} });
    k.count++;
    k.bytes += r.bytes;
    if (r.bytes > k.maxBytes) {
      k.maxBytes = r.bytes;
      k.maxKey = r.key;
    }
    inc(k.prefixes, /^([a-z]+)::/.exec(r.key)?.[1] ?? '(none)');
    inc(k.types, String(r.value.type ?? '(missing)'));
    if (r.bytes > BSON_LIMIT * 0.9) inv.oversized.push({ key: r.key, keyspace: ks, bytes: r.bytes });
    if (isTxnRecord(r.key)) {
      inv.txnRecords++;
      continue;
    }
    const e = entityOf(r);
    if (!e) {
      inv.unknown.push({ key: r.key, keyspace: ks, type: r.value.type ?? null });
      continue;
    }
    profileFields((inv.fields[e] ??= {}), SPECS[e], r.value);
    for (const f of OPTIONAL_FIELDS[e] ?? []) inc((inv.shapes[`${e}.${f}`] ??= {}), !(f in r.value) ? 'missing' : r.value[f] === null ? 'null' : 'present');
    if (!r.key.startsWith(KEY_PREFIX[e])) inc((inv.shapes[`${e}.key`] ??= {}), 'unexpected prefix');
  }
  for (const [k] of await readExpiry(dir)) inc(inv.expiry, k.split('|')[0]);
  for (const b of await readManifest(dir)) {
    inv.binary.count++;
    inv.binary.bytes += b.bytes;
    inc(inv.binary.contentTypes, b.contentType);
  }
  inv.counters = await readCounters(dir);
  return inv;
}

const mb = (b: number) => `${(b / 1048576).toFixed(b > 1048576 ? 1 : 3)} MB`;
const fmt = (o: Record<string, number>) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(', ');

export function inventoryMarkdown(inv: Inventory, source: string): string {
  const L: string[] = [];
  L.push('# Migration inventory', '', `Source: \`${source}\`  `, `Documents: ${inv.documents} (${mb(inv.bytes)} of JSON), plus ${inv.binary.count} binary values (${mb(inv.binary.bytes)})`, '');
  L.push('## Keyspaces', '', '| Keyspace | Documents | Size | Largest document | Key prefixes | `type` values |', '|---|---:|---:|---|---|---|');
  for (const [ks, k] of Object.entries(inv.keyspaces).sort()) L.push(`| ${ks} | ${k.count} | ${mb(k.bytes)} | ${k.maxKey} (${mb(k.maxBytes)}) | ${fmt(k.prefixes)} | ${fmt(k.types)} |`);
  if (inv.binary.count) L.push(`| _default._default (binary) | ${inv.binary.count} | ${mb(inv.binary.bytes)} | | receipt | ${fmt(inv.binary.contentTypes)} |`);
  L.push('', '## How typed fields are stored', '', 'One row per money or date field that has more than one representation. These rows become transform rules.', '', '| Entity | Field | Representations |', '|---|---|---|');
  const mixed: string[] = [];
  for (const [e, fields] of Object.entries(inv.fields).sort()) {
    for (const [f, kinds] of Object.entries(fields).sort()) {
      const real = Object.keys(kinds).filter((k) => k !== 'null' && k !== 'missing');
      if (real.length > 1 || real.some((k) => /float noise|epoch|dd\/MM|non-numeric/.test(k))) {
        L.push(`| ${e} | ${f} | ${fmt(kinds)} |`);
        mixed.push(`${e}.${f}`);
      }
    }
  }
  L.push('', '## Missing versus null', '', '| Field | Counts |', '|---|---|');
  for (const [f, c] of Object.entries(inv.shapes).sort()) L.push(`| ${f} | ${fmt(c)} |`);
  L.push('', '## Findings', '');
  const findings: string[] = [];
  const dflt = inv.keyspaces['_default._default'];
  if (dflt) findings.push(`**_default._default holds ${dflt.count} documents** (${fmt(dflt.types)}). Split by \`type\` into the entity collections.`);
  if (inv.binary.count) findings.push(`**${inv.binary.count} binary (non-JSON) values** in _default._default. Store them in GridFS (bucket \`receipts\`) and keep the legacy key in metadata.`);
  for (const o of inv.oversized) findings.push(`**Oversized document** ${o.key} in ${o.keyspace}: ${mb(o.bytes)} of JSON. That is over or near the 16 MB BSON limit, so split it (bucket pattern) or reject it.`);
  if (Object.keys(inv.expiry).length) findings.push(`**Documents with expiry**: ${fmt(inv.expiry)}. Expiry is metadata, not part of the JSON. Carry it as \`expiresAt\` and add a TTL index. Skip documents that have already expired.`);
  const v1 = inv.shapes['payment.amountMinor']?.present ?? 0;
  if (v1) findings.push(`**${v1} payments in the old v1 shape** (\`amountMinor\` integer minor units, epoch timestamps, no idempotencyKey/sessionId). Apply the app's read shim (\`upgradeLegacy\`).`);
  if (mixed.length) findings.push(`**Fields with mixed representations**: ${mixed.join(', ')}. Normalise them to Decimal128 / BSON Date with the shared codec. Never use \`parseFloat\`.`);
  const em = inv.shapes['customer.email'];
  if (em && em.missing && em.null) findings.push(`**customer.email**: ${em.missing} documents are missing the field and ${em.null} hold an explicit null. These are different business states, so keep the distinction (do not \`$set\` null on missing).`);
  if (inv.unknown.length) findings.push(`**${inv.unknown.length} documents with no application type**: ${inv.unknown.map((u) => `${u.key} (${u.keyspace})`).join(', ')}. Route them to \`migration_rejects\` and get a decision from the data owner.`);
  if (inv.txnRecords) findings.push(`**${inv.txnRecords} Couchbase transaction records** (\`_txn:...\`) in _default._default: metadata of the app's distributed transactions, not business data. The transformer skips them; MongoDB transactions need nothing equivalent.`);
  if (Object.keys(inv.counters).length) findings.push(`**Counters** ${fmt(inv.counters)} are binary documents in _default.control. Seed the \`counters\` collection with these values.`);
  findings.forEach((f, i) => L.push(`${i + 1}. ${f}`));
  return `${L.join('\n')}\n`;
}
