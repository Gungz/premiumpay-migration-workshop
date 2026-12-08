import { ValidationError } from '../errors.ts';
import { validateBilling } from '../domain/billing.ts';
import { toIsoDate } from '../domain/dates.ts';
import { currencyOf, marketOf } from '../domain/markets.ts';
import { formatMinor, normalizeAmount } from '../domain/money.ts';
import type { Claim, Customer, Policy } from '../domain/types.ts';
import { type Ctx, nowIso } from './context.ts';

/*
 * POST /admin/fixtures  (ADMIN_ENABLED=true only)
 * Loads customers, policies and claims through the repositories, so it works on every
 * backend. The contract tests use it; bulk data comes from the data generator instead.
 */
export async function loadFixtures(ctx: Ctx, body: Record<string, unknown>): Promise<{ customers: number; policies: number; claims: number }> {
  const { repos } = ctx.store;
  const at = nowIso(ctx);
  const customers = (body.customers as Partial<Customer>[] | undefined) ?? [];
  const policies = (body.policies as Partial<Policy>[] | undefined) ?? [];
  const claims = (body.claims as Partial<Claim>[] | undefined) ?? [];

  for (const c of customers) {
    if (!c.customerId || !c.fullName) throw new ValidationError('customer needs customerId and fullName');
    const market = marketOf(c.customerId);
    await repos.customers.insert({
      customerId: c.customerId, market, fullName: c.fullName, email: c.email ?? null, phone: c.phone ?? null,
      dob: c.dob ?? null, nationalIdMasked: c.nationalIdMasked ?? null, city: c.city ?? null, createdAt: c.createdAt ?? at, lastPaymentAt: null,
    });
  }
  for (const p of policies) {
    if (!p.policyNo || !p.customerId || !p.annualPremium || !p.billing || !p.effectiveDate) {
      throw new ValidationError('policy needs policyNo, customerId, annualPremium, billing, effectiveDate');
    }
    const market = marketOf(p.policyNo);
    const currency = currencyOf(market);
    validateBilling(p.billing);
    await repos.policies.insert({
      policyNo: p.policyNo, market, customerId: p.customerId, product: p.product ?? 'TERM_LIFE_20', status: 'IN_FORCE', currency,
      annualPremium: normalizeAmount(p.annualPremium, currency), billing: p.billing, effectiveDate: toIsoDate(p.effectiveDate)!,
      paidToDate: null, outstanding: formatMinor(0n, currency), credit: formatMinor(0n, currency), recentPayments: [], paymentCount: 0,
      collections: { failedAttempts: 0, lastFailureAt: null, lastFailureReason: null },
      createdAt: at, lapsedAt: null, reinstatedAt: null, cancelledAt: null, cancellation: null,
    });
  }
  for (const c of claims) {
    if (!c.claimId || !c.policyNo || !c.claimedAmount || !c.incidentDate) throw new ValidationError('claim needs claimId, policyNo, claimedAmount, incidentDate');
    const market = marketOf(c.claimId);
    const currency = currencyOf(market);
    const policy = await repos.policies.get(c.policyNo);
    await repos.claims.insert({
      claimId: c.claimId, market, policyNo: c.policyNo, customerId: policy?.customerId ?? c.customerId ?? '', type: c.type ?? 'HOSPITALISATION',
      status: 'SUBMITTED', claimedAmount: normalizeAmount(c.claimedAmount, currency), approvedAmount: null, currency,
      notes: c.notes ?? null, incidentDate: toIsoDate(c.incidentDate)!, submittedAt: c.submittedAt ?? at, approvedAt: null, payouts: [],
    });
  }
  return { customers: customers.length, policies: policies.length, claims: claims.length };
}
