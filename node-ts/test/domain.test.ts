import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMinor, parseApiAmount, roundDiv, toMinor } from '../src/domain/money.ts';
import { addMonthsIso, daysBetween, parseDateValue, toIsoDate } from '../src/domain/dates.ts';
import { calcInstallments, dueDateOf, installmentAmountMinor } from '../src/domain/billing.ts';
import { advancePaidToDate, allocate } from '../src/domain/allocation.ts';
import { proRataRefundMinor } from '../src/domain/refund.ts';
import { post, unbalancedTxns } from '../src/domain/ledger.ts';
import { agingBucketOf } from '../src/domain/aging.ts';
import { matchStatement, parseStatementCsv } from '../src/domain/recon.ts';
import { editDistance, fuzzyScore } from '../src/domain/textsearch.ts';

test('money: tolerant parsing of legacy representations', () => {
  assert.equal(toMinor(153.38, 'SGD'), 15338n);
  assert.equal(toMinor('153.375', 'SGD'), 15338n); // half away from zero
  assert.equal(toMinor('-153.375', 'SGD'), -15338n);
  assert.equal(toMinor({ $numberDecimal: '1840.50' }, 'SGD'), 184050n);
  assert.equal(toMinor('1,840.5', 'SGD'), 184050n);
  assert.equal(toMinor('1.5e3', 'SGD'), 150000n);
  assert.equal(toMinor(250000, 'IDR'), 250000n);
  assert.equal(toMinor('250000.5', 'IDR'), 250001n);
  assert.equal(formatMinor(5n, 'SGD'), '0.05');
  assert.equal(formatMinor(-15338n, 'SGD'), '-153.38');
  assert.equal(formatMinor(250000n, 'IDR'), '250000');
  assert.equal(toMinor(0.1 + 0.2, 'SGD'), 30n); // float noise does not leak
});

test('money: strict API amounts', () => {
  assert.equal(parseApiAmount('153.38', 'SGD'), 15338n);
  assert.throws(() => parseApiAmount('153.385', 'SGD'), /at most 2/);
  assert.throws(() => parseApiAmount('2500.5', 'IDR'), /at most 0/);
  assert.throws(() => parseApiAmount('0', 'SGD'), /greater than zero/);
  assert.throws(() => parseApiAmount('-1', 'SGD'));
  assert.throws(() => parseApiAmount(null, 'SGD'));
});

test('money: roundDiv modes (SQL++ ROUND is half-even)', () => {
  assert.equal(roundDiv(5n, 2n, 'HALF_EVEN'), 2n);
  assert.equal(roundDiv(7n, 2n, 'HALF_EVEN'), 4n);
  assert.equal(roundDiv(5n, 2n, 'HALF_UP'), 3n);
  assert.equal(roundDiv(-5n, 2n, 'HALF_UP'), -3n);
  assert.equal(roundDiv(-5n, 2n, 'HALF_EVEN'), -2n);
  assert.equal(roundDiv(10n, 3n, 'HALF_EVEN'), 3n);
  assert.equal(roundDiv(20n, 3n, 'HALF_EVEN'), 7n);
});

test('dates: three legacy formats and month arithmetic', () => {
  assert.equal(toIsoDate('05/01/2025'), '2025-01-05');
  assert.equal(toIsoDate(1793836800000), '2026-11-05');
  assert.equal(toIsoDate(1793836800), '2026-11-05'); // epoch seconds
  assert.equal(toIsoDate('2026-11-05T03:12:00Z'), '2026-11-05');
  assert.equal(toIsoDate({ $date: '2026-11-05T00:00:00Z' }), '2026-11-05');
  assert.equal(parseDateValue(null), null);
  assert.throws(() => parseDateValue('not a date'));
  assert.equal(addMonthsIso('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonthsIso('2028-01-31', 1), '2028-02-29');
  assert.equal(daysBetween('2026-01-05', '2026-02-04'), 30);
});

test('billing: monthly schedule sums to the annual premium per policy year', () => {
  const input = { effectiveDate: '2025-01-05', billing: { frequency: 'MONTHLY' as const, method: 'CARD' as const, dueDay: 5, graceDays: 31 }, annualPremium: '1840.50', currency: 'SGD' };
  const sched = calcInstallments(input, '2026-12');
  assert.equal(sched.length, 24);
  const y1 = sched.filter((s) => s.policyYear === 1).reduce((a, s) => a + s.amountMinor, 0n);
  assert.equal(y1, 184050n);
  assert.equal(sched[0].amountMinor, 15338n);
  assert.equal(sched[11].amountMinor, 15332n);
  assert.deepEqual([sched[0].dueDate, sched[0].coverageTo, sched[0].graceEndsAt], ['2025-01-05', '2025-02-04', '2025-02-05']);
  assert.equal(calcInstallments(input, '2026-12', sched.slice(0, 20).map((s) => s.period)).length, 4);
});

test('billing: due day clamps to month end; quarterly and annual', () => {
  assert.equal(dueDateOf('2026-01-31', 31, 1, 1), '2026-02-28');
  assert.equal(dueDateOf('2026-01-31', 31, 2, 1), '2026-03-31');
  const q = calcInstallments({ effectiveDate: '2026-03-10', billing: { frequency: 'QUARTERLY', method: 'CARD', dueDay: 10, graceDays: 31 }, annualPremium: '1000.01', currency: 'SGD' }, '2027-03');
  assert.deepEqual(q.map((i) => i.period), ['2026-03', '2026-06', '2026-09', '2026-12', '2027-03']);
  assert.deepEqual(q.slice(0, 4).map((i) => i.amountMinor), [25000n, 25000n, 25000n, 25001n]);
  assert.equal(installmentAmountMinor(3600000n, 1, 1), 3600000n);
});

test('allocation: oldest first, partial, remainder to credit', () => {
  const inv = [
    { invoiceId: 'B', dueDate: '2026-02-05', coverageTo: '2026-03-04', outstandingMinor: 15338n },
    { invoiceId: 'A', dueDate: '2026-01-05', coverageTo: '2026-02-04', outstandingMinor: 5000n },
  ];
  const p = allocate(25000n, inv);
  assert.deepEqual(p.lines.map((l) => [l.invoiceId, l.amountMinor, l.fullyPaid]), [['A', 5000n, true], ['B', 15338n, true]]);
  assert.equal(p.remainderMinor, 4662n);
  const partial = allocate(6000n, inv);
  assert.deepEqual(partial.lines.map((l) => [l.invoiceId, l.amountMinor, l.fullyPaid]), [['A', 5000n, true], ['B', 1000n, false]]);
  assert.equal(advancePaidToDate(null, partial.lines), '2026-02-04');
});

test('refund: pro-rata with half-even ties and edges', () => {
  // 30-day coverage, cancel on day 15 -> 15 unused days of 30
  assert.deepEqual(proRataRefundMinor(15338n, '2026-11-05', '2026-12-04', '2026-11-19'), { refundMinor: 7669n, unusedDays: 15, totalDays: 30 });
  // tie: 15337 * 15 / 30 = 7668.5 -> half-even 7668, half-up 7669
  assert.equal(proRataRefundMinor(15337n, '2026-11-05', '2026-12-04', '2026-11-19').refundMinor, 7668n);
  assert.equal(proRataRefundMinor(15337n, '2026-11-05', '2026-12-04', '2026-11-19', 'HALF_UP').refundMinor, 7669n);
  assert.equal(proRataRefundMinor(15338n, '2026-11-05', '2026-12-04', '2026-12-04').refundMinor, 0n);
  assert.equal(proRataRefundMinor(15338n, '2026-11-05', '2026-12-04', '2026-11-04').refundMinor, 15338n);
  assert.equal(proRataRefundMinor(0n, '2026-11-05', '2026-12-04', '2026-11-19').refundMinor, 0n);
});

test('ledger: balanced postings and detection', () => {
  const ctx = { txnId: 'T1', market: 'SG' as const, currency: 'SGD' as const, refType: 'PAYMENT' as const, refId: 'P', policyNo: null, postedAt: '2026-11-19T00:00:00Z' };
  const e = post(ctx, [['CASH_CLEARING', 'DR', 200n], ['PREMIUM_RECEIVABLE', 'CR', 150n], ['POLICY_CREDIT', 'CR', 50n], ['REFUND_PAYABLE', 'CR', 0n]]);
  assert.equal(e.length, 3);
  assert.deepEqual(unbalancedTxns(e), []);
  assert.throws(() => post(ctx, [['CASH_CLEARING', 'DR', 200n], ['PREMIUM_RECEIVABLE', 'CR', 150n]]), /unbalanced/);
  assert.deepEqual(unbalancedTxns([...e, { ...e[0], entryId: 'x' }]), ['T1']);
});

test('aging buckets', () => {
  assert.deepEqual([-3, 0, 1, 30, 31, 60, 61, 90, 91].map(agingBucketOf), ['CURRENT', 'CURRENT', '1-30', '1-30', '31-60', '31-60', '61-90', '61-90', '90+']);
});

test('recon: reference first, then unique amount+date', () => {
  const lines = parseStatementCsv('lineId,valueDate,amount,direction,reference\nL1,2026-11-18,153.38,CR,gw-111\nL2,2026-11-18,99.00,CR,\nL3,2026-11-18,50.00,CR,\nL4,2026-11-19,1000.00,DR,BNK-9\nL5,2026-11-18,77.00,CR,');
  const cands = [
    { kind: 'PAYMENT' as const, id: 'P1', reference: 'GW-111', amount: '153.38', valueDate: '2026-11-17' },
    { kind: 'PAYMENT' as const, id: 'P2', reference: 'GW-222', amount: '99.00', valueDate: '2026-11-17' },
    { kind: 'PAYMENT' as const, id: 'P3', reference: null, amount: '50.00', valueDate: '2026-11-17' },
    { kind: 'PAYMENT' as const, id: 'P4', reference: null, amount: '50.00', valueDate: '2026-11-18' },
    { kind: 'PAYOUT' as const, id: 'C1-P1', reference: 'bnk-9', amount: '1000.00', valueDate: '2026-11-19' },
  ];
  const r = matchStatement(lines, cands, 'SGD');
  assert.deepEqual(r.map((x) => [x.lineId, x.status, x.matchedId, x.rule]), [
    ['L1', 'MATCHED', 'P1', 'REFERENCE'],
    ['L2', 'MATCHED', 'P2', 'AMOUNT_DATE'],
    ['L3', 'UNMATCHED', null, null], // ambiguous: two 50.00 candidates
    ['L4', 'MATCHED', 'C1-P1', 'REFERENCE'],
    ['L5', 'UNMATCHED', null, null],
  ]);
  assert.throws(() => parseStatementCsv('a,b\n1,2'), /header/);
});

test('fuzzy search helper', () => {
  assert.equal(editDistance('rahmawti', 'rahmawati'), 1);
  assert.ok(fuzzyScore('Siti Rahmawti', 'Siti Rahmawati').score > 0);
  assert.equal(fuzzyScore('Budi', 'Siti Rahmawati').score, 0);
  assert.ok(fuzzyScore('dengue', 'Admitted for dengue fever').score > 0);
});
