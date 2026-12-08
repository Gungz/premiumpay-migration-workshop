import { COLLECTION as CB_COLLECTION } from '../../node-ts/src/adapters/couchbase/couchbaseStore.ts';
import { fromLegacy, idOfKey, KEY_PREFIX, upgradeLegacy } from '../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import { type EntityName, SPECS } from '../../node-ts/src/adapters/entitySpecs.ts';
import { type DecimalCtor, toMongo } from '../../node-ts/src/adapters/mongodb/mongoCodec.ts';
import { COLLECTIONS, RECON_CHUNKS } from '../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { BSON_LIMIT, bsonSize, schemaErrors } from './schema.ts';
import type { Doc, SourceRecord } from './source.ts';

/*
 * One legacy record -> zero or more target writes (plan section 5.1, step 2):
 *   1. route: collection -> entity; _default._default split by `type`; unknown -> reject
 *   2. _id: strip the key prefix (pay::SG-PAY-... -> SG-PAY-...), check it matches the id field
 *   3. read: upgradeLegacy (v1 payments) + fromLegacy (floats / strings / minor units -> decimal,
 *      ISO / epoch / dd/MM/yyyy -> ISO, cust:: refs, claimType/eventType renames)
 *   4. write: toMongo -> Decimal128, BSON Date, schemaVersion 2, version 1, legacyKey
 *   5. TTL: Couchbase expiry metadata (or the collection maxTTL) -> expiresAt; already expired -> skipped
 *   6. checks: $jsonSchema validator, 16 MB BSON limit (recon runs are split into recon_run_results)
 * The same codec functions the apps use, so a migrated document is exactly what the MongoDB app writes.
 */
export const ENTITY_OF_COLLECTION: Record<string, EntityName> = Object.fromEntries(Object.entries(CB_COLLECTION).map(([e, c]) => [c, e as EntityName]));
const TTL_SECONDS: Partial<Record<EntityName, number>> = { idempotency: 86_400, session: 900 };
const VERSIONLESS = new Set<EntityName>(['ledger', 'outbox', 'idempotency', 'session']);
const CHUNK_BYTES = 4 * 1024 * 1024;
const RAW_LIMIT = 64 * 1024;

export type RejectReason =
  | 'UNKNOWN_TYPE' | 'KEY_PATTERN' | 'ID_MISMATCH' | 'UNKNOWN_MARKET' | 'INVALID_AMOUNT' | 'INVALID_DATE'
  | 'SCHEMA_VALIDATION' | 'OVERSIZED' | 'TRANSFORM_ERROR' | 'WRITE_ERROR';

export interface Write {
  db: string;
  collection: string;
  doc: Doc;
}

export interface Reject {
  _id: string;
  key: string;
  scope: string;
  collection: string;
  reason: RejectReason;
  detail: string;
  raw: string;
}

export type Outcome =
  | { kind: 'write'; entity: EntityName; writes: Write[]; split?: number }
  | { kind: 'reject'; reject: Reject }
  | { kind: 'skip'; reason: 'EXPIRED' | 'SYSTEM' };

export interface TransformOptions {
  D: DecimalCtor;
  dbPrefix: string;
  /** keyspace|key -> expiry epoch seconds (from expiry.jsonl). */
  expiry: Map<string, number>;
  /** Wall clock for TTL decisions (epoch ms). */
  now: number;
  validators: Record<string, unknown>;
}

export const dbOf = (prefix: string, market: string) => `${prefix}${market.toLowerCase()}`;
export const rejectId = (r: Pick<SourceRecord, 'scope' | 'collection' | 'key'>) => `${r.scope}.${r.collection}|${r.key}`;
/**
 * Keys of Couchbase's distributed-transaction metadata (_txn:atr-..., _txn:client-record). The legacy
 * app's transactions leave them in premiumpay._default._default; they are not application data.
 */
export const isTxnRecord = (key: string) => key.startsWith('_txn:');

export function reject(r: SourceRecord, reason: RejectReason, detail: string): Outcome {
  const raw = JSON.stringify(r.value);
  return { kind: 'reject', reject: { _id: rejectId(r), key: r.key, scope: r.scope, collection: r.collection, reason, detail, raw: raw.length > RAW_LIMIT ? `${raw.slice(0, RAW_LIMIT)}...(truncated)` : raw } };
}

export function entityOf(r: SourceRecord): EntityName | null {
  if (r.collection === '_default') {
    const t = r.value.type;
    return typeof t === 'string' && t in SPECS ? (t as EntityName) : null;
  }
  return ENTITY_OF_COLLECTION[r.collection] ?? null;
}

function classify(e: unknown): RejectReason {
  const m = (e as Error)?.message ?? '';
  if (/Invalid amount/.test(m)) return 'INVALID_AMOUNT';
  if (/Unparseable date|Invalid time value/.test(m)) return 'INVALID_DATE';
  return 'TRANSFORM_ERROR';
}

export function transformRecord(r: SourceRecord, o: TransformOptions): Outcome {
  if (r.scope === '_default' && (r.collection === 'control' || r.collection === 'eventing_meta')) return { kind: 'skip', reason: 'SYSTEM' };
  // Couchbase transaction metadata (active transaction records, the client record) in the default collection.
  if (isTxnRecord(r.key)) return { kind: 'skip', reason: 'SYSTEM' };
  const entity = entityOf(r);
  if (!entity) return reject(r, 'UNKNOWN_TYPE', r.collection === '_default' ? `type ${JSON.stringify(r.value.type ?? null)} is not an application entity` : `unknown collection ${r.collection}`);
  if (!r.key.startsWith(KEY_PREFIX[entity])) return reject(r, 'KEY_PATTERN', `expected key prefix ${KEY_PREFIX[entity]}`);
  const id = idOfKey(r.key);
  const idField = SPECS[entity].idField;

  let canonical: Doc;
  try {
    const upgraded = upgradeLegacy(entity, r.value);
    if (upgraded[idField] !== undefined && upgraded[idField] !== id) return reject(r, 'ID_MISMATCH', `${idField} ${JSON.stringify(upgraded[idField])} != key ${id}`);
    canonical = fromLegacy<Doc>(entity, { ...upgraded, [idField]: id });
  } catch (e) {
    return reject(r, classify(e), (e as Error).message);
  }
  const market = String(canonical.market ?? (r.scope !== '_default' ? r.scope : id.slice(0, 2))).toUpperCase();
  if (market !== 'SG' && market !== 'ID') return reject(r, 'UNKNOWN_MARKET', `market ${market}`);

  let doc: Doc;
  try {
    // Same shape the MongoDB app writes: versioned entities start at version 1; append-only
    // (ledger, outbox) and TTL documents carry no version (see MongoStore.enc / upsertOnce).
    doc = toMongo(entity, VERSIONLESS.has(entity) ? canonical : { ...canonical, _rev: 1 }, o.D);
  } catch (e) {
    return reject(r, classify(e), (e as Error).message);
  }
  doc.legacyKey = r.key;

  const ttl = TTL_SECONDS[entity];
  if (ttl) {
    const exp = o.expiry.get(`${r.scope}.${r.collection}|${r.key}`);
    const expiresMs = exp ? exp * 1000 : Date.parse(String(canonical.createdAt)) + ttl * 1000; // collection maxTTL
    if (!(expiresMs > o.now)) return { kind: 'skip', reason: 'EXPIRED' };
    doc.expiresAt = new Date(expiresMs);
  }

  const db = dbOf(o.dbPrefix, market);
  const collection = COLLECTIONS[entity];
  const v = o.validators[collection];
  if (v) {
    const errs = schemaErrors(v, doc);
    if (errs.length) return reject(r, 'SCHEMA_VALIDATION', errs.slice(0, 5).join('; '));
  }

  const size = bsonSize(doc);
  if (size <= BSON_LIMIT) return { kind: 'write', entity, writes: [{ db, collection, doc }] };
  if (entity !== 'recon') return reject(r, 'OVERSIZED', `${size} bytes > 16 MB BSON limit`);

  // Bucket pattern: header in recon_runs, results in ~4 MB chunks (MongoStore.recon.get reassembles).
  const results = (doc.results as unknown[]) ?? [];
  const chunks: unknown[][] = [];
  let cur: unknown[] = [];
  let curBytes = 0;
  for (const x of results) {
    const b = bsonSize({ x }) - 5;
    if (curBytes + b > CHUNK_BYTES && cur.length) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(x);
    curBytes += b;
  }
  if (cur.length) chunks.push(cur);
  const { results: _drop, ...header } = doc;
  void _drop;
  const writes: Write[] = [{ db, collection, doc: { ...header, resultChunks: chunks.length } }];
  chunks.forEach((c, i) => writes.push({ db, collection: RECON_CHUNKS, doc: { _id: `${doc._id}#${String(i + 1).padStart(4, '0')}`, runId: doc._id, chunk: i + 1, results: c, schemaVersion: doc.schemaVersion } }));
  return { kind: 'write', entity, writes, split: chunks.length };
}
