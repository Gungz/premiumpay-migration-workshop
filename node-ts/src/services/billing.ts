import { ConflictError, NotFoundError, ValidationError, withConflictRetry } from '../errors.ts';
import { advancePaidToDate, allocate } from '../domain/allocation.ts';
import { calcInstallments, type InstallmentDraft } from '../domain/billing.ts';
import { periodIndex } from '../domain/dates.ts';
import { invoiceIdOf, invoiceNumberOf, newTxnId } from '../domain/ids.ts';
import { marketOf } from '../domain/markets.ts';
import { formatMinor, toMinor } from '../domain/money.ts';
import { post } from '../domain/ledger.ts';
import type { Invoice, Policy } from '../domain/types.ts';
import type { TxRepositories } from '../ports.ts';
import { type Ctx, nowIso } from './context.ts';

export interface GenerateResult {
  policyNo: string;
  created: Invoice[];
  creditApplied: string;
  outstanding: string;
}

/** POST /policies/{id}/invoices:generate  body { throughPeriod: "YYYY-MM" } */
export async function generateInvoices(ctx: Ctx, policyNo: string, body: { throughPeriod?: unknown }): Promise<GenerateResult> {
  const throughPeriod = String(body?.throughPeriod ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(throughPeriod)) throw new ValidationError('throughPeriod must be YYYY-MM');
  const limit = periodIndex(nowIso(ctx).slice(0, 7)) + 12;
  if (periodIndex(throughPeriod) > limit) throw new ValidationError('throughPeriod may be at most 12 months ahead');

  return withConflictRetry(async () => {
    const { store } = ctx;
    const policy = await store.repos.policies.get(policyNo);
    if (!policy) throw new NotFoundError('policy', policyNo);
    if (policy.status === 'CANCELLED') throw new ConflictError(`policy ${policyNo} is cancelled`, 'POLICY_CANCELLED');
    const existing = await store.repos.invoices.listByPolicy(policyNo);
    const drafts = await scheduleFor(ctx, policy, throughPeriod, existing.map((i) => i.period));
    if (drafts.length === 0) {
      return { policyNo, created: [], creditApplied: formatMinor(0n, policy.currency), outstanding: policy.outstanding };
    }

    // Counters are not transactional on Couchbase (binary KV op), so numbers are reserved
    // before the transaction. A rolled-back attempt leaves a gap in the sequence.
    const last = await store.repos.counters.next(`invoice::${policy.market}`, drafts.length);
    const first = last - drafts.length + 1;
    const at = nowIso(ctx);
    const invoices = drafts.map((d, i) => toInvoice(policy, d, invoiceNumberOf(policy.market, first + i)));

    return store.transaction(async (tx) => {
      const pol = await tx.policies.get(policyNo);
      if (!pol) throw new NotFoundError('policy', policyNo);
      if (pol.status === 'CANCELLED') throw new ConflictError(`policy ${policyNo} is cancelled`, 'POLICY_CANCELLED');
      const created: Invoice[] = [];
      let issued = 0n;
      for (const inv of invoices) {
        created.push(await tx.invoices.insert(inv)); // DuplicateKeyError on a concurrent generate -> retried
        const amt = toMinor(inv.amount, pol.currency);
        issued += amt;
        await tx.ledger.append(
          post(
            { txnId: `${inv.invoiceId}-ISSUE`, market: pol.market, currency: pol.currency, refType: 'INVOICE', refId: inv.invoiceId, policyNo, postedAt: at },
            [['PREMIUM_RECEIVABLE', 'DR', amt], ['UNEARNED_PREMIUM', 'CR', amt]],
          ),
        );
      }
      pol.outstanding = formatMinor(toMinor(pol.outstanding, pol.currency) + issued, pol.currency);
      const creditApplied = await applyCredit(tx, pol, at);
      const saved = await tx.policies.update(pol);
      const refreshed = await Promise.all(created.map(async (c) => (await tx.invoices.get(c.invoiceId)) ?? c));
      return { policyNo, created: refreshed, creditApplied: formatMinor(creditApplied, pol.currency), outstanding: saved.outstanding };
    });
  });
}

async function scheduleFor(ctx: Ctx, policy: Policy, throughPeriod: string, existingPeriods: string[]): Promise<InstallmentDraft[]> {
  const udf = ctx.store.serverLogic?.calcInstallments;
  const input = { effectiveDate: policy.effectiveDate, billing: policy.billing, annualPremium: policy.annualPremium, currency: policy.currency };
  if (!udf) return calcInstallments(input, throughPeriod, existingPeriods, ctx.config.maxInvoicesPerGenerate);
  // Legacy path: the Couchbase JavaScript UDF computes the schedule.
  const rows = await udf({
    policyNo: policy.policyNo,
    effectiveDate: policy.effectiveDate,
    frequency: policy.billing.frequency,
    dueDay: policy.billing.dueDay,
    graceDays: policy.billing.graceDays,
    annualPremiumMinor: Number(toMinor(policy.annualPremium, policy.currency)),
    throughPeriod,
    existingPeriods,
  });
  return rows.slice(0, ctx.config.maxInvoicesPerGenerate).map((r) => ({ ...r, amountMinor: BigInt(r.amountMinor) }));
}

function toInvoice(policy: Policy, d: InstallmentDraft, invoiceNumber: string): Invoice {
  const amount = formatMinor(d.amountMinor, policy.currency);
  return {
    invoiceId: invoiceIdOf(policy.policyNo, d.period),
    invoiceNumber,
    policyNo: policy.policyNo,
    market: marketOf(policy.policyNo),
    period: d.period,
    installmentNo: d.installmentNo,
    policyYear: d.policyYear,
    dueDate: d.dueDate,
    graceEndsAt: d.graceEndsAt,
    coverageFrom: d.coverageFrom,
    coverageTo: d.coverageTo,
    amount,
    paid: formatMinor(0n, policy.currency),
    outstanding: amount,
    status: d.amountMinor === 0n ? 'PAID' : 'OPEN',
    currency: policy.currency,
  };
}

/** Uses existing policy credit against open invoices (oldest first). Mutates `pol`; caller saves it. */
export async function applyCredit(tx: TxRepositories, pol: Policy, at: string): Promise<bigint> {
  const credit = toMinor(pol.credit, pol.currency);
  if (credit <= 0n) return 0n;
  const all = await tx.invoices.listByPolicy(pol.policyNo);
  const open = all.filter((i) => (i.status === 'OPEN' || i.status === 'PARTIAL') && toMinor(i.outstanding, pol.currency) > 0n);
  const plan = allocate(
    credit,
    open.map((i) => ({ invoiceId: i.invoiceId, dueDate: i.dueDate, coverageTo: i.coverageTo, outstandingMinor: toMinor(i.outstanding, pol.currency) })),
  );
  if (plan.allocatedMinor === 0n) return 0n;
  const byId = new Map(open.map((i) => [i.invoiceId, i]));
  for (const line of plan.lines) {
    const inv = byId.get(line.invoiceId)!;
    applyToInvoice(inv, line.amountMinor);
    await tx.invoices.update(inv);
    await tx.ledger.append(
      post(
        { txnId: newTxnId(pol.market), market: pol.market, currency: pol.currency, refType: 'INVOICE', refId: inv.invoiceId, policyNo: pol.policyNo, postedAt: at },
        [['POLICY_CREDIT', 'DR', line.amountMinor], ['PREMIUM_RECEIVABLE', 'CR', line.amountMinor]],
      ),
    );
  }
  pol.credit = formatMinor(credit - plan.allocatedMinor, pol.currency);
  pol.outstanding = formatMinor(toMinor(pol.outstanding, pol.currency) - plan.allocatedMinor, pol.currency);
  pol.paidToDate = advancePaidToDate(pol.paidToDate, plan.lines);
  return plan.allocatedMinor;
}

export function applyToInvoice(inv: Invoice, amountMinor: bigint): void {
  const paid = toMinor(inv.paid, inv.currency) + amountMinor;
  const outstanding = toMinor(inv.outstanding, inv.currency) - amountMinor;
  if (outstanding < 0n) throw new Error(`over-allocation on ${inv.invoiceId}`);
  inv.paid = formatMinor(paid, inv.currency);
  inv.outstanding = formatMinor(outstanding, inv.currency);
  inv.status = outstanding === 0n ? 'PAID' : 'PARTIAL';
}

