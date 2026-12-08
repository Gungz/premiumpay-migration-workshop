import { AGING_TOP_N } from '../../domain/aging.ts';
import { addDaysIso } from '../../domain/dates.ts';
import { fuzzinessFor, tokenize } from '../../domain/textsearch.ts';

/*
 * Aggregation pipelines that replace the legacy SQL++ and FTS queries (Lab 4 answer key).
 * Each one names the couchbase-assets/queries file it replaces. Pure functions, so the labs
 * can print them and atlas-assets/ can reuse them.
 */
type Stage = Record<string, unknown>;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** policy360.sql: ANSI JOIN + NEST + correlated subqueries -> $lookup. */
export function policy360Pipeline(policyNo: string): Stage[] {
  return [
    { $match: { _id: policyNo } },
    { $lookup: { from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer' } },
    { $lookup: { from: 'invoices', localField: '_id', foreignField: 'policyNo', as: 'invoices', pipeline: [{ $sort: { dueDate: 1, _id: 1 } }] } },
    { $lookup: { from: 'payments', localField: '_id', foreignField: 'policyNo', as: 'payments', pipeline: [{ $sort: { createdAt: -1, _id: -1 } }, { $limit: 20 }] } },
    { $lookup: { from: 'claims', localField: '_id', foreignField: 'policyNo', as: 'claims', pipeline: [{ $sort: { submittedAt: -1, _id: -1 } }] } },
    { $set: { customer: { $first: '$customer' } } },
  ];
}

/** aging.sql: CASE + window functions -> $switch + $setWindowFields. Index: { status: 1, dueDate: 1 }. */
export function agingPipeline(asOf: string): Stage[] {
  return [
    { $match: { status: { $in: ['OPEN', 'PARTIAL'] }, outstanding: { $gt: 0 } } },
    { $set: { daysPastDue: { $dateDiff: { startDate: '$dueDate', endDate: day(asOf), unit: 'day' } } } },
    {
      $set: {
        bucket: {
          $switch: {
            branches: [
              { case: { $lte: ['$daysPastDue', 0] }, then: 'CURRENT' },
              { case: { $lte: ['$daysPastDue', 30] }, then: '1-30' },
              { case: { $lte: ['$daysPastDue', 60] }, then: '31-60' },
              { case: { $lte: ['$daysPastDue', 90] }, then: '61-90' },
            ],
            default: '90+',
          },
        },
      },
    },
    {
      $setWindowFields: {
        // $documentNumber requires a sortBy with exactly one element (mongod error 5371602), so the
        // SQL++ tie-break by invoiceId is dropped: order within equal outstanding is unspecified.
        sortBy: { outstanding: -1 },
        partitionBy: '$bucket',
        output: {
          rn: { $documentNumber: {} },
          bucketCount: { $count: {}, window: { documents: ['unbounded', 'unbounded'] } },
          bucketTotal: { $sum: '$outstanding', window: { documents: ['unbounded', 'unbounded'] } },
        },
      },
    },
    { $match: { rn: { $lte: AGING_TOP_N } } }, // filtering a window result needs no extra query level here
    { $project: { _id: 0, bucket: 1, rn: 1, bucketCount: 1, bucketTotal: 1, invoiceId: '$_id', policyNo: 1, outstanding: 1, daysPastDue: { $max: ['$daysPastDue', 0] } } },
    { $sort: { bucket: 1, rn: 1 } },
  ];
}

/** collections.sql: LEFT UNNEST + GROUP BY -> $unwind (preserveNull) + $group. Index: { status: 1, settledAt: 1, method: 1 }. */
export function collectionsPipeline(from: string, to: string): Stage[] {
  return [
    { $match: { status: 'SETTLED', settledAt: { $gte: day(from), $lt: day(addDaysIso(to, 1)) } } },
    { $unwind: { path: '$allocations', preserveNullAndEmptyArrays: true } },
    {
      $group: {
        _id: { day: { $dateToString: { date: '$settledAt', format: '%Y-%m-%d' } }, market: '$market', method: '$method' },
        paymentIds: { $addToSet: '$_id' },
        allocated: { $sum: { $ifNull: ['$allocations.amount', 0] } },
        invoicesPaid: { $sum: { $cond: [{ $eq: ['$allocations.fullyPaid', true] }, 1, 0] } },
      },
    },
    { $project: { _id: 0, day: '$_id.day', market: '$_id.market', method: '$_id.method', payments: { $size: '$paymentIds' }, allocated: 1, invoicesPaid: 1 } },
    { $sort: { day: 1, market: 1, method: 1 } },
  ];
}

/** recon-candidates.sql: UNION ALL of payments and UNNESTed payouts -> $unionWith. */
export function reconCandidatesPipeline(fromDate: string, toDate: string): Stage[] {
  const range = { $gte: day(fromDate), $lt: day(addDaysIso(toDate, 1)) };
  const valueDate = (f: string) => ({ $dateToString: { date: f, format: '%Y-%m-%d' } });
  return [
    { $match: { status: 'SETTLED', settledAt: range } },
    { $project: { _id: 0, kind: 'PAYMENT', id: '$_id', reference: '$gatewayRef', amount: 1, valueDate: valueDate('$settledAt') } },
    {
      $unionWith: {
        coll: 'claims',
        pipeline: [
          { $match: { payouts: { $elemMatch: { status: 'SETTLED', settledAt: range } } } },
          { $unwind: '$payouts' },
          { $match: { 'payouts.status': 'SETTLED', 'payouts.settledAt': range } },
          { $project: { _id: 0, kind: 'PAYOUT', id: '$payouts.payoutId', reference: '$payouts.bankRef', amount: '$payouts.amount', valueDate: valueDate('$payouts.settledAt') } },
        ],
      },
    },
    { $sort: { kind: 1, valueDate: 1, id: 1 } },
  ];
}

/**
 * Couchbase FTS match query (fuzziness 1, AND between terms) -> Atlas Search compound.must of
 * one `text` clause per term. Terms shorter than 4 characters are exact, like the reference model.
 */
export function searchStage(index: string, q: string, path: string[], highlightPath?: string): Stage {
  const must = tokenize(q).map((t) => ({
    text: { query: t, path, ...(fuzzinessFor(t) > 0 ? { fuzzy: { maxEdits: fuzzinessFor(t), prefixLength: 1 } } : {}) },
  }));
  return { $search: { index, compound: { must }, ...(highlightPath ? { highlight: { path: highlightPath } } : {}) } };
}

/** Atlas Search highlights ({ texts: [{ value, type: 'hit' | 'text' }] }) -> "…text <mark>hit</mark> text…" like FTS fragments. */
export function highlightsToFragments(h: unknown, maxFragments = 2): string[] {
  if (!Array.isArray(h)) return [];
  return h
    .slice(0, maxFragments)
    .map((x: { texts?: Array<{ value: string; type: string }> }) => (x.texts ?? []).map((t) => (t.type === 'hit' ? `<mark>${t.value}</mark>` : t.value)).join(''));
}
