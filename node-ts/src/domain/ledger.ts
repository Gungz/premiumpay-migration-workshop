import type { Market, Currency } from './markets.ts';
import { formatMinor, toMinor } from './money.ts';
import type { LedgerAccount, LedgerEntry, LedgerRefType } from './types.ts';

/*
 * Double-entry postings. Every money movement is one txnId whose DR and CR lines balance.
 *
 *   invoice issued      DR PREMIUM_RECEIVABLE   CR UNEARNED_PREMIUM
 *   payment settled     DR CASH_CLEARING        CR PREMIUM_RECEIVABLE (allocated) / CR POLICY_CREDIT (excess)
 *   credit applied      DR POLICY_CREDIT        CR PREMIUM_RECEIVABLE
 *   invoice voided      DR UNEARNED_PREMIUM     CR PREMIUM_RECEIVABLE
 *   refund on cancel    DR UNEARNED_PREMIUM / DR POLICY_CREDIT   CR REFUND_PAYABLE
 *   claim approved      DR CLAIMS_EXPENSE       CR CLAIMS_PAYABLE
 *   payout settled      DR CLAIMS_PAYABLE       CR CASH_CLEARING
 */
export type PostingLine = [LedgerAccount, 'DR' | 'CR', bigint];

export interface PostingContext {
  txnId: string;
  market: Market;
  currency: Currency;
  refType: LedgerRefType;
  refId: string;
  policyNo: string | null;
  postedAt: string;
}

export function post(ctx: PostingContext, lines: PostingLine[]): LedgerEntry[] {
  const kept = lines.filter(([, , amt]) => amt !== 0n);
  let dr = 0n;
  let cr = 0n;
  for (const [, side, amt] of kept) {
    if (amt < 0n) throw new Error('posting amounts must be positive');
    if (side === 'DR') dr += amt;
    else cr += amt;
  }
  if (dr !== cr) throw new Error(`unbalanced posting ${ctx.txnId}: DR ${dr} != CR ${cr}`);
  return kept.map(([account, side, amt], i) => ({
    entryId: `${ctx.txnId}-${i + 1}`,
    txnId: ctx.txnId,
    market: ctx.market,
    account,
    side,
    amount: formatMinor(amt, ctx.currency),
    currency: ctx.currency,
    refType: ctx.refType,
    refId: ctx.refId,
    policyNo: ctx.policyNo,
    postedAt: ctx.postedAt,
  }));
}

/** Returns txnIds whose entries do not balance (per currency). Used by tests and the migration validator. */
export function unbalancedTxns(entries: LedgerEntry[]): string[] {
  const net = new Map<string, bigint>();
  for (const e of entries) {
    const k = `${e.txnId}|${e.currency}`;
    const v = toMinor(e.amount, e.currency);
    net.set(k, (net.get(k) ?? 0n) + (e.side === 'DR' ? v : -v));
  }
  return [...net.entries()].filter(([, v]) => v !== 0n).map(([k]) => k.split('|')[0]);
}
