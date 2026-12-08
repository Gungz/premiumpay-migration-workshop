import type { DecimalCtor } from '../../node-ts/src/adapters/mongodb/mongoCodec.ts';
import { schemaErrors } from './schema.ts';
import type { Doc } from './source.ts';

/*
 * Where the toolkit writes. Two implementations behind one interface:
 *   atlasTarget   MongoDB Node driver 6.x (unordered bulkWrite, GridFS)
 *   memoryTarget  in-process, for offline rehearsal (`npm run rehearse`) and the tests; it enforces
 *                 _id and unique-index duplicates (E11000) and $jsonSchema validators (121) like the server
 */
export interface WriteError {
  index: number;
  code: number;
  message: string;
}

export interface StoredFile {
  filename: string;
  metadata: Doc;
  data: Buffer;
}

export interface MongoTarget {
  readonly name: string;
  readonly D: DecimalCtor;
  ensureCollection(db: string, coll: string, validator?: unknown): Promise<void>;
  createIndex(db: string, coll: string, key: Record<string, 1 | -1>, options: Doc & { name: string }): Promise<void>;
  /** Unordered replace-with-upsert by _id (idempotent re-runs). Returns per-document failures. */
  bulkReplace(db: string, coll: string, docs: Doc[]): Promise<WriteError[]>;
  /** Delete by _id (no-op if absent). The CDC sink's delete, for the offline rehearsal and tests. */
  deleteOne(db: string, coll: string, id: unknown): Promise<void>;
  scan(db: string, coll: string): AsyncIterable<Doc>;
  findById(db: string, coll: string, id: string): Promise<Doc | null>;
  count(db: string, coll: string): Promise<number>;
  putFile(db: string, bucket: string, filename: string, data: Buffer, metadata: Doc): Promise<void>;
  files(db: string, bucket: string): AsyncIterable<StoredFile>;
  dropDatabase(db: string): Promise<void>;
  close(): Promise<void>;
}

/** Decimal128 stand-in: toMinor()/normalizeAmount() read it through `_bsontype` + toString(). */
export class MemDecimal {
  readonly _bsontype = 'Decimal128';
  private readonly s: string;
  constructor(s: string) {
    this.s = s;
  }
  static fromString(s: string) {
    return new MemDecimal(s);
  }
  toString() {
    return this.s;
  }
}

/** Deep copy that keeps Date / Decimal128 / Buffer instances (structuredClone would turn MemDecimal into a plain object). */
function copy<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as T;
  if (v instanceof MemDecimal || Buffer.isBuffer(v)) return v;
  if (Array.isArray(v)) return v.map(copy) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) as T;
  return v;
}

interface MemColl {
  docs: Map<string, Doc>;
  validator?: unknown;
  /** Unique indexes: value tuple (JSON) -> owning _id, so a duplicate check is O(1). */
  unique: Array<{ name: string; fields: string[]; owners: Map<string, string> }>;
}

export function memoryTarget(): MongoTarget & { dbs: Map<string, Map<string, MemColl>> } {
  const dbs = new Map<string, Map<string, MemColl>>();
  const files = new Map<string, Map<string, StoredFile>>();
  const coll = (db: string, c: string): MemColl => {
    let d = dbs.get(db);
    if (!d) dbs.set(db, (d = new Map()));
    let x = d.get(c);
    if (!x) d.set(c, (x = { docs: new Map(), unique: [] }));
    return x;
  };
  const get = (d: Doc, p: string) => p.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Doc)[k]), d);
  return {
    name: 'memory',
    D: MemDecimal,
    dbs,
    async ensureCollection(db, c, validator) {
      const x = coll(db, c);
      if (validator) x.validator = validator;
    },
    async createIndex(db, c, key, options) {
      if (!options.unique) return;
      const x = coll(db, c);
      const fields = Object.keys(key);
      const owners = new Map<string, string>();
      for (const [id, d] of x.docs) owners.set(JSON.stringify(fields.map((f) => get(d, f))), id);
      x.unique.push({ name: options.name, fields, owners });
    },
    async bulkReplace(db, c, docs) {
      const x = coll(db, c);
      const errors: WriteError[] = [];
      docs.forEach((d, index) => {
        const id = String(d._id);
        if (x.validator) {
          const errs = schemaErrors(x.validator as Doc, d);
          if (errs.length) return errors.push({ index, code: 121, message: `Document failed validation: ${errs[0]}` });
        }
        const vals = x.unique.map((u) => JSON.stringify(u.fields.map((f) => get(d, f))));
        const clash = x.unique.findIndex((u, i) => {
          const owner = u.owners.get(vals[i]);
          return owner !== undefined && owner !== id;
        });
        if (clash >= 0) return errors.push({ index, code: 11000, message: `E11000 duplicate key error index: ${x.unique[clash].name}` });
        const prev = x.docs.get(id);
        x.unique.forEach((u, i) => {
          if (prev) u.owners.delete(JSON.stringify(u.fields.map((f) => get(prev, f))));
          u.owners.set(vals[i], id);
        });
        x.docs.set(id, copy(d));
      });
      return errors;
    },
    async deleteOne(db, c, id) {
      const x = coll(db, c);
      const prev = x.docs.get(String(id));
      if (!prev) return;
      for (const u of x.unique) u.owners.delete(JSON.stringify(u.fields.map((f) => get(prev, f))));
      x.docs.delete(String(id));
    },
    async *scan(db, c) {
      for (const d of coll(db, c).docs.values()) yield copy(d);
    },
    async findById(db, c, id) {
      const d = coll(db, c).docs.get(id);
      return d ? copy(d) : null;
    },
    async count(db, c) {
      return dbs.get(db)?.get(c)?.docs.size ?? 0;
    },
    async putFile(db, bucket, filename, data, metadata) {
      const k = `${db}.${bucket}`;
      if (!files.has(k)) files.set(k, new Map());
      files.get(k)!.set(filename, { filename, metadata, data: Buffer.from(data) });
    },
    async *files(db, bucket) {
      for (const f of files.get(`${db}.${bucket}`)?.values() ?? []) yield f;
    },
    async dropDatabase(db) {
      dbs.delete(db);
      for (const k of [...files.keys()]) if (k.startsWith(`${db}.`)) files.delete(k);
    },
    async close() {},
  };
}

/** Real Atlas target. Needs `npm install` (mongodb 6.x). Not exercised by the offline tests. */
export async function atlasTarget(uri: string): Promise<MongoTarget> {
  const m = await import('mongodb' as string).catch(() => {
    throw new Error('the mongodb package is not installed: run `npm install` in migration-toolkit/');
  });
  const client = new m.MongoClient(uri, { appName: 'premiumpay-migration' });
  await client.connect();
  const c = (db: string, coll: string) => client.db(db).collection(coll);
  return {
    name: 'atlas',
    D: m.Decimal128,
    async ensureCollection(db, coll, validator) {
      const exists = (await client.db(db).listCollections({ name: coll }, { nameOnly: true }).toArray()).length > 0;
      if (!exists) await client.db(db).createCollection(coll, validator ? { validator, validationLevel: 'strict', validationAction: 'error' } : {});
      else if (validator) await client.db(db).command({ collMod: coll, validator, validationLevel: 'strict', validationAction: 'error' });
    },
    async createIndex(db, coll, key, options) {
      await c(db, coll).createIndex(key, options);
    },
    async bulkReplace(db, coll, docs) {
      if (docs.length === 0) return [];
      try {
        await c(db, coll).bulkWrite(docs.map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } })), { ordered: false });
        return [];
      } catch (e) {
        const we = (e as { writeErrors?: unknown }).writeErrors;
        if (!we) throw e;
        const list = Array.isArray(we) ? we : Object.values(we as object);
        return list.map((w: any) => ({ index: w.index, code: w.code, message: w.errmsg ?? w.message ?? String(w) }));
      }
    },
    async *scan(db, coll) {
      yield* c(db, coll).find({}).batchSize(1000);
    },
    async deleteOne(db, coll, id) {
      await c(db, coll).deleteOne({ _id: id });
    },
    findById: (db, coll, id) => c(db, coll).findOne({ _id: id }),
    count: (db, coll) => c(db, coll).countDocuments({}),
    async putFile(db, bucket, filename, data, metadata) {
      const b = new m.GridFSBucket(client.db(db), { bucketName: bucket });
      for (const f of await b.find({ filename }).toArray()) await b.delete(f._id); // idempotent re-run
      await new Promise<void>((resolve, reject) => {
        const up = b.openUploadStream(filename, { metadata });
        up.once('finish', () => resolve());
        up.once('error', reject);
        up.end(data);
      });
    },
    async *files(db, bucket) {
      const b = new m.GridFSBucket(client.db(db), { bucketName: bucket });
      for (const f of await b.find({}).toArray()) {
        const parts: Buffer[] = [];
        for await (const chunk of b.openDownloadStream(f._id)) parts.push(chunk as Buffer);
        yield { filename: f.filename, metadata: f.metadata ?? {}, data: Buffer.concat(parts) };
      }
    },
    async dropDatabase(db) {
      await client.db(db).dropDatabase();
    },
    close: () => client.close(),
  };
}
