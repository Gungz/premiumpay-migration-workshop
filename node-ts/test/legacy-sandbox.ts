import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ASSETS = new URL('../../couchbase-assets/', import.meta.url);

/** Loads a legacy Couchbase JS file (UDF library or Eventing handler) into an isolated context. */
export function loadLegacy(rel: string, globals: Record<string, unknown> = {}): vm.Context {
  const ctx = vm.createContext({ ...globals, Math, Date, JSON, Number, String, Error, Array, Object });
  vm.runInContext(readFileSync(new URL(rel, ASSETS), 'utf8'), ctx, { filename: rel });
  return ctx;
}

export type KvResult = { success: boolean; doc?: any; meta?: { id: string; cas: string }; error?: Record<string, unknown> };

/** Minimal emulation of Eventing advanced keyspace accessors + timers + cURL. */
export class EventingHarness {
  stores = new Map<string, Map<string, { doc: any; cas: number }>>();
  timers = new Map<string, { cb: string; at: Date; ctx: any }>();
  curls: Array<{ method: string; binding: string; req: any }> = [];
  logs: unknown[][] = [];
  casBumpOnNextGet: string | null = null;
  private casSeq = 1;

  binding(name: string) {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    return { __binding: name };
  }
  private store(b: { __binding: string }) {
    return this.stores.get(b.__binding)!;
  }
  put(bindingName: string, id: string, doc: any) {
    this.binding(bindingName);
    this.stores.get(bindingName)!.set(id, { doc: structuredClone(doc), cas: this.casSeq++ });
  }
  get(bindingName: string, id: string) {
    return this.stores.get(bindingName)?.get(id)?.doc;
  }

  globals(bindings: Record<string, string>) {
    const g: Record<string, unknown> = {};
    for (const [alias, name] of Object.entries(bindings)) g[alias] = this.binding(name);
    const self = this;
    g.couchbase = {
      get(b: any, m: { id: string }): KvResult {
        const s = self.store(b);
        const r = s.get(m.id);
        if (!r) return { success: false, error: { key_not_found: true } };
        const out = { success: true, doc: structuredClone(r.doc), meta: { id: m.id, cas: String(r.cas) } };
        if (self.casBumpOnNextGet === m.id) { self.casBumpOnNextGet = null; r.cas = self.casSeq++; } // simulate a concurrent writer
        return out;
      },
      insert(b: any, m: { id: string }, doc: any): KvResult {
        const s = self.store(b);
        if (s.has(m.id)) return { success: false, error: { key_already_exists: true } };
        s.set(m.id, { doc: structuredClone(doc), cas: self.casSeq++ });
        return { success: true, meta: { id: m.id, cas: String(self.casSeq) } };
      },
      replace(b: any, m: { id: string; cas?: string }, doc: any): KvResult {
        const s = self.store(b);
        const r = s.get(m.id);
        if (!r) return { success: false, error: { key_not_found: true } };
        if (m.cas !== undefined && String(r.cas) !== m.cas) return { success: false, error: { cas_mismatch: true } };
        s.set(m.id, { doc: structuredClone(doc), cas: self.casSeq++ });
        return { success: true, meta: { id: m.id, cas: String(self.casSeq) } };
      },
    };
    g.createTimer = (cb: { name: string }, at: Date, ref: string, ctx: any) => {
      if (JSON.stringify(ctx).length > 1024) throw new Error('timer context exceeds 1 KB');
      self.timers.set(`${cb.name}|${ref}`, { cb: cb.name, at, ctx: structuredClone(ctx) });
      return ref;
    };
    g.cancelTimer = (cb: { name: string }, ref: string) => self.timers.delete(`${cb.name}|${ref}`);
    g.curl = (method: string, binding: any, req: any) => {
      self.curls.push({ method, binding: binding.__binding ?? binding, req: structuredClone(req) });
      return { status: 200, body: {} };
    };
    g.log = (...a: unknown[]) => void self.logs.push(a);
    return g;
  }

  /** Fires every timer due at or before `now` (order not guaranteed in Couchbase; we sort for determinism). */
  fireDue(ctx: vm.Context, now: Date): number {
    const due = [...this.timers.entries()].filter(([, t]) => t.at.getTime() <= now.getTime()).sort((a, b) => a[1].at.getTime() - b[1].at.getTime());
    for (const [k, t] of due) {
      this.timers.delete(k);
      (ctx[t.cb] as (c: unknown) => void)(t.ctx);
    }
    return due.length;
  }
}
