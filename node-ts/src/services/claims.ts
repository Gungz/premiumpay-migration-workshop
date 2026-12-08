import { ConflictError, NotFoundError, UnprocessableError, withConflictRetry } from '../errors.ts';
import { claimIdOfPayout, newEventId, payoutIdOf } from '../domain/ids.ts';
import { formatMinor, parseApiAmount, toMinor } from '../domain/money.ts';
import { post } from '../domain/ledger.ts';
import type { Claim, GatewayEvent, Payout } from '../domain/types.ts';
import { type Ctx, nowIso } from './context.ts';

/** POST /claims/{id}/approve  body { approvedAmount, notes? } */
export async function approveClaim(ctx: Ctx, claimId: string, body: Record<string, unknown>): Promise<Claim> {
  const { store } = ctx;
  return withConflictRetry(() =>
    store.transaction(async (tx) => {
      const claim = await tx.claims.get(claimId);
      if (!claim) throw new NotFoundError('claim', claimId);
      if (claim.status !== 'SUBMITTED') throw new ConflictError(`claim ${claimId} is ${claim.status}, expected SUBMITTED`, 'INVALID_CLAIM_STATE');
      const approved = parseApiAmount(body?.approvedAmount, claim.currency, 'approvedAmount');
      if (approved > toMinor(claim.claimedAmount, claim.currency)) {
        throw new UnprocessableError('APPROVED_EXCEEDS_CLAIMED', 'approvedAmount exceeds claimedAmount');
      }
      const policy = await tx.policies.get(claim.policyNo);
      if (!policy) throw new NotFoundError('policy', claim.policyNo);
      if (claim.incidentDate < policy.effectiveDate) throw new UnprocessableError('NOT_COVERED', 'incident precedes policy effective date');
      if (policy.cancellation && claim.incidentDate > policy.cancellation.cancelDate) {
        throw new UnprocessableError('NOT_COVERED', 'incident is after the policy was cancelled');
      }
      const at = nowIso(ctx);
      claim.status = 'APPROVED';
      claim.approvedAmount = formatMinor(approved, claim.currency);
      claim.approvedAt = at;
      if (typeof body.notes === 'string' && body.notes.trim()) {
        claim.notes = claim.notes ? `${claim.notes}\n${body.notes.trim()}` : body.notes.trim();
      }
      const saved = await tx.claims.update(claim);
      await tx.ledger.append(
        post(
          { txnId: `${claimId}-APPROVE`, market: claim.market, currency: claim.currency, refType: 'CLAIM', refId: claimId, policyNo: claim.policyNo, postedAt: at },
          [['CLAIMS_EXPENSE', 'DR', approved], ['CLAIMS_PAYABLE', 'CR', approved]],
        ),
      );
      return saved;
    }),
  );
}

/**
 * POST /claims/{id}/payouts  body { amount? }  (defaults to the unpaid approved amount)
 * Only one payout worker may act on a claim at a time:
 *   Couchbase: collection.getAndLock(key, 15)  ->  replace(key, doc, { cas }) releases the lock
 *   MongoDB  : lease field claimed with findOneAndUpdate  ->  update clears the lease
 */
export async function initiatePayout(ctx: Ctx, claimId: string, body: Record<string, unknown>): Promise<{ claim: Claim; payout: Payout }> {
  const { repos } = ctx.store;
  const claim = await repos.claims.lockForPayout(claimId, ctx.config.payoutLockSeconds);
  let released = false;
  try {
    if (claim.status !== 'APPROVED') {
      throw new ConflictError(`claim ${claimId} is ${claim.status}, expected APPROVED`, 'INVALID_CLAIM_STATE');
    }
    const cur = claim.currency;
    const settled = claim.payouts.filter((p) => p.status === 'SETTLED').reduce((a, p) => a + toMinor(p.amount, cur), 0n);
    const remaining = toMinor(claim.approvedAmount ?? '0', cur) - settled;
    if (remaining <= 0n) throw new ConflictError(`claim ${claimId} is fully paid`, 'NOTHING_TO_PAY');
    const amount = body?.amount === undefined ? remaining : parseApiAmount(body.amount, cur);
    if (amount > remaining) throw new UnprocessableError('PAYOUT_EXCEEDS_APPROVED', `amount exceeds the unpaid approved amount ${formatMinor(remaining, cur)}`);
    const payout: Payout = {
      payoutId: payoutIdOf(claimId, claim.payouts.length + 1),
      amount: formatMinor(amount, cur),
      status: 'INITIATED',
      bankRef: null,
      initiatedAt: nowIso(ctx),
      settledAt: null,
      failedAt: null,
    };
    claim.payouts = [...claim.payouts, payout];
    claim.status = 'PAYOUT_PENDING';
    const saved = await repos.claims.update(claim); // releases the lock
    released = true;
    return { claim: saved, payout };
  } finally {
    if (!released) await repos.claims.unlock(claim).catch(() => undefined);
  }
}

/** Gateway webhook for payouts (bank transfer to the claimant). */
export async function handlePayoutEvent(ctx: Ctx, ev: GatewayEvent): Promise<{ result: string; claim: Claim }> {
  const { store } = ctx;
  const claimId = claimIdOfPayout(ev.id);
  return withConflictRetry(() =>
    store.transaction(async (tx) => {
      const claim = await tx.claims.get(claimId);
      if (!claim) throw new NotFoundError('claim', claimId);
      const payout = claim.payouts.find((p) => p.payoutId === ev.id);
      if (!payout) throw new NotFoundError('payout', ev.id);
      if (payout.status === ev.status) return { result: 'DUPLICATE', claim };
      if (payout.status !== 'INITIATED') throw new ConflictError(`payout ${ev.id} already ${payout.status}`, 'PAYOUT_FINAL');
      const cur = claim.currency;
      if (ev.status === 'SETTLED') {
        payout.status = 'SETTLED';
        payout.settledAt = ev.at;
        payout.bankRef = ev.gatewayRef;
        const settled = claim.payouts.filter((p) => p.status === 'SETTLED').reduce((a, p) => a + toMinor(p.amount, cur), 0n);
        claim.status = settled >= toMinor(claim.approvedAmount ?? '0', cur) ? 'PAID' : 'APPROVED';
        await tx.ledger.append(
          post(
            { txnId: `${payout.payoutId}-SETTLE`, market: claim.market, currency: cur, refType: 'PAYOUT', refId: payout.payoutId, policyNo: claim.policyNo, postedAt: ev.at },
            [['CLAIMS_PAYABLE', 'DR', toMinor(payout.amount, cur)], ['CASH_CLEARING', 'CR', toMinor(payout.amount, cur)]],
          ),
        );
        await tx.outbox.add({ eventId: newEventId(), type: 'PayoutSettled', market: claim.market, aggregateId: payout.payoutId, payload: { claimId, payoutId: payout.payoutId, amount: payout.amount }, createdAt: ev.at, publishedAt: null });
      } else {
        payout.status = 'FAILED';
        payout.failedAt = ev.at;
        claim.status = 'APPROVED';
      }
      const saved = await tx.claims.update(claim);
      return { result: `PAYOUT_${ev.status}`, claim: saved };
    }),
  );
}

export async function getClaim(ctx: Ctx, claimId: string): Promise<Claim> {
  const c = await ctx.store.repos.claims.get(claimId);
  if (!c) throw new NotFoundError('claim', claimId);
  return c;
}

