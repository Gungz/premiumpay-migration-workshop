/*
 * PremiumPay JavaScript UDF library (Couchbase Server 8.0 / Capella).
 * Library name: premiumpay_lib, scoped to premiumpay.sg and premiumpay.id.
 * Deployed by couchbase-assets/udf/deploy-udfs.sh (POST /evaluator/v1/libraries/premiumpay_lib?bucket=premiumpay&scope=<sg|id>)
 *
 * This is the LEGACY server-side logic the workshop migrates (Lab 5). The target design
 * re-implements it as domain services (node-ts/src/domain/billing.ts, allocation.ts),
 * NOT as MongoDB $function (server-side JS is deprecated in MongoDB 8.0).
 *
 * Money is handled as integer minor units (SGD cents, IDR rupiah) in JS numbers.
 * Dates are 'yyyy-mm-dd' strings computed in UTC.
 */

function pp_pad(n, w) {
  var s = String(n);
  while (s.length < w) s = '0' + s;
  return s;
}

function pp_daysInMonth(y, m0) {
  return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
}

function pp_iso(d) {
  return d.getUTCFullYear() + '-' + pp_pad(d.getUTCMonth() + 1, 2) + '-' + pp_pad(d.getUTCDate(), 2);
}

function pp_addDays(iso, n) {
  var t = Date.UTC(Number(iso.substr(0, 4)), Number(iso.substr(5, 2)) - 1, Number(iso.substr(8, 2)));
  return pp_iso(new Date(t + n * 86400000));
}

function pp_periodIndex(p) {
  return Number(p.substr(0, 4)) * 12 + Number(p.substr(5, 2)) - 1;
}

function pp_dueDate(effectiveDate, dueDay, k, months) {
  var idx = pp_periodIndex(effectiveDate.substr(0, 7)) + k * months;
  var y = Math.floor(idx / 12);
  var m0 = idx % 12;
  var day = Math.min(dueDay, pp_daysInMonth(y, m0));
  return y + '-' + pp_pad(m0 + 1, 2) + '-' + pp_pad(day, 2);
}

/** Integer division rounded half up (inputs are non-negative integers). */
function pp_divHalfUp(a, b) {
  return Math.floor((2 * a + b) / (2 * b));
}

/*
 * calcInstallments(args) -> array of installments not yet invoiced, up to throughPeriod.
 * args: { effectiveDate, frequency, dueDay, graceDays, annualPremiumMinor, throughPeriod, existingPeriods[] }
 * SQL++:  CREATE FUNCTION calcInstallments(args) LANGUAGE JAVASCRIPT AS "calcInstallments" AT "premiumpay/sg/premiumpay_lib";
 */
function calcInstallments(args) {
  var monthsBy = { MONTHLY: 1, QUARTERLY: 3, ANNUAL: 12 };
  var months = monthsBy[args.frequency];
  if (!months) throw new Error('unsupported frequency ' + args.frequency);
  var perYear = 12 / months;
  var annual = Number(args.annualPremiumMinor);
  var regular = pp_divHalfUp(annual, perYear);
  var through = pp_periodIndex(args.throughPeriod);
  var existing = {};
  (args.existingPeriods || []).forEach(function (p) { existing[p] = true; });
  var out = [];
  for (var k = 0; k < 1200; k++) {
    var due = pp_dueDate(args.effectiveDate, args.dueDay, k, months);
    var period = due.substr(0, 7);
    if (pp_periodIndex(period) > through) break;
    if (existing[period]) continue;
    var next = pp_dueDate(args.effectiveDate, args.dueDay, k + 1, months);
    var no = (k % perYear) + 1;
    out.push({
      k: k,
      period: period,
      installmentNo: no,
      policyYear: Math.floor(k / perYear) + 1,
      dueDate: due,
      graceEndsAt: pp_addDays(due, args.graceDays),
      coverageFrom: due,
      coverageTo: pp_addDays(next, -1),
      amountMinor: no === perYear ? annual - regular * (perYear - 1) : regular
    });
  }
  return out;
}

/** Minor units from a legacy amount stored as a JSON number or decimal string. */
function pp_minor(v, digits) {
  var n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v);
  var f = Math.pow(10, digits);
  var s = Math.abs(n) * f;
  var r = Math.floor(s + 0.5 + 1e-9);
  return n < 0 ? -r : r;
}

/*
 * allocatePayment(policyNo, amountMinor) -> allocation plan (oldest invoice first).
 * Embedded SQL++ reads the open invoices; the plan is applied by the app in a transaction
 * that re-checks every invoice (see services/payments.ts verifyUdfPlan).
 * SQL++:  CREATE FUNCTION allocatePayment(policyNo, amountMinor) LANGUAGE JAVASCRIPT AS "allocatePayment" AT "premiumpay/sg/premiumpay_lib";
 */
function allocatePayment(policyNo, amountMinor) {
  var scope = policyNo.substr(0, 2).toLowerCase();
  var digits = scope === 'id' ? 0 : 2;
  var stmt =
    'SELECT META(i).id AS k, i.invoiceId, i.dueDate, i.coverageTo, i.outstanding ' +
    'FROM `premiumpay`.`' + scope + '`.`invoices` AS i ' +
    "WHERE i.type = 'invoice' AND i.policyNo = $1 AND i.status IN ['OPEN', 'PARTIAL'] " +
    'ORDER BY i.dueDate, i.invoiceId';
  var q = N1QL(stmt, [policyNo]);
  var open = [];
  for (const row of q) open.push(row);
  q.close();
  var remaining = Number(amountMinor);
  var lines = [];
  var seen = [];
  for (var j = 0; j < open.length; j++) {
    var inv = open[j];
    var outstanding = pp_minor(inv.outstanding, digits);
    if (outstanding <= 0) continue;
    seen.push(inv.invoiceId);
    if (remaining <= 0) continue;
    var take = Math.min(remaining, outstanding);
    lines.push({ invoiceId: inv.invoiceId, amountMinor: take, outstandingBeforeMinor: outstanding, fullyPaid: take === outstanding, coverageTo: inv.coverageTo });
    remaining -= take;
  }
  return { lines: lines, remainderMinor: remaining, seen: seen };
}
