import { currencyOf, type Market } from './markets.ts';
import { formatMinor, toMinor } from './money.ts';
import type { Claim, Customer, Invoice, LedgerEntry, Payment, Policy } from './types.ts';

/*
 * Financial control totals (plan section 5.1, step 4): the numbers finance signs off on.
 * Computed from canonical entities, so the same code produces
 *   - the "finance report" the data generator writes (ground truth, control-totals.json)
 *   - the totals migration-toolkit validate reads back from Atlas (via fromMongo)
 * Money is summed in minor units (bigint) and written as decimal strings.
 *
 *   counts   entity|market                       document counts
 *   sums     payment.amount|SGD|SETTLED, invoice.outstanding|IDR|OPEN, ledger|SGD|DR, ...
 *   daily    payment.settled|SGD|2026-11-14       settled amount per settlement day
 *   flags    customer.email.missing|SG            missing vs explicit null must survive
 *   volatile idempotency / session counts (TTL documents expire, so never compared)
 */
export interface ControlTotals {
  version: 1;
  counts: Record<string, number>;
  sums: Record<string, string>;
  daily: Record<string, string>;
  flags: Record<string, number>;
  volatile: Record<string, number>;
}

export interface TotalsDiff {
  section: 'counts' | 'sums' | 'daily' | 'flags';
  key: string;
  expected: string | number | null;
  actual: string | number | null;
}

type Any = Record<string, unknown>;

export class TotalsAccumulator {
  private counts = new Map<string, number>();
  private sums = new Map<string, { minor: bigint; cur: string }>();
  private daily = new Map<string, { minor: bigint; cur: string }>();
  private flags = new Map<string, number>();
  private volatile = new Map<string, number>();
  /** Values that could not be read as money (e.g. a payment without `amount`). */
  readonly unreadable: Array<{ entity: string; id: string; field: string }> = [];

  private inc(m: Map<string, number>, k: string, n = 1) {
    m.set(k, (m.get(k) ?? 0) + n);
  }

  /** Adds v to `${metric}|${cur}` or `${metric}|${cur}|${qualifier}`; unreadable values are recorded, not guessed. */
  private money(target: Map<string, { minor: bigint; cur: string }>, metric: string, qualifier: string | null, cur: string, v: unknown, entity: string, id: string, field: string) {
    if (v === undefined || v === null) {
      this.unreadable.push({ entity, id, field });
      return;
    }
    let minor: bigint;
    try {
      minor = toMinor(v, cur);
    } catch {
      this.unreadable.push({ entity, id, field });
      return;
    }
    const k = qualifier === null ? `${metric}|${cur}` : `${metric}|${cur}|${qualifier}`;
    const cell = target.get(k) ?? { minor: 0n, cur };
    cell.minor += minor;
    target.set(k, cell);
  }

  private sum(metric: string, qualifier: string | null, cur: string, v: unknown, entity: string, id: string, field: string) {
    this.money(this.sums, metric, qualifier, cur, v, entity, id, field);
  }

  add(entity: string, raw: Any): void {
    const market = String(raw.market ?? '').toUpperCase() as Market;
    const cur = typeof raw.currency === 'string' ? raw.currency : market === 'SG' || market === 'ID' ? currencyOf(market) : 'SGD';
    if (entity === 'idempotency' || entity === 'session') {
      this.inc(this.volatile, `${entity}|${market}`);
      return;
    }
    this.inc(this.counts, `${entity}|${market}`);
    switch (entity) {
      case 'payment': {
        const p = raw as unknown as Payment;
        this.sum('payment.amount', p.status, cur, p.amount, entity, p.paymentId, 'amount');
        if (p.status === 'SETTLED') {
          this.sum('payment.credit', null, cur, p.credit, entity, p.paymentId, 'credit');
          const day = typeof p.settledAt === 'string' ? p.settledAt.slice(0, 10) : 'unknown';
          this.money(this.daily, 'payment.settled', day, cur, p.amount, entity, p.paymentId, 'amount');
        }
        break;
      }
      case 'invoice': {
        const i = raw as unknown as Invoice;
        for (const f of ['amount', 'paid', 'outstanding'] as const) this.sum(`invoice.${f}`, i.status, cur, i[f], entity, i.invoiceId, f);
        break;
      }
      case 'policy': {
        const p = raw as unknown as Policy;
        this.sum('policy.outstanding', p.status, cur, p.outstanding, entity, p.policyNo, 'outstanding');
        this.sum('policy.credit', null, cur, p.credit, entity, p.policyNo, 'credit');
        this.sum('policy.annualPremium', null, cur, p.annualPremium, entity, p.policyNo, 'annualPremium');
        this.inc(this.flags, `policy.status.${p.status}|${market}`);
        break;
      }
      case 'ledger': {
        const e = raw as unknown as LedgerEntry;
        this.sum('ledger', e.side, cur, e.amount, entity, e.entryId, 'amount');
        this.sum(`ledger.${e.account}`, e.side, cur, e.amount, entity, e.entryId, 'amount');
        break;
      }
      case 'claim': {
        const c = raw as unknown as Claim;
        this.sum('claim.claimed', c.status, cur, c.claimedAmount, entity, c.claimId, 'claimedAmount');
        if (c.approvedAmount !== null && c.approvedAmount !== undefined) this.sum('claim.approved', c.status, cur, c.approvedAmount, entity, c.claimId, 'approvedAmount');
        for (const po of c.payouts ?? []) this.sum('payout', po.status, cur, po.amount, entity, po.payoutId, 'payouts.amount');
        break;
      }
      case 'customer': {
        const c = raw as unknown as Customer;
        if (!('email' in c) || c.email === undefined) this.inc(this.flags, `customer.email.missing|${market}`);
        else if (c.email === null) this.inc(this.flags, `customer.email.null|${market}`);
        break;
      }
      default:
        break;
    }
  }

  result(): ControlTotals {
    const sorted = <V>(m: Map<string, V>, f: (v: V) => string | number) => Object.fromEntries([...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, f(v)]));
    return {
      version: 1,
      counts: sorted(this.counts, (v) => v) as Record<string, number>,
      sums: sorted(this.sums, (v) => formatMinor(v.minor, v.cur)) as Record<string, string>,
      daily: sorted(this.daily, (v) => formatMinor(v.minor, v.cur)) as Record<string, string>,
      flags: sorted(this.flags, (v) => v) as Record<string, number>,
      volatile: sorted(this.volatile, (v) => v) as Record<string, number>,
    };
  }
}

/** Every key whose value differs (missing on one side counts as a difference). `volatile` is never compared. */
export function compareTotals(expected: ControlTotals, actual: ControlTotals, sections: TotalsDiff['section'][] = ['counts', 'sums', 'daily', 'flags']): TotalsDiff[] {
  const out: TotalsDiff[] = [];
  for (const s of sections) {
    const e = expected[s] as Record<string, string | number>;
    const a = actual[s] as Record<string, string | number>;
    for (const k of [...new Set([...Object.keys(e), ...Object.keys(a)])].sort()) {
      const ev = e[k] ?? null;
      const av = a[k] ?? null;
      if (String(ev) !== String(av)) out.push({ section: s, key: k, expected: ev, actual: av });
    }
  }
  return out;
}
