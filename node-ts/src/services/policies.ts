import { ConcurrencyError, ConflictError, NotFoundError, UnprocessableError, ValidationError, withConflictRetry } from '../errors.ts';
import { addDaysIso, toIsoDate } from '../domain/dates.ts';
import { newEventId } from '../domain/ids.ts';
import { MARKETS, type Market, requireMarket } from '../domain/markets.ts';
import { formatMinor, toMinor } from '../domain/money.ts';
import { post } from '../domain/ledger.ts';
import { proRataRefundMinor } from '../domain/refund.ts';
import type { Invoice, Policy } from '../domain/types.ts';
import { type Ctx, nowIso, todayOf } from './context.ts';

export interface RefundLine {
  invoiceId: string;
  paid: string;
  coverageFrom: string;
  coverageTo: string;
  unusedDays: number;
  totalDays: number;
  refund: string;
}

export interface CancelResult {
  policyNo: string;
  status: 'CANCELLED';
  cancelDate: string;
  premiumRefund: string;
  creditRefunded: string;
  refundAmount: string;
  voidedInvoices: string[];
  outstandingRemaining: string;
  breakdown: RefundLine[];
}

export async function getPolicy(ctx: Ctx, policyNo: string): Promise<Policy> {
  const p = await ctx.store.repos.policies.get(policyNo);
  if (!p) throw new NotFoundError('policy', policyNo);
  return p;
}

/** POST /policies/{id}/cancel  body { cancelDate: yyyy-mm-dd, reason? } */
export async function cancelPolicy(ctx: Ctx, policyNo: string, body: Record<string, unknown>): Promise<CancelResult> {
  const cancelDate = toIsoDate(body?.cancelDate ?? todayOf(ctx));
  if (!cancelDate || !/^\d{4}-\d{2}-\d{2}$/.test(cancelDate)) throw new ValidationError('cancelDate must be yyyy-mm-dd');
  const reason = typeof body?.reason === 'string' ? body.reason : null;
  const { store } = ctx;

  return withConflictRetry(async () => {
    // Legacy path: refunds come from the inline SQL++ UDF proRataRefund(), evaluated before
    // the transaction; the transaction checks the inputs did not change.
    let udfRefunds: Map<string, bigint> | null = null;
    let udfInputs: Map<string, string> | null = null;
    if (store.serverLogic?.proRataRefund) {
      const pre = (await store.repos.invoices.listByPolicy(policyNo)).filter((i) => i.status !== 'VOID');
      udfInputs = new Map(pre.map((i) => [i.invoiceId, i.paid]));
      const rows = await store.serverLogic.proRataRefund(
        pre.map((i) => ({ invoiceId: i.invoiceId, paidMinor: Number(toMinor(i.paid, i.currency)), coverageFrom: i.coverageFrom, coverageTo: i.coverageTo, cancelDate })),
      );
      udfRefunds = new Map(rows.map((r) => [r.invoiceId, BigInt(r.refundMinor)]));
    }

    return store.transaction(async (tx) => {
      const pol = await tx.policies.get(policyNo);
      if (!pol) throw new NotFoundError('policy', policyNo);
      if (pol.status === 'CANCELLED') throw new ConflictError(`policy ${policyNo} is already cancelled`, 'ALREADY_CANCELLED');
      if (cancelDate < pol.effectiveDate) throw new UnprocessableError('INVALID_CANCEL_DATE', 'cancelDate precedes the effective date');
      const cur = pol.currency;
      const at = nowIso(ctx);
      const invoices = (await tx.invoices.listByPolicy(policyNo)).filter((i) => i.status !== 'VOID');
      if (udfInputs && (udfInputs.size !== invoices.length || invoices.some((i) => udfInputs!.get(i.invoiceId) !== i.paid))) {
        throw new ConcurrencyError('invoices changed after proRataRefund() was evaluated');
      }

      const breakdown: RefundLine[] = [];
      let premiumRefund = 0n;
      for (const inv of invoices) {
        const paid = toMinor(inv.paid, cur);
        const calc = proRataRefundMinor(paid, inv.coverageFrom, inv.coverageTo, cancelDate);
        const refund = udfRefunds ? (udfRefunds.get(inv.invoiceId) ?? 0n) : calc.refundMinor;
        if (refund > 0n) {
          breakdown.push({ invoiceId: inv.invoiceId, paid: inv.paid, coverageFrom: inv.coverageFrom, coverageTo: inv.coverageTo, unusedDays: calc.unusedDays, totalDays: calc.totalDays, refund: formatMinor(refund, cur) });
          premiumRefund += refund;
        }
      }

      // Future installments are voided; arrears for coverage already used stay receivable.
      const voided: string[] = [];
      for (const inv of invoices) {
        if (inv.dueDate <= cancelDate || inv.status === 'PAID') continue;
        const outstanding = toMinor(inv.outstanding, cur);
        if (outstanding > 0n) {
          await tx.ledger.append(
            post(
              { txnId: `${inv.invoiceId}-VOID`, market: pol.market, currency: cur, refType: 'INVOICE', refId: inv.invoiceId, policyNo, postedAt: at },
              [['UNEARNED_PREMIUM', 'DR', outstanding], ['PREMIUM_RECEIVABLE', 'CR', outstanding]],
            ),
          );
        }
        inv.status = 'VOID';
        inv.outstanding = formatMinor(0n, cur);
        await tx.invoices.update(inv);
        voided.push(inv.invoiceId);
      }

      const credit = toMinor(pol.credit, cur);
      const total = premiumRefund + credit;
      if (total > 0n) {
        await tx.ledger.append(
          post(
            { txnId: `${policyNo}-REFUND`, market: pol.market, currency: cur, refType: 'REFUND', refId: policyNo, policyNo, postedAt: at },
            [['UNEARNED_PREMIUM', 'DR', premiumRefund], ['POLICY_CREDIT', 'DR', credit], ['REFUND_PAYABLE', 'CR', total]],
          ),
        );
      }
      const remaining = invoices.filter((i) => i.status !== 'VOID').reduce((a, i) => a + toMinor(i.outstanding, cur), 0n);
      pol.status = 'CANCELLED';
      pol.cancelledAt = at;
      pol.cancellation = { cancelDate, reason, refundAmount: formatMinor(total, cur) };
      pol.credit = formatMinor(0n, cur);
      pol.outstanding = formatMinor(remaining, cur);
      await tx.policies.update(pol);
      await tx.outbox.add({ eventId: newEventId(), type: 'PolicyCancelled', market: pol.market, aggregateId: policyNo, payload: { policyNo, cancelDate, refundAmount: formatMinor(total, cur) }, createdAt: at, publishedAt: null });

      return {
        policyNo, status: 'CANCELLED', cancelDate,
        premiumRefund: formatMinor(premiumRefund, cur), creditRefunded: formatMinor(credit, cur), refundAmount: formatMinor(total, cur),
        voidedInvoices: voided, outstandingRemaining: formatMinor(remaining, cur), breakdown,
      };
    });
  });
}

export interface LapseSweepResult {
  asOf: string;
  checked: number;
  lapsed: string[];
}

/*
 * Grace-period expiry. Legacy: one Eventing timer per invoice (createTimer at graceEndsAt + 1 day).
 * Target: this sweep, run by an Atlas Scheduled Trigger every few minutes over an index on
 * { status, graceEndsAt }. lapsedAt is the day after grace ended, so both designs agree.
 */
export async function runLapseSweep(ctx: Ctx, body: Record<string, unknown> = {}): Promise<LapseSweepResult> {
  const asOf = toIsoDate(body.asOf ?? todayOf(ctx));
  if (!asOf) throw new ValidationError('asOf must be a date');
  const markets: Market[] = body.market ? [requireMarket(body.market)] : (Object.keys(MARKETS) as Market[]);
  const lapsed: string[] = [];
  let checked = 0;
  for (const market of markets) {
    const expired = await ctx.store.repos.invoices.findGraceExpired(market, asOf, 1000);
    checked += expired.length;
    const byPolicy = new Map<string, Invoice[]>();
    for (const inv of expired) byPolicy.set(inv.policyNo, [...(byPolicy.get(inv.policyNo) ?? []), inv]);
    for (const [policyNo, invs] of byPolicy) {
      const done = await withConflictRetry(() =>
        ctx.store.transaction(async (tx) => {
          const pol = await tx.policies.get(policyNo);
          if (!pol || pol.status !== 'IN_FORCE') return false;
          const stillDue: Invoice[] = [];
          for (const i of invs) {
            const cur = await tx.invoices.get(i.invoiceId);
            if (cur && (cur.status === 'OPEN' || cur.status === 'PARTIAL') && toMinor(cur.outstanding, cur.currency) > 0n && cur.graceEndsAt < asOf) stillDue.push(cur);
          }
          if (stillDue.length === 0) return false;
          const firstGraceEnd = stillDue.map((i) => i.graceEndsAt).sort()[0];
          const lapsedAt = `${addDaysIso(firstGraceEnd, 1)}T00:00:00.000Z`;
          // A later reinstatement keeps lapsedAt from the latest lapse only.
          pol.status = 'LAPSED';
          pol.lapsedAt = lapsedAt;
          await tx.policies.update(pol);
          await tx.outbox.add({ eventId: newEventId(), type: 'PolicyLapsed', market, aggregateId: policyNo, payload: { policyNo, invoiceId: stillDue[0].invoiceId, lapsedAt }, createdAt: nowIso(ctx), publishedAt: null });
          return true;
        }),
      );
      if (done) lapsed.push(policyNo);
    }
  }
  return { asOf, checked, lapsed: lapsed.sort() };
}
