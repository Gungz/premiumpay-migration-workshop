import { NotFoundError, ValidationError } from '../errors.ts';
import { daysBetween, toIsoDate } from '../domain/dates.ts';
import { isMarket, requireMarket } from '../domain/markets.ts';
import type { AgingReport, ClaimHit, CollectionsRow, CustomerHit, Policy360 } from '../domain/types.ts';
import { type Ctx, todayOf } from './context.ts';

export async function policy360(ctx: Ctx, policyNo: string): Promise<Policy360> {
  const v = await ctx.store.read.policy360(policyNo);
  if (!v) throw new NotFoundError('policy', policyNo);
  return v;
}

export async function aging(ctx: Ctx, q: Record<string, string | undefined>): Promise<AgingReport> {
  const market = requireMarket(q.market);
  const asOf = toIsoDate(q.asOf ?? todayOf(ctx));
  if (!asOf) throw new ValidationError('asOf must be a date');
  return ctx.store.read.aging(market, asOf);
}

export async function collections(ctx: Ctx, q: Record<string, string | undefined>): Promise<{ from: string; to: string; rows: CollectionsRow[] }> {
  const from = toIsoDate(q.from);
  const to = toIsoDate(q.to);
  if (!from || !to) throw new ValidationError('from and to are required (yyyy-mm-dd)');
  if (to < from) throw new ValidationError('to must not be before from');
  if (daysBetween(from, to) > 92) throw new ValidationError('range may be at most 92 days');
  const market = q.market ? requireMarket(q.market) : undefined;
  return { from, to, rows: await ctx.store.read.collections(from, to, market) };
}

function searchArgs(q: Record<string, string | undefined>) {
  const text = (q.q ?? '').trim();
  if (text.length < 2) throw new ValidationError('q must be at least 2 characters');
  if (q.market && !isMarket(q.market.toUpperCase())) throw new ValidationError('market must be SG or ID');
  const limit = Math.min(Math.max(Number(q.limit ?? 10) || 10, 1), 50);
  return { text, market: q.market ? requireMarket(q.market) : undefined, limit };
}

export async function searchCustomers(ctx: Ctx, q: Record<string, string | undefined>): Promise<{ hits: CustomerHit[] }> {
  const a = searchArgs(q);
  return { hits: await ctx.store.read.searchCustomers(a.text, a.market, a.limit) };
}

export async function searchClaims(ctx: Ctx, q: Record<string, string | undefined>): Promise<{ hits: ClaimHit[] }> {
  const a = searchArgs(q);
  return { hits: await ctx.store.read.searchClaims(a.text, a.market, a.limit) };
}
