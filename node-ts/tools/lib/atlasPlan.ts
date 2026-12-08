import { COLLECTIONS } from '../../src/adapters/mongodb/mongoStore.ts';

export type AtlasOp =
  | { kind: 'collection'; db: string; collection: string; validator?: unknown }
  | { kind: 'index'; db: string; collection: string; key: Record<string, 1 | -1>; options: Record<string, unknown> & { name: string } }
  | { kind: 'search'; db: string; collection: string; name: string; definition: unknown };

const VALIDATED = ['payments', 'ledger_entries', 'invoices'];
const INDEX_OPTIONS = ['name', 'unique', 'sparse', 'partialFilterExpression', 'expireAfterSeconds'];

/** Pure: everything setup-atlas.ts will do, in order. `read` loads a repo-relative JSON file. */
export function atlasPlan(read: (rel: string) => any, prefix: string, markets = ['sg', 'id']): AtlasOp[] {
  const indexes = read('atlas-assets/indexes/indexes.json').collections as Record<string, Array<Record<string, any>>>;
  const ops: AtlasOp[] = [];
  const all = [...new Set([...Object.values(COLLECTIONS), 'counters'])];
  for (const m of markets) {
    const db = `${prefix}${m}`;
    for (const c of all) ops.push({ kind: 'collection', db, collection: c, ...(VALIDATED.includes(c) ? { validator: read(`atlas-assets/validators/${c}.json`) } : {}) });
    for (const [c, list] of Object.entries(indexes)) {
      for (const ix of list) {
        const options = Object.fromEntries(Object.entries(ix).filter(([k]) => INDEX_OPTIONS.includes(k))) as AtlasOp & { name: string };
        ops.push({ kind: 'index', db, collection: c, key: ix.key, options: options as never });
      }
    }
    for (const f of ['pp_customers', 'pp_claims']) {
      const s = read(`atlas-assets/search/${f}.json`);
      ops.push({ kind: 'search', db, collection: s.collection, name: s.name, definition: s.definition });
    }
  }
  return ops;
}
