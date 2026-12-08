import { MemoryStore } from '../../node-ts/src/adapters/inmemory/memoryStore.ts';
import type { EntityName } from '../../node-ts/src/adapters/entitySpecs.ts';
import { addDaysIso, addMonthsIso, daysBetween } from '../../node-ts/src/domain/dates.ts';
import { setUuidSource } from '../../node-ts/src/domain/ids.ts';
import { currencyOf, type Market } from '../../node-ts/src/domain/markets.ts';
import { formatMinor, toMinor } from '../../node-ts/src/domain/money.ts';
import type { Billing, Claim, Customer, Frequency, Invoice, MatchResult, Payment, PaymentMethod, Policy, ReconRun, StatementLine } from '../../node-ts/src/domain/types.ts';
import { AppError } from '../../node-ts/src/errors.ts';
import { generateInvoices } from '../../node-ts/src/services/billing.ts';
import { approveClaim, initiatePayout } from '../../node-ts/src/services/claims.ts';
import { type Ctx, DEFAULT_CONFIG } from '../../node-ts/src/services/context.ts';
import { createPayment, handleGatewayEvent } from '../../node-ts/src/services/payments.ts';
import { cancelPolicy, runLapseSweep } from '../../node-ts/src/services/policies.ts';
import { runReconciliation } from '../../node-ts/src/services/recon.ts';
import {
  CITIES, CLAIM_TYPES, DIAGNOSES, EMAIL_DOMAIN, FAILURE_REASONS, FAMILY, FREQUENCIES, GIVEN, HOSPITALS, METHODS, MOTOR_EVENTS, PRODUCTS,
} from './catalog.ts';
import type { Profile } from './profiles.ts';
import { hash32, Rng } from './rng.ts';

/*
 * The simulation. Instead of writing documents directly, it replays ~3-4 years of business
 * through the app's own services (billing runs, checkouts, gateway webhooks, lapse sweeps,
 * cancellations, claims, payouts, reconciliation) on a simulated clock. So every invoice,
 * allocation, credit, reinstatement and ledger posting follows the same rules the contract
 * tests check, and the control totals are true by construction.
 *
 * Each customer household gets its own in-memory store (households never share documents),
 * which keeps every repository scan small. Invoice numbers come from one shared counter, and
 * events are processed in global time order, so numbering is chronological across households.
 *
 * Output is canonical entities. Legacy shapes and the planted traps are applied by legacy.ts.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
/** The 2024 CSV bulk import of policies taken over from the previous admin system. */
export const IMPORT_AT = '2024-03-16T02:00:00.000Z';

type Behavior = 'PUNCTUAL' | 'LATE' | 'ERRATIC' | 'STOPPER';

interface Household {
  market: Market;
  customerId: string;
  store: MemoryStore;
  ctx: Ctx;
  sweeps: Set<string>;
  inserted: boolean;
}

interface PolicyPlan {
  idx: number;
  market: Market;
  policyNo: string;
  hh: Household;
  rng: Rng;
  createdMs: number;
  effectiveDate: string;
  billing: Billing;
  product: string;
  annualPremiumMinor: bigint;
  behavior: Behavior;
  stopAtMs: number;
  cancelAtMs: number | null;
  importBatch: boolean;
  claims: number;
  attempts: Map<string, number>;
}

export interface Doc {
  entity: EntityName;
  doc: Record<string, unknown>;
  /** Epoch millis when the document expires (TTL collections only). */
  expiresAt: number | null;
}

export interface Receipt {
  market: Market;
  paymentId: string;
  key: string;
  bytes: Buffer;
}

export interface World {
  profile: Profile;
  docs: Doc[];
  counters: Record<string, number>;
  receipts: Receipt[];
  /** Policies whose documents (policy + invoices) were archived into _default._default. */
  archived: Set<string>;
  importBatch: Set<string>;
  stats: Record<string, number>;
  errors: Record<string, number>;
}

// ---- event queue (binary heap on time, then insertion order) ----------------

interface Ev {
  t: number;
  seq: number;
  fn: () => Promise<void>;
}

class Queue {
  private heap: Ev[] = [];
  private seq = 0;
  readonly end: number;
  constructor(end: number) {
    this.end = end;
  }
  push(t: number, fn: () => Promise<void>): void {
    if (t > this.end) return;
    const h = this.heap;
    h.push({ t, seq: this.seq++, fn });
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(h[i], h[p])) break;
      [h[i], h[p]] = [h[p], h[i]];
      i = p;
    }
  }
  pop(): Ev | undefined {
    const h = this.heap;
    if (h.length === 0) return undefined;
    const top = h[0];
    const last = h.pop()!;
    if (h.length > 0) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && this.less(h[l], h[m])) m = l;
        if (r < h.length && this.less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m], h[i]];
        i = m;
      }
    }
    return top;
  }
  get size(): number {
    return this.heap.length;
  }
  private less(a: Ev, b: Ev): boolean {
    return a.t < b.t || (a.t === b.t && a.seq < b.seq);
  }
}

// ---- helpers -------------------------------------------------------------------

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);
const at = (date: string, minutes = 0) => Date.parse(`${date}T00:00:00.000Z`) + minutes * MIN;
const pad = (n: number, w = 6) => String(n).padStart(w, '0');
/** Business hours in the market (SG UTC+8, ID UTC+7), expressed as UTC minutes of day. */
const businessMinute = (r: Rng) => r.int(0, 14 * 60);

const PREMIUM_RANGE: Record<string, Record<Market, [number, number]>> = {
  TERM_LIFE_20: { SG: [600, 3_000], ID: [1_200_000, 12_000_000] },
  HEALTH_SHIELD: { SG: [300, 1_500], ID: [1_800_000, 9_000_000] },
  WHOLE_LIFE: { SG: [2_400, 9_000], ID: [6_000_000, 30_000_000] },
  CI_PLUS: { SG: [900, 4_000], ID: [2_000_000, 10_000_000] },
  ENDOWMENT_10: { SG: [3_000, 12_000], ID: [10_000_000, 40_000_000] },
  MOTOR_COMPREHENSIVE: { SG: [1_200, 3_500], ID: [3_000_000, 15_000_000] },
  PERSONAL_ACCIDENT: { SG: [150, 600], ID: [300_000, 1_500_000] },
};

const BEHAVIORS: Array<readonly [Behavior, number]> = [['PUNCTUAL', 0.62], ['LATE', 0.25], ['ERRATIC', 0.09], ['STOPPER', 0.04]];
const RECOVERY: Record<Behavior, number> = { PUNCTUAL: 0.8, LATE: 0.7, ERRATIC: 0.5, STOPPER: 0 };
const FAIL_RATE: Record<PaymentMethod, number> = { CARD: 0.07, QR: 0.04, BANK_TRANSFER: 0.02, VIRTUAL_ACCOUNT: 0.03 };
const CANCEL_REASONS = ['CUSTOMER_REQUEST', 'FINANCIAL_HARDSHIP', 'REPLACED_BY_NEW_POLICY', 'MOVED_OVERSEAS'];

function gatewayRef(r: Rng, m: Market, method: PaymentMethod): string {
  switch (method) {
    case 'CARD': return `ch_${r.hex(24)}`;
    case 'QR': return m === 'SG' ? `PAYNOW${r.hex(12).toUpperCase()}` : `QRIS${r.hex(14).toUpperCase()}`;
    case 'BANK_TRANSFER': return m === 'SG' ? `FAST${pad(r.int(0, 99_999_999), 10)}` : `BIFAST${pad(r.int(0, 99_999_999), 12)}`;
    case 'VIRTUAL_ACCOUNT': return `VA${pad(r.int(0, 999_999_999), 13)}`;
  }
}

function gatewayDelay(r: Rng, method: PaymentMethod): number {
  switch (method) {
    case 'CARD':
    case 'QR': return r.int(4, 90) * 1000;
    case 'VIRTUAL_ACCOUNT': return r.int(10, 360) * MIN;
    case 'BANK_TRANSFER': return r.int(4, 30) * HOUR;
  }
}

function roundPremium(m: Market, v: number): bigint {
  return m === 'SG' ? BigInt(Math.round(v * 100)) : BigInt(Math.round(v / 1000) * 1000);
}

// ---- simulation --------------------------------------------------------------------

export async function simulate(profile: Profile, log: (s: string) => void = () => undefined): Promise<World> {
  const endMs = at(profile.asOf, 12 * 60);
  const startDate = addMonthsIso(profile.asOf, -profile.historyMonths);
  const startMs = at(startDate);
  const importMs = Date.parse(IMPORT_AT);
  let now = startMs;
  const clock = () => new Date(now);
  const q = new Queue(endMs);
  const stats: Record<string, number> = {};
  const errors: Record<string, number> = {};
  const bump = (k: string, n = 1) => (stats[k] = (stats[k] ?? 0) + n);
  const counters = new Map<string, number>();
  const sharedCounters = {
    async next(name: string, n = 1) {
      const v = (counters.get(name) ?? 0) + n;
      counters.set(name, v);
      return v;
    },
  };
  const claimSeq: Record<Market, number> = { SG: 0, ID: 0 };
  const uuidRng = Rng.of(profile.seed, 'uuid');
  setUuidSource(() => uuidRng.uuid());

  /** Runs a service call; business rejections (AppError) are counted, anything else is a bug. */
  async function attempt<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof AppError) {
        const k = `${label}:${e.code}`;
        errors[k] = (errors[k] ?? 0) + 1;
        return null;
      }
      throw e;
    }
  }

  const households: Household[] = [];
  const newHousehold = (market: Market, customerId: string): Household => {
    const store = new MemoryStore({ now: () => now });
    (store.repos as { counters: unknown }).counters = sharedCounters;
    const ctx: Ctx = { store, clock, notifier: { async notify() {} }, config: { ...DEFAULT_CONFIG } };
    const hh = { market, customerId, store, ctx, sweeps: new Set<string>(), inserted: false };
    households.push(hh);
    return hh;
  };

  // 1. Plan the book: who buys which policy when, and how they behave. ---------------
  const plans: PolicyPlan[] = [];
  const importBatch = new Set<string>();
  for (const market of ['SG', 'ID'] as Market[]) {
    const raw: Array<Omit<PolicyPlan, 'policyNo' | 'hh'>> = [];
    const lastMs = endMs - 20 * DAY;
    for (let i = 0; i < profile.policies[market]; i++) {
      const r = Rng.of(profile.seed, market, 'policy', i);
      const imported = startMs < importMs - 60 * DAY && r.chance(profile.importBatchRate);
      let createdMs: number;
      let effectiveDate: string;
      if (imported) {
        createdMs = importMs;
        effectiveDate = day(startMs + r.next() * (importMs - 30 * DAY - startMs));
      } else {
        createdMs = startMs + Math.floor(r.next() ** 0.8 * (lastMs - startMs));
        createdMs = at(day(createdMs), businessMinute(r));
        effectiveDate = addDaysIso(day(createdMs), r.int(0, 14));
      }
      const product = r.weighted(PRODUCTS[market]);
      const [lo, hi] = PREMIUM_RANGE[product][market];
      const frequency: Frequency = r.weighted(FREQUENCIES);
      const method: PaymentMethod = r.weighted(METHODS[market]);
      const behavior = r.weighted(BEHAVIORS);
      const effMs = at(effectiveDate);
      const span = endMs - effMs;
      const stopAtMs = behavior === 'STOPPER' ? effMs + Math.floor(span * (0.2 + 0.7 * r.next())) : Infinity;
      const cancelAtMs = behavior !== 'STOPPER' && span > 90 * DAY && r.chance(profile.cancelRate) ? effMs + 60 * DAY + Math.floor(r.next() * (span - 61 * DAY)) : null;
      const claims = span > 45 * DAY && r.chance(profile.claimRate) ? (r.chance(0.25) ? 2 : 1) : 0;
      raw.push({
        idx: i, market, rng: r, createdMs, effectiveDate, product, behavior, stopAtMs, cancelAtMs, importBatch: imported, claims,
        annualPremiumMinor: roundPremium(market, lo + (hi - lo) * r.next()),
        billing: { frequency, method, dueDay: Math.min(28, Number(effectiveDate.slice(8, 10))), graceDays: market === 'SG' ? 31 : 30 },
        attempts: new Map(),
      });
    }
    raw.sort((a, b) => a.createdMs - b.createdMs || a.idx - b.idx);
    const hhs: Household[] = [];
    raw.forEach((p, n) => {
      const policyNo = `${market}-POL-${pad(n + 1)}`;
      let hh: Household;
      if (!p.importBatch && hhs.length > 0 && p.rng.chance(0.12)) hh = hhs[p.rng.int(0, hhs.length - 1)];
      else {
        hh = newHousehold(market, `${market}-${pad(hhs.length + 1)}`);
        hhs.push(hh);
      }
      if (p.importBatch) importBatch.add(policyNo);
      plans.push({ ...p, policyNo, hh });
    });
  }
  log(`planned ${plans.length} policies in ${households.length} households`);

  // 2. Event handlers. ------------------------------------------------------------------

  function customerOf(hh: Household, r: Rng, createdMs: number): Customer {
    const m = hh.market;
    const given = r.pick(GIVEN[m]);
    const family = r.pick(FAMILY[m]);
    const n = Number(hh.customerId.slice(3));
    const c: Customer = {
      customerId: hh.customerId, market: m, fullName: `${given} ${family}`,
      phone: r.chance(0.03) ? null : m === 'SG' ? `+65 ${r.pick(['8', '9'])}${pad(r.int(0, 999), 3)} ${pad(r.int(0, 9999), 4)}` : `+62 8${r.int(11, 99)}-${pad(r.int(0, 9999), 4)}-${pad(r.int(0, 9999), 4)}`,
      dob: `${r.int(1955, 2003)}-${pad(r.int(1, 12), 2)}-${pad(r.int(1, 28), 2)}`,
      nationalIdMasked: m === 'SG' ? `${r.pick(['S', 'T'])}****${pad(r.int(0, 999), 3)}${String.fromCharCode(65 + r.int(0, 25))}` : `${r.pick(['3174', '3578', '3273', '1271'])}********${pad(r.int(1, 9999), 4)}`,
      city: r.pick(CITIES[m]), createdAt: iso(createdMs), lastPaymentAt: null,
    };
    // Missing (never captured, pre-2023 onboarding form) vs explicit null (customer asked us to remove it).
    const e = r.next();
    if (e < 0.85) c.email = `${given.toLowerCase().replace(/[^a-z]+/g, '.')}.${family.toLowerCase().replace(/[^a-z]+/g, '')}${n % 97}@${EMAIL_DOMAIN[m]}`;
    else if (e >= 0.91) c.email = null;
    return c;
  }

  async function onCreate(p: PolicyPlan) {
    const { hh, rng: r } = p;
    const { repos } = hh.store;
    if (!hh.inserted) {
      await repos.customers.insert(customerOf(hh, Rng.of(profile.seed, hh.customerId), p.createdMs));
      hh.inserted = true;
      bump('customers');
    }
    const cur = currencyOf(p.market);
    const zero = formatMinor(0n, cur);
    const pol: Policy = {
      policyNo: p.policyNo, market: p.market, customerId: hh.customerId, product: p.product, status: 'IN_FORCE', currency: cur,
      annualPremium: formatMinor(p.annualPremiumMinor, cur), billing: p.billing, effectiveDate: p.effectiveDate, paidToDate: null,
      outstanding: zero, credit: zero, recentPayments: [], paymentCount: 0,
      collections: { failedAttempts: 0, lastFailureAt: null, lastFailureReason: null },
      createdAt: iso(now), lapsedAt: null, reinstatedAt: null, cancelledAt: null, cancellation: null,
    };
    await repos.policies.insert(pol);
    bump('policies');
    const res = await attempt('generate', () => generateInvoices(hh.ctx, p.policyNo, { throughPeriod: day(Math.max(now, at(p.effectiveDate))).slice(0, 7) }));
    const created = res?.created ?? [];
    if (p.importBatch) {
      // Opening balance: arrears paid in the previous system arrive as one bank transfer.
      const backlog = created.filter((i) => at(i.dueDate) < now);
      const total = backlog.reduce((a, i) => a + toMinor(i.outstanding, cur), 0n);
      if (total > 0n) await pay(p, 'OPENING', 1, total, 'BANK_TRANSFER', { forceSettle: true });
      for (const inv of created) {
        if (at(inv.dueDate) >= now) onInvoice(p, inv);
        else scheduleSweep(p, inv);
      }
    } else for (const inv of created) onInvoice(p, inv);
    if (p.cancelAtMs !== null) q.push(at(day(p.cancelAtMs), businessMinute(r)), () => onCancel(p, r.pick(CANCEL_REASONS)));
    for (let k = 0; k < p.claims; k++) {
      const effMs = at(p.effectiveDate);
      const incidentMs = effMs + 30 * DAY + Math.floor(r.next() * (endMs - effMs - 33 * DAY));
      const submitMs = Math.min(endMs - HOUR, at(addDaysIso(day(incidentMs), r.int(1, 20)), businessMinute(r)));
      q.push(submitMs, () => onClaim(p, day(incidentMs)));
    }
  }

  function scheduleSweep(p: PolicyPlan, inv: Invoice) {
    const d = addDaysIso(inv.graceEndsAt, 1);
    if (p.hh.sweeps.has(d)) return;
    p.hh.sweeps.add(d);
    q.push(Math.max(now + MIN, at(d, 30)), () => onSweep(p.hh, d));
  }

  function onInvoice(p: PolicyPlan, inv: Invoice) {
    scheduleSweep(p, inv);
    const r = p.rng;
    const due = at(inv.dueDate);
    const grace = p.billing.graceDays;
    let when: number | null;
    switch (p.behavior) {
      case 'PUNCTUAL':
        when = r.chance(0.03) ? due + r.int(1, 20) * DAY : due - r.int(0, 6) * DAY;
        break;
      case 'LATE':
        when = r.chance(0.015) ? due + (grace + r.int(2, 40)) * DAY : due + r.int(0, Math.max(1, grace - 3)) * DAY;
        break;
      case 'ERRATIC':
        when = r.chance(0.2) ? null : due + r.int(-3, grace + 20) * DAY;
        break;
      case 'STOPPER':
        when = due < p.stopAtMs ? due - r.int(0, 6) * DAY : null;
        break;
    }
    if (when === null) return;
    when = Math.max(when, now + r.int(1, 48) * HOUR);
    q.push(at(day(when), businessMinute(r)), () => onPayIntent(p, inv.dueDate, inv.period, 1));
  }

  /** Customer opens checkout: pays everything due up to `dueBy` (usually one installment). */
  async function onPayIntent(p: PolicyPlan, dueBy: string, label: string, n: number) {
    const { repos } = p.hh.store;
    const pol = await repos.policies.get(p.policyNo);
    if (!pol || pol.status === 'CANCELLED') return;
    if (pol.status === 'LAPSED' && pol.lapsedAt && daysBetween(pol.lapsedAt.slice(0, 10), day(now)) > DEFAULT_CONFIG.reinstatementWindowDays) return;
    const cur = pol.currency;
    const due = (await repos.invoices.listByPolicy(p.policyNo)).filter((i) => (i.status === 'OPEN' || i.status === 'PARTIAL') && i.dueDate <= dueBy);
    let amount = due.reduce((a, i) => a + toMinor(i.outstanding, cur), 0n);
    if (amount <= 0n) return;
    const r = p.rng;
    const v = r.next();
    const unit = cur === 'SGD' ? 1000n : 50_000n; // S$10 / Rp50.000
    if (v < 0.03) amount = amount / 2n > 0n ? amount / 2n : amount; // partial payment
    else if (v < 0.05) amount = ((amount + unit) / unit) * unit; // rounds up -> policy credit
    const method = r.chance(0.9) ? p.billing.method : r.weighted(METHODS[p.market]);
    await pay(p, label, n, amount, method, { dueBy });
  }

  async function pay(p: PolicyPlan, label: string, n: number, amountMinor: bigint, method: PaymentMethod, o: { dueBy?: string; forceSettle?: boolean; pendingOnly?: boolean }) {
    const r = p.rng;
    const cur = currencyOf(p.market);
    const key = `${p.policyNo}:${label}:${n}`;
    const body = { policyNo: p.policyNo, amount: formatMinor(amountMinor, cur), method };
    const res = await attempt('createPayment', () => createPayment(p.hh.ctx, body, key));
    if (!res) return;
    bump('payments.created');
    if (r.chance(0.02)) {
      await attempt('createPayment', () => createPayment(p.hh.ctx, body, key)); // double-click: replayed by idempotency
      bump('payments.replayed');
    }
    if (o.pendingOnly) return;
    const id = res.payment.paymentId;
    const retry = (delay: number) => {
      if (n < 3 && o.dueBy) q.push(now + delay, () => onPayIntent(p, o.dueBy!, label, n + 1));
    };
    if (!o.forceSettle && (method === 'CARD' || method === 'QR') && r.chance(0.015)) {
      bump('payments.abandoned'); // checkout closed: stays PENDING, customer tries again later
      retry(r.int(1, 2) * DAY);
      return;
    }
    const t = now + (o.forceSettle ? HOUR : gatewayDelay(r, method));
    if (!o.forceSettle && r.chance(FAIL_RATE[method])) {
      const reason = r.pick(FAILURE_REASONS[method]);
      q.push(t, async () => {
        await attempt('gateway', () => handleGatewayEvent(p.hh.ctx, { type: 'PAYMENT', id, status: 'FAILED', gatewayRef: null, at: iso(now), reason }));
        bump('payments.failed');
        retry(r.int(1, 3) * DAY);
      });
      return;
    }
    const ref = gatewayRef(r, p.market, method);
    q.push(t, async () => {
      const out = await attempt('gateway', () => handleGatewayEvent(p.hh.ctx, { type: 'PAYMENT', id, status: 'SETTLED', gatewayRef: ref, at: iso(now) }));
      if (!out) return;
      bump('payments.settled');
      if (out.result === 'SETTLED_REINSTATED') bump('policies.reinstated');
    });
  }

  async function onSweep(hh: Household, asOf: string) {
    const res = await attempt('sweep', () => runLapseSweep(hh.ctx, { asOf, market: hh.market }));
    for (const policyNo of res?.lapsed ?? []) {
      bump('policies.lapsed');
      const p = planOf.get(policyNo)!;
      const r = p.rng;
      if (r.chance(RECOVERY[p.behavior])) {
        // Pays all arrears inside the 90-day reinstatement window.
        const t = now + r.int(5, 85) * DAY;
        q.push(at(day(t), businessMinute(r)), () => onPayIntent(p, day(t), `REINSTATE-${asOf}`, 1));
      } else if (r.chance(0.35)) {
        q.push(at(addDaysIso(asOf, r.int(100, 200)), businessMinute(r)), () => onCancel(p, 'LAPSE_NOT_REINSTATED'));
      }
    }
  }

  async function onCancel(p: PolicyPlan, reason: string) {
    const out = await attempt('cancel', () => cancelPolicy(p.hh.ctx, p.policyNo, { cancelDate: day(now), reason }));
    if (out) bump('policies.cancelled');
  }

  async function onBillingRun(period: string) {
    for (const p of plans) {
      if (p.createdMs >= now) continue;
      const pol = await p.hh.store.repos.policies.get(p.policyNo);
      if (!pol || pol.status === 'CANCELLED') continue;
      // Billing stops once a lapse is past the reinstatement window.
      if (pol.status === 'LAPSED' && pol.lapsedAt && daysBetween(pol.lapsedAt.slice(0, 10), day(now)) > DEFAULT_CONFIG.reinstatementWindowDays) continue;
      const res = await attempt('generate', () => generateInvoices(p.hh.ctx, p.policyNo, { throughPeriod: period }));
      for (const inv of res?.created ?? []) onInvoice(p, inv);
    }
  }

  async function onClaim(p: PolicyPlan, incidentDate: string) {
    const r = p.rng;
    const m = p.market;
    const cur = currencyOf(m);
    const claimId = `${m}-CLM-${pad(++claimSeq[m])}`;
    const type = r.weighted(CLAIM_TYPES[p.product] ?? CLAIM_TYPES.DEFAULT);
    const motor = type.startsWith('MOTOR');
    const factor = type === 'DEATH' ? 40 + 60 * r.next() : type === 'CRITICAL_ILLNESS' ? 10 + 20 * r.next() : type === 'OUTPATIENT' ? 0.05 + 0.3 * r.next() : 0.2 + 3 * r.next();
    const claimedMinor = roundPremium(m, Number(formatMinor(p.annualPremiumMinor, cur)) * factor);
    const notes = motor
      ? `Vehicle ${r.pick(MOTOR_EVENTS)}. Workshop estimate attached.`
      : type === 'OUTPATIENT'
        ? `Outpatient visit at ${r.pick(HOSPITALS[m])} for ${r.pick(DIAGNOSES)}.`
        : `Admitted to ${r.pick(HOSPITALS[m])} with ${r.pick(DIAGNOSES)}; ${r.int(1, 9)} days inpatient.`;
    const pol = await p.hh.store.repos.policies.get(p.policyNo);
    const claim: Claim = {
      claimId, market: m, policyNo: p.policyNo, customerId: p.hh.customerId, type, status: 'SUBMITTED',
      claimedAmount: formatMinor(claimedMinor, cur), approvedAmount: null, currency: cur, notes, incidentDate,
      submittedAt: iso(now), approvedAt: null, payouts: [],
    };
    await p.hh.store.repos.claims.insert(claim);
    bump('claims');
    const v = r.next();
    const reviewAt = at(addDaysIso(day(now), r.int(2, 14)), businessMinute(r));
    if (v < 0.12 || pol?.status === 'LAPSED') q.push(reviewAt, () => onReject(p, claimId, pol?.status === 'LAPSED' ? 'Policy lapsed at the incident date.' : 'Not covered under the policy wording.'));
    else if (v < 0.94) {
      const approvedMinor = r.chance(0.5) ? claimedMinor : roundPremium(m, Number(formatMinor(claimedMinor, cur)) * (0.7 + 0.3 * r.next()));
      q.push(reviewAt, () => onApprove(p, claimId, approvedMinor));
    } // else: still SUBMITTED, waiting for documents
  }

  async function onReject(p: PolicyPlan, claimId: string, why: string) {
    const { repos } = p.hh.store;
    const c = await repos.claims.get(claimId);
    if (!c || c.status !== 'SUBMITTED') return;
    c.status = 'REJECTED';
    c.notes = `${c.notes ?? ''}\nRejected: ${why}`.trim();
    await repos.claims.update(c);
    bump('claims.rejected');
  }

  async function onApprove(p: PolicyPlan, claimId: string, approvedMinor: bigint) {
    const cur = currencyOf(p.market);
    const ok = await attempt('approve', () => approveClaim(p.hh.ctx, claimId, { approvedAmount: formatMinor(approvedMinor, cur), notes: 'Approved by claims assessor.' }));
    if (!ok) return onReject(p, claimId, 'Incident outside the period of cover.');
    bump('claims.approved');
    const r = p.rng;
    const split = r.chance(0.15);
    q.push(now + r.int(1, 4) * DAY, () => onPayout(p, claimId, split ? approvedMinor / 2n : undefined, split));
  }

  async function onPayout(p: PolicyPlan, claimId: string, amountMinor: bigint | undefined, more: boolean) {
    const r = p.rng;
    const cur = currencyOf(p.market);
    const out = await attempt('payout', () => initiatePayout(p.hh.ctx, claimId, amountMinor === undefined ? {} : { amount: formatMinor(amountMinor, cur) }));
    if (!out) return;
    const id = out.payout.payoutId;
    const failed = r.chance(0.06);
    q.push(now + r.int(20, 48) * HOUR, async () => {
      const ref = failed ? null : `${p.market}PO${r.hex(10).toUpperCase()}`;
      await attempt('gateway', () => handleGatewayEvent(p.hh.ctx, { type: 'PAYOUT', id, status: failed ? 'FAILED' : 'SETTLED', gatewayRef: ref, at: iso(now), reason: failed ? 'BENEFICIARY_ACCOUNT_INVALID' : null }));
      bump(failed ? 'payouts.failed' : 'payouts.settled');
      if (failed) q.push(now + 3 * DAY, () => onPayout(p, claimId, amountMinor, more));
      else if (more) q.push(now + r.int(10, 30) * DAY, () => onPayout(p, claimId, undefined, false));
    });
  }

  const planOf = new Map(plans.map((p) => [p.policyNo, p]));
  for (const p of plans) q.push(p.createdMs, () => onCreate(p));
  for (let m = addMonthsIso(startDate.slice(0, 8) + '01', 1); at(m) <= endMs; m = addMonthsIso(m, 1)) {
    const period = m.slice(0, 7);
    q.push(at(m, 60), () => onBillingRun(period));
  }
  // Live traffic in the last 15 minutes: checkouts still open when the export runs
  // (PENDING payments, unexpired payment sessions and idempotency keys).
  const live = Rng.of(profile.seed, 'live');
  const liveCount = Math.max(4, Math.round(plans.length * 0.002));
  for (let k = 0; k < liveCount; k++) {
    const p = plans[live.int(0, plans.length - 1)];
    q.push(endMs - live.int(1, 14) * MIN, async () => {
      const pol = await p.hh.store.repos.policies.get(p.policyNo);
      if (!pol || pol.status !== 'IN_FORCE') return;
      const open = (await p.hh.store.repos.invoices.listByPolicy(p.policyNo)).find((i) => i.status === 'OPEN' || i.status === 'PARTIAL');
      if (!open) return;
      await pay(p, `LIVE-${open.period}`, 1, toMinor(open.outstanding, pol.currency), 'QR', { pendingOnly: true });
      bump('payments.live');
    });
  }

  // 3. Run. -------------------------------------------------------------------------------
  let processed = 0;
  let lastLog = 0;
  try {
    for (let ev = q.pop(); ev; ev = q.pop()) {
      now = ev.t;
      await ev.fn();
      processed++;
      if (ev.t - lastLog > 120 * DAY) {
        lastLog = ev.t;
        log(`  ${day(now)}  events ${processed}  queued ${q.size}`);
      }
    }
    now = endMs;
    stats.events = processed;

    // 4. Collect canonical documents. -------------------------------------------------------
    const docs: Doc[] = [];
    const COLL: Array<[Parameters<MemoryStore['entries']>[0], EntityName]> = [
      ['customers', 'customer'], ['policies', 'policy'], ['invoices', 'invoice'], ['payments', 'payment'], ['claims', 'claim'],
      ['ledger', 'ledger'], ['outbox', 'outbox'], ['idempotency', 'idempotency'], ['sessions', 'session'],
    ];
    for (const hh of households) {
      for (const [coll, entity] of COLL) {
        for (const [, rec] of hh.store.entries(coll)) docs.push({ entity, doc: structuredClone(rec.doc), expiresAt: rec.expiresAt });
      }
    }
    docs.push(...(await reconRuns(profile, docs, clock, (t) => (now = t), endMs)));
    now = endMs;

    // 5. Retention and history rules of the legacy system. ----------------------------------
    const ledgerSince = profile.ledgerSince;
    const outboxSince = iso(endMs - profile.outboxDays * DAY);
    const kept: Doc[] = [];
    for (const d of docs) {
      const o = d.doc;
      if (d.entity === 'ledger' && String(o.postedAt) < ledgerSince) continue; // older history lives in the previous GL
      if (d.entity === 'outbox') {
        if (String(o.createdAt) < outboxSince) continue; // purged by the nightly outbox cleanup
        const createdMs = Date.parse(String(o.createdAt));
        if (createdMs < endMs - 2 * HOUR) o.publishedAt = iso(createdMs + (hash32(String(o.eventId)) % 240 + 5) * 1000);
      }
      if (d.entity === 'payment' && String(o.createdAt) < profile.v1Until) {
        o.idempotencyKey = null; // the v1 app had no idempotency keys or hosted checkout sessions
        o.sessionId = null;
      }
      kept.push(d);
    }
    const archiveBefore = iso(endMs - profile.archiveAfterDays * DAY);
    const archived = new Set(
      kept.filter((d) => d.entity === 'policy' && d.doc.status === 'CANCELLED' && String(d.doc.cancelledAt) < archiveBefore).map((d) => String(d.doc.policyNo)),
    );

    // 6. Binary receipts (PDF bytes) for a sample of recent card / QR payments. --------------
    const receipts = kept
      .filter((d) => d.entity === 'payment' && d.doc.status === 'SETTLED' && (d.doc.method === 'CARD' || d.doc.method === 'QR'))
      .map((d) => d.doc as unknown as Payment)
      .sort((a, b) => hash32(a.paymentId, 'receipt') - hash32(b.paymentId, 'receipt') || (a.paymentId < b.paymentId ? -1 : 1))
      .slice(0, profile.receiptsMax)
      .map((p): Receipt => {
        const r = Rng.of(profile.seed, 'receipt', p.paymentId);
        const bytes = Buffer.concat([Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1'), r.bytes(r.int(1500, 9000)), Buffer.from('\n%%EOF\n', 'latin1')]);
        return { market: p.market, paymentId: p.paymentId, key: `receipt::${p.paymentId}`, bytes };
      })
      .sort((a, b) => (a.key < b.key ? -1 : 1));

    return {
      profile, docs: kept, counters: Object.fromEntries([...counters.entries()].sort()), receipts, archived, importBatch,
      stats: Object.fromEntries(Object.entries(stats).sort()), errors: Object.fromEntries(Object.entries(errors).sort()),
    };
  } finally {
    setUuidSource(null);
  }
}

/*
 * Daily bank-statement reconciliation for the last `reconWeeks` weeks (weekdays), run through
 * the real matcher, plus the year-end full-statement run that is the oversized-document trap.
 */
async function reconRuns(profile: Profile, docs: Doc[], clock: () => Date, setNow: (t: number) => void, endMs: number): Promise<Doc[]> {
  const out: Doc[] = [];
  const firstDay = addDaysIso(profile.asOf, -7 * profile.reconWeeks);
  for (const market of ['SG', 'ID'] as Market[]) {
    const cur = currencyOf(market);
    const store = new MemoryStore({ now: () => clock().getTime() });
    const ctx: Ctx = { store, clock, notifier: { async notify() {} }, config: { ...DEFAULT_CONFIG } };
    const from = addDaysIso(firstDay, -4);
    const pays = docs.filter((d) => d.entity === 'payment' && d.doc.market === market && d.doc.status === 'SETTLED' && String(d.doc.settledAt) >= from).map((d) => d.doc as unknown as Payment);
    for (const p of pays) await store.repos.payments.insert(structuredClone(p));
    const claims = docs.filter((d) => d.entity === 'claim' && d.doc.market === market).map((d) => d.doc as unknown as Claim);
    for (const c of claims) if (c.payouts.some((po) => po.settledAt && po.settledAt >= from)) await store.repos.claims.insert(structuredClone(c));

    for (let d = firstDay; d < profile.asOf; d = addDaysIso(d, 1)) {
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const r = Rng.of(profile.seed, 'recon', market, d);
      const lines: StatementLine[] = [];
      let n = 0;
      for (const p of pays) {
        if (p.settledAt!.slice(0, 10) !== d || r.chance(0.03)) continue; // a few are on tomorrow's statement
        lines.push({ lineId: `${market}-${d}-${pad(++n, 5)}`, valueDate: d, amount: p.amount, direction: 'CR', reference: r.chance(0.85) ? p.gatewayRef : null });
      }
      for (const c of claims) for (const po of c.payouts) {
        if (po.status === 'SETTLED' && po.settledAt!.slice(0, 10) === d) lines.push({ lineId: `${market}-${d}-${pad(++n, 5)}`, valueDate: d, amount: po.amount, direction: 'DR', reference: po.bankRef });
      }
      for (let k = r.int(0, 2); k > 0; k--) {
        lines.push({ lineId: `${market}-${d}-${pad(++n, 5)}`, valueDate: d, amount: formatMinor(BigInt(r.int(1, 500)) * (cur === 'SGD' ? 100n : 10_000n), cur), direction: r.chance(0.5) ? 'DR' : 'CR', reference: r.chance(0.5) ? `MISC${r.hex(8).toUpperCase()}` : null });
      }
      setNow(at(addDaysIso(d, 1), 6 * 60 + r.int(0, 30)));
      const run = await runReconciliation(ctx, { market, statementDate: d, lines });
      out.push({ entity: 'recon', doc: structuredClone(run) as unknown as Record<string, unknown>, expiresAt: null });
    }
  }
  setNow(endMs);

  // Year-end 2025 full re-match for SG: one document holding every statement line of the year.
  // Fine for Couchbase (20 MB item limit), larger than MongoDB's 16 MB BSON limit.
  const ye = Rng.of(profile.seed, 'recon', 'year-end');
  const results: MatchResult[] = [];
  const settled2025 = docs
    .filter((d) => d.entity === 'payment' && d.doc.market === 'SG' && d.doc.status === 'SETTLED' && String(d.doc.settledAt).startsWith('2025-'))
    .map((d) => d.doc as unknown as Payment)
    .sort((a, b) => (a.settledAt! < b.settledAt! ? -1 : a.settledAt! > b.settledAt! ? 1 : a.paymentId < b.paymentId ? -1 : 1));
  let size = 0; // results alone reach the target, so the whole document is larger
  let n = 0;
  for (const p of settled2025) {
    if (size >= profile.oversizeBytes) break;
    const res: MatchResult = { lineId: `SG-2025-${pad(++n, 7)}`, status: 'MATCHED', matchedKind: 'PAYMENT', matchedId: p.paymentId, rule: 'REFERENCE' };
    results.push(res);
    size += JSON.stringify(res).length + 1;
  }
  // Card-scheme batch detail lines that never match an individual payment.
  while (size < profile.oversizeBytes) {
    const res: MatchResult = { lineId: `SG-2025-${pad(++n, 7)}`, status: 'UNMATCHED', matchedKind: null, matchedId: null, rule: null };
    results.push(res);
    size += JSON.stringify(res).length + 1;
  }
  const matched = results.filter((x) => x.status === 'MATCHED').length;
  const run: ReconRun = {
    runId: `SG-RECON-2025-12-31-${ye.hex(8)}`, market: 'SG', statementDate: '2025-12-31', currency: 'SGD',
    lineCount: results.length, matched, unmatched: results.length - matched, results, createdAt: '2026-01-02T03:00:00.000Z',
  };
  out.push({ entity: 'recon', doc: run as unknown as Record<string, unknown>, expiresAt: null });
  return out;
}
