import { ConcurrencyError, ConflictError, DuplicateKeyError, NotFoundError, ValidationError, withConflictRetry } from '../errors.ts';
import { advancePaidToDate, allocate, type AllocationPlan } from '../domain/allocation.ts';
import { daysBetween, toIsoDateTime } from '../domain/dates.ts';
import { newEventId, newPaymentId, newSessionId, requestHash } from '../domain/ids.ts';
import { currencyOf, marketOf } from '../domain/markets.ts';
import { formatMinor, parseApiAmount, toMinor } from '../domain/money.ts';
import { post } from '../domain/ledger.ts';
import type { GatewayEvent, Invoice, LedgerEntry, OutboxEvent, Payment, PaymentMethod, Policy } from '../domain/types.ts';
import type { TxRepositories } from '../ports.ts';
import { applyToInvoice } from './billing.ts';
import { type Ctx, nowIso } from './context.ts';
import { handlePayoutEvent } from './claims.ts';

const METHODS: PaymentMethod[] = ['CARD', 'BANK_TRANSFER', 'VIRTUAL_ACCOUNT', 'QR'];
const RECENT_PAYMENTS = 5;

export interface CreatePaymentResult {
  payment: Payment;
  checkoutUrl: string | null;
  replayed: boolean;
}

/** POST /payments  (Idempotency-Key header required) */
export async function createPayment(ctx: Ctx, body: Record<string, unknown>, idempotencyKey: string | undefined): Promise<CreatePaymentResult> {
  const key = (idempotencyKey ?? '').trim();
  if (!key || key.length > 128 || !/^[\w.:-]+$/.test(key)) {
    throw new ValidationError('Idempotency-Key header is required (1-128 chars of [A-Za-z0-9_.:-])');
  }
  const policyNo = String(body?.policyNo ?? '');
  if (!/^(SG|ID)-POL-\d+$/.test(policyNo)) throw new ValidationError('policyNo must look like SG-POL-000123');
  const market = marketOf(policyNo);
  const currency = currencyOf(market);
  if (body.currency !== undefined && body.currency !== currency) throw new ValidationError(`currency for ${market} must be ${currency}`);
  const amountMinor = parseApiAmount(body.amount, currency);
  const method = String(body.method ?? '') as PaymentMethod;
  if (!METHODS.includes(method)) throw new ValidationError(`method must be one of ${METHODS.join(', ')}`);
  const amount = formatMinor(amountMinor, currency);
  const hash = requestHash({ policyNo, amount, method });
  const { repos } = ctx.store;

  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await repos.idempotency.get(market, key);
    let paymentId: string;
    if (existing) {
      if (existing.requestHash !== hash) {
        throw new ConflictError('Idempotency-Key was already used with a different request', 'IDEMPOTENCY_KEY_REUSED');
      }
      const prior = await repos.payments.get(existing.paymentId);
      if (prior) return { payment: prior, checkoutUrl: null, replayed: true };
      paymentId = existing.paymentId; // reserved by an earlier attempt that died before creating the payment
    } else {
      paymentId = newPaymentId(market);
      const ok = await repos.idempotency.insertIfAbsent(
        market,
        { key, requestHash: hash, paymentId, createdAt: nowIso(ctx) },
        ctx.config.idempotencyTtlSeconds,
      );
      if (!ok) continue; // lost the race: re-read the winner's record
    }

    const policy = await repos.policies.get(policyNo);
    if (!policy) throw new NotFoundError('policy', policyNo);
    if (policy.status === 'CANCELLED') throw new ConflictError(`policy ${policyNo} is cancelled`, 'POLICY_CANCELLED');

    const sessionId = newSessionId(market);
    const at = nowIso(ctx);
    const payment: Payment = {
      paymentId, market, policyNo, customerId: policy.customerId, amount, currency, method, status: 'PENDING',
      idempotencyKey: key, sessionId, gatewayRef: null, createdAt: at, settledAt: null, failedAt: null,
      failureReason: null, allocations: [], credit: formatMinor(0n, currency),
    };
    try {
      const saved = await repos.payments.insert(payment);
      const checkoutUrl = `${ctx.config.checkoutBaseUrl}/${sessionId}`;
      await repos.sessions.insert({ sessionId, paymentId, market, checkoutUrl, createdAt: at }, ctx.config.sessionTtlSeconds);
      return { payment: saved, checkoutUrl, replayed: false };
    } catch (e) {
      if (!(e instanceof DuplicateKeyError)) throw e;
      const prior = await repos.payments.get(paymentId);
      if (prior) return { payment: prior, checkoutUrl: null, replayed: true };
      throw e;
    }
  }
  throw new ConcurrencyError('could not reserve idempotency key, retry the request');
}

export async function getPayment(ctx: Ctx, paymentId: string): Promise<Payment> {
  const p = await ctx.store.repos.payments.get(paymentId);
  if (!p) throw new NotFoundError('payment', paymentId);
  return p;
}

/** POST /webhooks/gateway. Delivered at least once, so every branch is idempotent. */
export async function handleGatewayEvent(ctx: Ctx, body: Record<string, unknown>): Promise<{ result: string; payment?: Payment; claim?: unknown }> {
  const ev = validateEvent(body);
  if (ev.type === 'PAYOUT') return handlePayoutEvent(ctx, ev);
  return ev.status === 'SETTLED' ? settlePayment(ctx, ev) : failPayment(ctx, ev);
}

function validateEvent(b: Record<string, unknown>): GatewayEvent {
  const type = b?.type;
  const status = b?.status;
  if (type !== 'PAYMENT' && type !== 'PAYOUT') throw new ValidationError('type must be PAYMENT or PAYOUT');
  if (status !== 'SETTLED' && status !== 'FAILED') throw new ValidationError('status must be SETTLED or FAILED');
  if (typeof b.id !== 'string' || !b.id) throw new ValidationError('id is required');
  const at = b.at === undefined ? new Date().toISOString() : toIsoDateTime(b.at);
  if (!at) throw new ValidationError('at must be a timestamp');
  return { type, status, id: b.id, gatewayRef: b.gatewayRef ? String(b.gatewayRef) : null, at, reason: b.reason ? String(b.reason) : null };
}

interface SettlementEffects {
  ledger: LedgerEntry[];
  customerId: string;
  lastPaymentAt: string;
  events: OutboxEvent[];
}

export async function settlePayment(ctx: Ctx, ev: GatewayEvent): Promise<{ result: string; payment: Payment }> {
  const { store } = ctx;
  const mode = store.settlementMode;

  const outcome = await withConflictRetry(async () => {
    const pre = await store.repos.payments.get(ev.id);
    if (!pre) throw new NotFoundError('payment', ev.id);
    if (pre.status === 'SETTLED') return { result: 'DUPLICATE', payment: pre, effects: null };
    if (pre.status === 'FAILED') throw new ConflictError(`payment ${ev.id} already FAILED`, 'PAYMENT_ALREADY_FAILED');

    // Legacy path: the allocatePayment JavaScript UDF plans the allocation OUTSIDE the
    // transaction; the transaction then verifies the plan is still valid (stale plan -> retry).
    const udfPlan = store.serverLogic?.allocatePayment
      ? await store.serverLogic.allocatePayment(pre.policyNo, Number(toMinor(pre.amount, pre.currency)))
      : null;

    return store.transaction(async (tx) => {
      const payment = await tx.payments.get(ev.id);
      if (!payment) throw new NotFoundError('payment', ev.id);
      if (payment.status === 'SETTLED') return { result: 'DUPLICATE', payment, effects: null };
      if (payment.status === 'FAILED') throw new ConflictError(`payment ${ev.id} already FAILED`, 'PAYMENT_ALREADY_FAILED');
      const policy = await tx.policies.get(payment.policyNo);
      if (!policy) throw new NotFoundError('policy', payment.policyNo);
      const cur = payment.currency;
      const invoices = await tx.invoices.listByPolicy(payment.policyNo);
      const open = invoices.filter((i) => (i.status === 'OPEN' || i.status === 'PARTIAL') && toMinor(i.outstanding, cur) > 0n);
      const plan = udfPlan ? verifyUdfPlan(udfPlan, open, cur) : allocate(toMinor(payment.amount, cur), open.map((i) => allocatable(i, cur)));

      const byId = new Map(open.map((i) => [i.invoiceId, i]));
      for (const line of plan.lines) {
        const inv = byId.get(line.invoiceId)!;
        applyToInvoice(inv, line.amountMinor);
        await tx.invoices.update(inv);
      }
      const settledAt = ev.at;
      payment.status = 'SETTLED';
      payment.settledAt = settledAt;
      payment.gatewayRef = ev.gatewayRef;
      payment.allocations = plan.lines.map((l) => ({ invoiceId: l.invoiceId, amount: formatMinor(l.amountMinor, cur), fullyPaid: l.fullyPaid, coverageTo: l.coverageTo }));
      payment.credit = formatMinor(plan.remainderMinor, cur);
      const savedPayment = await tx.payments.update(payment);

      policy.outstanding = formatMinor(toMinor(policy.outstanding, cur) - plan.allocatedMinor, cur);
      policy.credit = formatMinor(toMinor(policy.credit, cur) + plan.remainderMinor, cur);
      policy.paidToDate = advancePaidToDate(policy.paidToDate, plan.lines);
      policy.recentPayments = [{ paymentId: payment.paymentId, amount: payment.amount, at: settledAt }, ...policy.recentPayments].slice(0, RECENT_PAYMENTS);
      policy.paymentCount += 1;
      policy.collections = { ...policy.collections, failedAttempts: 0 };
      const reinstated = maybeReinstate(ctx, policy, invoices, settledAt);
      await tx.policies.update(policy);

      const effects = settlementEffects(savedPayment, policy, plan, reinstated);
      if (mode === 'in-transaction') await applyEffectsInTx(tx, effects);
      return { result: reinstated ? 'SETTLED_REINSTATED' : 'SETTLED', payment: savedPayment, effects };
    });
  });

  if (outcome.effects && mode === 'post-commit') await applyEffectsPostCommit(ctx, outcome.effects);
  return { result: outcome.result, payment: outcome.payment };
}

function allocatable(i: Invoice, cur: string) {
  return { invoiceId: i.invoiceId, dueDate: i.dueDate, coverageTo: i.coverageTo, outstandingMinor: toMinor(i.outstanding, cur) };
}

function verifyUdfPlan(udf: NonNullable<Awaited<ReturnType<NonNullable<NonNullable<Ctx['store']['serverLogic']>['allocatePayment']>>>>, open: Invoice[], cur: string): AllocationPlan {
  const openIds = new Set(open.map((i) => i.invoiceId));
  const seen = new Set(udf.seen);
  const sameSet = openIds.size === seen.size && [...openIds].every((id) => seen.has(id));
  const byId = new Map(open.map((i) => [i.invoiceId, i]));
  const stale = !sameSet || udf.lines.some((l) => toMinor(byId.get(l.invoiceId)?.outstanding ?? '-1', cur) !== BigInt(l.outstandingBeforeMinor));
  if (stale) throw new ConcurrencyError('invoices changed after allocatePayment() planned the allocation');
  const lines = udf.lines.map((l) => ({ ...l, amountMinor: BigInt(l.amountMinor), outstandingBeforeMinor: BigInt(l.outstandingBeforeMinor) }));
  const allocatedMinor = lines.reduce((a, l) => a + l.amountMinor, 0n);
  return { lines, allocatedMinor, remainderMinor: BigInt(udf.remainderMinor) };
}

/** A lapsed policy is reinstated once no invoice past its grace period is unpaid, within the reinstatement window. */
function maybeReinstate(ctx: Ctx, policy: Policy, invoicesAfter: Invoice[], at: string): boolean {
  if (policy.status !== 'LAPSED' || !policy.lapsedAt) return false;
  const today = at.slice(0, 10);
  if (daysBetween(policy.lapsedAt.slice(0, 10), today) > ctx.config.reinstatementWindowDays) return false;
  const arrears = invoicesAfter.some(
    (i) => (i.status === 'OPEN' || i.status === 'PARTIAL') && toMinor(i.outstanding, i.currency) > 0n && i.graceEndsAt < today,
  );
  if (arrears) return false;
  policy.status = 'IN_FORCE';
  policy.reinstatedAt = at;
  return true;
}

function settlementEffects(p: Payment, policy: Policy, plan: AllocationPlan, reinstated: boolean): SettlementEffects {
  const ledger = post(
    { txnId: `${p.paymentId}-SETTLE`, market: p.market, currency: p.currency, refType: 'PAYMENT', refId: p.paymentId, policyNo: p.policyNo, postedAt: p.settledAt! },
    [
      ['CASH_CLEARING', 'DR', toMinor(p.amount, p.currency)],
      ['PREMIUM_RECEIVABLE', 'CR', plan.allocatedMinor],
      ['POLICY_CREDIT', 'CR', plan.remainderMinor],
    ],
  );
  const events: OutboxEvent[] = [
    {
      eventId: newEventId(), type: 'PaymentSettled', market: p.market, aggregateId: p.paymentId,
      payload: { paymentId: p.paymentId, policyNo: p.policyNo, customerId: p.customerId, amount: p.amount, currency: p.currency, paidToDate: policy.paidToDate },
      createdAt: p.settledAt!, publishedAt: null,
    },
  ];
  if (reinstated) {
    events.push({ eventId: newEventId(), type: 'PolicyReinstated', market: p.market, aggregateId: p.policyNo, payload: { policyNo: p.policyNo, paymentId: p.paymentId }, createdAt: p.settledAt!, publishedAt: null });
  }
  return { ledger, customerId: p.customerId, lastPaymentAt: p.settledAt!, events };
}

async function applyEffectsInTx(tx: TxRepositories, fx: SettlementEffects): Promise<void> {
  await tx.ledger.append(fx.ledger);
  const c = await tx.customers.get(fx.customerId);
  if (c && (!c.lastPaymentAt || c.lastPaymentAt < fx.lastPaymentAt)) {
    c.lastPaymentAt = fx.lastPaymentAt;
    await tx.customers.update(c);
  }
  for (const e of fx.events) await tx.outbox.add(e);
}

/** Emulates the Eventing handler when Eventing is not available. Runs after commit: NOT atomic with the settlement. */
async function applyEffectsPostCommit(ctx: Ctx, fx: SettlementEffects): Promise<void> {
  const { repos } = ctx.store;
  await repos.ledger.append(fx.ledger); // idempotent per entryId
  await withConflictRetry(async () => {
    const c = await repos.customers.get(fx.customerId);
    if (c && (!c.lastPaymentAt || c.lastPaymentAt < fx.lastPaymentAt)) {
      c.lastPaymentAt = fx.lastPaymentAt;
      await repos.customers.update(c);
    }
  });
  for (const e of fx.events) await ctx.notifier.notify(e); // Eventing would curl() the CRM directly
}

export async function failPayment(ctx: Ctx, ev: GatewayEvent): Promise<{ result: string; payment: Payment }> {
  const { store } = ctx;
  return withConflictRetry(() =>
    store.transaction(async (tx) => {
      const payment = await tx.payments.get(ev.id);
      if (!payment) throw new NotFoundError('payment', ev.id);
      if (payment.status === 'FAILED') return { result: 'DUPLICATE', payment };
      if (payment.status === 'SETTLED') throw new ConflictError(`payment ${ev.id} already SETTLED`, 'PAYMENT_ALREADY_SETTLED');
      payment.status = 'FAILED';
      payment.failedAt = ev.at;
      payment.failureReason = ev.reason ?? 'UNKNOWN';
      payment.gatewayRef = ev.gatewayRef;
      const saved = await tx.payments.update(payment);
      const policy = await tx.policies.get(payment.policyNo);
      if (policy) {
        policy.collections = { failedAttempts: policy.collections.failedAttempts + 1, lastFailureAt: ev.at, lastFailureReason: payment.failureReason };
        await tx.policies.update(policy);
      }
      if (store.settlementMode === 'in-transaction') {
        await tx.outbox.add({ eventId: newEventId(), type: 'PaymentFailed', market: payment.market, aggregateId: payment.paymentId, payload: { paymentId: payment.paymentId, policyNo: payment.policyNo, reason: payment.failureReason }, createdAt: ev.at, publishedAt: null });
      }
      return { result: 'FAILED', payment: saved };
    }),
  );
}

