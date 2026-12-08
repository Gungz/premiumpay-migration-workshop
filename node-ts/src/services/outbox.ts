import { MARKETS, type Market } from '../domain/markets.ts';
import { type Ctx, nowIso } from './context.ts';

/*
 * Outbox relay. On Atlas this is a Database Trigger on `outbox` inserts
 * (atlas-assets/triggers/outboxRelay.js). This in-process version exists for the
 * memory backend, local runs, and the Java-track change-stream discussion.
 * Delivery is at least once; consumers dedupe on eventId.
 */
export async function relayOutbox(ctx: Ctx, limit = 100): Promise<{ published: number }> {
  let published = 0;
  for (const m of Object.keys(MARKETS) as Market[]) {
    for (const e of await ctx.store.repos.outbox.listUnpublished(m, limit)) {
      await ctx.notifier.notify(e);
      await ctx.store.repos.outbox.markPublished(e.eventId, m, nowIso(ctx));
      published++;
    }
  }
  return { published };
}
