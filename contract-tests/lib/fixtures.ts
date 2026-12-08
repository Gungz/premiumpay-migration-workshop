import assert from 'node:assert/strict';
import { call, ids, monthsAgo, thisPeriod } from './api.ts';

/** One SG customer, a monthly policy effective `monthsBack` (default 3) months ago, one claim. */
export async function seed(opts: { graceDays?: number; monthsBack?: number } = {}) {
  const k = ids('SG');
  const fx = await call('POST', '/admin/fixtures', {
    customers: [{ customerId: k.customerId, fullName: `Contract Tester ${k.n}`, email: `ct${k.n}@example.sg`, city: 'Singapore' }],
    policies: [
      { policyNo: k.policyNo, customerId: k.customerId, annualPremium: '1840.50', effectiveDate: monthsAgo(opts.monthsBack ?? 3), billing: { frequency: 'MONTHLY', method: 'CARD', dueDay: 5, graceDays: opts.graceDays ?? 31 } },
    ],
    claims: [{ claimId: k.claimId, policyNo: k.policyNo, claimedAmount: '5200.00', incidentDate: monthsAgo(1, 12), type: 'HOSPITALISATION', notes: `Admitted for leptospirosis${k.n} treatment, 3 nights ward stay` }],
  });
  assert.equal(fx.status, 201, JSON.stringify(fx.body));
  const gen = await call('POST', `/policies/${k.policyNo}/invoices:generate`, { throughPeriod: thisPeriod() });
  assert.equal(gen.status, 201, JSON.stringify(gen.body));
  return { ...k, invoices: gen.body.created as Array<{ invoiceId: string; amount: string; dueDate: string }>, outstanding: gen.body.outstanding as string };
}

export async function payAndSettle(policyNo: string, amount: string, key: string, gatewayRef = `GW-${key}`) {
  const p = await call('POST', '/payments', { policyNo, amount, method: 'CARD' }, { 'idempotency-key': key });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const s = await call('POST', '/webhooks/gateway', { type: 'PAYMENT', id: p.body.payment.paymentId, status: 'SETTLED', gatewayRef, at: new Date().toISOString() });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  return s.body.payment as { paymentId: string; allocations: Array<{ invoiceId: string; amount: string }>; status: string };
}
