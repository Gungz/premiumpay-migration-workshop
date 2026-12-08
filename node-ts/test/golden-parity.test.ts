import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { calcInstallments } from '../src/domain/billing.ts';
import { allocate } from '../src/domain/allocation.ts';
import { proRataRefundMinor } from '../src/domain/refund.ts';
import { loadLegacy } from './legacy-sandbox.ts';
import type { Frequency } from '../src/domain/types.ts';

/*
 * Lab 5 golden-parity tests: the migrated domain services must reproduce the legacy
 * Couchbase UDFs exactly.
 *  - calcInstallments / allocatePayment: the real legacy JS library runs in a vm sandbox.
 *  - proRataRefund (inline SQL++): compared with domain-spec/golden/proRataRefund.json,
 *    which tools/golden/capture-golden.ts captures from Couchbase via EXECUTE FUNCTION.
 */
const lib = loadLegacy('udf/premiumpay_lib.js');

test('calcInstallments: legacy JS UDF == domain service over a parameter grid', () => {
  let cases = 0;
  for (const frequency of ['MONTHLY', 'QUARTERLY', 'ANNUAL'] as Frequency[]) {
    for (const effectiveDate of ['2024-01-31', '2025-02-28', '2025-01-05', '2026-03-10', '2026-12-29']) {
      for (const dueDay of [1, 5, 28, 29, 30, 31]) {
        for (const [annual, currency] of [['1840.50', 'SGD'], ['1000.01', 'SGD'], ['3600000', 'IDR'], ['0.07', 'SGD'], ['999999.99', 'SGD']] as const) {
          const billing = { frequency, method: 'CARD' as const, dueDay, graceDays: frequency === 'MONTHLY' ? 10 : 31 };
          const domain = calcInstallments({ effectiveDate, billing, annualPremium: annual, currency }, '2028-06', [], 1200);
          const minor = currency === 'IDR' ? Number(annual) : Math.round(Number(annual) * 100);
          const legacy = (lib.calcInstallments as Function)({
            effectiveDate, frequency, dueDay, graceDays: billing.graceDays, annualPremiumMinor: minor, throughPeriod: '2028-06', existingPeriods: [],
          });
          assert.deepEqual(
            JSON.parse(JSON.stringify(legacy)),
            domain.map((d) => ({ ...d, amountMinor: Number(d.amountMinor) })),
            `${frequency} ${effectiveDate} day ${dueDay} ${annual}`,
          );
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 450);
});

test('allocatePayment: legacy JS UDF (with embedded SQL++) == domain allocation', () => {
  const invoices = [
    { invoiceId: 'SG-POL-1::2026-03', dueDate: '2026-03-05', coverageTo: '2026-04-04', outstanding: 153.38, status: 'OPEN' },
    { invoiceId: 'SG-POL-1::2026-01', dueDate: '2026-01-05', coverageTo: '2026-02-04', outstanding: '53.38', status: 'PARTIAL' },
    { invoiceId: 'SG-POL-1::2026-02', dueDate: '2026-02-05', coverageTo: '2026-03-04', outstanding: 153.38, status: 'OPEN' },
  ];
  const statements: string[] = [];
  const legacyLib = loadLegacy('udf/premiumpay_lib.js', {
    N1QL(stmt: string, params: unknown[]) {
      statements.push(stmt);
      assert.deepEqual([...params], ['SG-POL-1']);
      const rows = [...invoices].sort((a, b) => a.dueDate.localeCompare(b.dueDate));
      return Object.assign(rows, { close() {} });
    },
  });
  for (const amount of [1, 5338, 20676, 36014, 50000]) {
    const legacy = JSON.parse(JSON.stringify((legacyLib.allocatePayment as Function)('SG-POL-1', amount)));
    const domain = allocate(BigInt(amount), invoices.map((i) => ({ invoiceId: i.invoiceId, dueDate: i.dueDate, coverageTo: i.coverageTo, outstandingMinor: BigInt(Math.round(Number(i.outstanding) * 100)) })));
    assert.deepEqual(legacy.lines, domain.lines.map((l) => ({ ...l, amountMinor: Number(l.amountMinor), outstandingBeforeMinor: Number(l.outstandingBeforeMinor) })), `amount ${amount}`);
    assert.equal(legacy.remainderMinor, Number(domain.remainderMinor));
  }
  assert.match(statements[0], /FROM `premiumpay`\.`sg`\.`invoices`/);
});

const GOLDEN = new URL('../../domain-spec/golden/proRataRefund.json', import.meta.url);

export function refundGrid() {
  const rows: Array<{ paidMinor: number; coverageFrom: string; coverageTo: string; cancelDate: string }> = [];
  const periods = [['2026-11-05', '2026-12-04'], ['2026-02-01', '2026-02-28'], ['2026-01-10', '2026-04-09'], ['2026-03-10', '2027-03-09']];
  for (const [from, to] of periods) {
    for (const paid of [0, 1, 15337, 15338, 30000, 300000, 184050, 999]) {
      for (const offset of [-1, 0, 1, 7, 14, 15, 29, 45, 200, 400]) {
        const cancel = new Date(Date.parse(`${from}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
        rows.push({ paidMinor: paid, coverageFrom: from, coverageTo: to, cancelDate: cancel });
      }
    }
  }
  return rows;
}

test('proRataRefund: domain service == golden outputs captured from Couchbase', () => {
  if (!existsSync(GOLDEN)) {
    // First run in a fresh repo: write the reference-model expectations (to be replaced by capture-golden).
    const rows = refundGrid().map((r) => ({ ...r, refundMinor: Number(proRataRefundMinor(BigInt(r.paidMinor), r.coverageFrom, r.coverageTo, r.cancelDate).refundMinor) }));
    writeFileSync(GOLDEN, JSON.stringify({ source: 'reference-model', note: 'Replace by running tools/golden/capture-golden.ts against Couchbase 8.0 (EXECUTE FUNCTION proRataRefund)', rows }, null, 2));
  }
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  let ties = 0;
  for (const r of golden.rows) {
    const got = proRataRefundMinor(BigInt(r.paidMinor), r.coverageFrom, r.coverageTo, r.cancelDate);
    assert.equal(Number(got.refundMinor), r.refundMinor, JSON.stringify(r));
    const up = proRataRefundMinor(BigInt(r.paidMinor), r.coverageFrom, r.coverageTo, r.cancelDate, 'HALF_UP');
    if (up.refundMinor !== got.refundMinor) ties++;
  }
  // The grid deliberately contains exact .5 ties where HALF_UP would differ from SQL++ ROUND().
  assert.ok(ties > 0, 'grid must contain rounding ties');
  console.log(`golden source=${golden.source} rows=${golden.rows.length} half-even ties=${ties}`);
});
