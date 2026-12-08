import { ValidationError } from '../errors.ts';
import { generateInvoices } from '../services/billing.ts';
import { approveClaim, getClaim, initiatePayout } from '../services/claims.ts';
import { type Ctx, publicView } from '../services/context.ts';
import { relayOutbox } from '../services/outbox.ts';
import { createPayment, getPayment, handleGatewayEvent } from '../services/payments.ts';
import { cancelPolicy, getPolicy, runLapseSweep } from '../services/policies.ts';
import { getReconRun, runReconciliation } from '../services/recon.ts';
import { aging, collections, policy360, searchClaims, searchCustomers } from '../services/reports.ts';
import { loadFixtures } from '../services/fixtures.ts';
import { unbalancedTxns } from '../domain/ledger.ts';
import { Router, type Res } from './router.ts';

const ok = (body: unknown, status = 200, headers?: Record<string, string>): Res => ({ status, body: publicView(body), headers });

export function buildRouter(ctx: Ctx, opts: { admin: boolean }): Router {
  const r = new Router();
  r.add('GET', '/health', async () => ok({ status: 'UP', backend: ctx.store.name, settlementMode: ctx.store.settlementMode, serverLogic: !!ctx.store.serverLogic }));

  // Policies and billing
  r.add('GET', '/policies/:id', async (q) => ok(await getPolicy(ctx, q.params.id)));
  r.add('POST', '/policies/:id/invoices:generate', async (q) => {
    const out = await generateInvoices(ctx, q.params.id, q.body);
    return ok(out, out.created.length ? 201 : 200);
  });
  r.add('POST', '/policies/:id/cancel', async (q) => ok(await cancelPolicy(ctx, q.params.id, q.body)));
  r.add('GET', '/policies/:id/360', async (q) => ok(await policy360(ctx, q.params.id)));
  r.add('GET', '/policies/:id/ledger', async (q) => {
    const entries = await ctx.store.repos.ledger.listByPolicy(q.params.id);
    return ok({ policyNo: q.params.id, entries, unbalancedTxns: unbalancedTxns(entries) });
  });

  // Payments
  r.add('POST', '/payments', async (q) => {
    const key = q.headers['idempotency-key'];
    const out = await createPayment(ctx, q.body, Array.isArray(key) ? key[0] : key);
    return ok(out.replayed ? { payment: out.payment } : { payment: out.payment, checkoutUrl: out.checkoutUrl }, out.replayed ? 200 : 201, out.replayed ? { 'idempotent-replayed': 'true' } : undefined);
  });
  r.add('GET', '/payments/:id', async (q) => ok(await getPayment(ctx, q.params.id)));
  r.add('POST', '/webhooks/gateway', async (q) => ok(await handleGatewayEvent(ctx, q.body)));

  // Claims
  r.add('GET', '/claims/:id', async (q) => ok(await getClaim(ctx, q.params.id)));
  r.add('POST', '/claims/:id/approve', async (q) => ok(await approveClaim(ctx, q.params.id, q.body)));
  r.add('POST', '/claims/:id/payouts', async (q) => ok(await initiatePayout(ctx, q.params.id, q.body), 201));

  // Reconciliation
  r.add('POST', '/reconciliation/runs', async (q) => ok(await runReconciliation(ctx, q.body), 201));
  r.add('GET', '/reconciliation/runs/:id', async (q) => ok(await getReconRun(ctx, q.params.id)));

  // Reporting and search
  r.add('GET', '/reports/aging', async (q) => ok(await aging(ctx, q.query)));
  r.add('GET', '/reports/collections', async (q) => ok(await collections(ctx, q.query)));
  r.add('GET', '/search/customers', async (q) => ok(await searchCustomers(ctx, q.query)));
  r.add('GET', '/search/claims', async (q) => ok(await searchClaims(ctx, q.query)));

  // Jobs: what Eventing timers / Atlas Scheduled Triggers call. Also used by the contract tests.
  r.add('POST', '/admin/jobs/lapse-sweep', async (q) => ok(await runLapseSweep(ctx, q.body)));
  r.add('POST', '/admin/jobs/outbox-relay', async () => ok(await relayOutbox(ctx)));

  if (opts.admin) {
    r.add('POST', '/admin/fixtures', async (q) => {
      if (!q.body || typeof q.body !== 'object') throw new ValidationError('fixtures body required');
      return ok(await loadFixtures(ctx, q.body), 201);
    });
  }
  return r;
}
