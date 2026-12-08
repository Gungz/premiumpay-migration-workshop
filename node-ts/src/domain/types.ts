import type { Market, Currency } from './markets.ts';

export type Frequency = 'MONTHLY' | 'QUARTERLY' | 'ANNUAL';
export type PaymentMethod = 'CARD' | 'BANK_TRANSFER' | 'VIRTUAL_ACCOUNT' | 'QR';
export type PolicyStatus = 'IN_FORCE' | 'LAPSED' | 'CANCELLED';
export type InvoiceStatus = 'OPEN' | 'PARTIAL' | 'PAID' | 'VOID';
export type PaymentStatus = 'PENDING' | 'SETTLED' | 'FAILED';
export type ClaimStatus = 'SUBMITTED' | 'APPROVED' | 'PAYOUT_PENDING' | 'PAID' | 'REJECTED';
export type PayoutStatus = 'INITIATED' | 'SETTLED' | 'FAILED';

/*
 * Canonical (API) shapes shared by every backend.
 *   money       -> decimal string in the market currency ("153.38", IDR "250000")
 *   dates       -> ISO yyyy-mm-dd
 *   timestamps  -> ISO date-time (UTC)
 *
 * `_rev` is an opaque optimistic-concurrency token owned by the adapter:
 *   memory   -> in-process revision number
 *   couchbase-> CAS (or the TransactionGetResult inside a transaction)
 *   mongodb  -> the document's `version` field
 * Services never read or write it; they hand back the entity they loaded.
 * Fields starting with "_" are stripped from API responses.
 */
export interface Versioned {
  _rev?: unknown;
}

export interface Customer extends Versioned {
  customerId: string;
  market: Market;
  fullName: string;
  /** Missing (never captured) and null (explicitly cleared) are different states in the legacy data. */
  email?: string | null;
  phone: string | null;
  dob: string | null;
  nationalIdMasked: string | null;
  city: string | null;
  createdAt: string;
  /** Denormalised. Legacy: maintained asynchronously by Eventing. Target: inside the settlement transaction. */
  lastPaymentAt: string | null;
}

export interface Billing {
  frequency: Frequency;
  method: PaymentMethod;
  dueDay: number;
  graceDays: number;
}

export interface RecentPayment {
  paymentId: string;
  amount: string;
  at: string;
}

export interface CollectionsInfo {
  failedAttempts: number;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
}

export interface Cancellation {
  cancelDate: string;
  reason: string | null;
  refundAmount: string;
}

export interface Policy extends Versioned {
  policyNo: string;
  market: Market;
  customerId: string;
  product: string;
  status: PolicyStatus;
  currency: Currency;
  annualPremium: string;
  billing: Billing;
  effectiveDate: string;
  /** Coverage is paid up to and including this date. */
  paidToDate: string | null;
  outstanding: string;
  credit: string;
  /** Bounded to the 5 most recent settled payments. */
  recentPayments: RecentPayment[];
  paymentCount: number;
  collections: CollectionsInfo;
  createdAt: string;
  lapsedAt: string | null;
  reinstatedAt: string | null;
  cancelledAt: string | null;
  cancellation: Cancellation | null;
}

export interface Invoice extends Versioned {
  /** `${policyNo}::${period}`; Couchbase key is `inv::${invoiceId}`. */
  invoiceId: string;
  invoiceNumber: string;
  policyNo: string;
  market: Market;
  period: string;
  installmentNo: number;
  policyYear: number;
  dueDate: string;
  graceEndsAt: string;
  coverageFrom: string;
  coverageTo: string;
  amount: string;
  paid: string;
  outstanding: string;
  status: InvoiceStatus;
  currency: Currency;
}

export interface PaymentAllocation {
  invoiceId: string;
  amount: string;
  fullyPaid: boolean;
  coverageTo: string;
}

export interface Payment extends Versioned {
  paymentId: string;
  market: Market;
  policyNo: string;
  customerId: string;
  amount: string;
  currency: Currency;
  method: PaymentMethod;
  status: PaymentStatus;
  idempotencyKey: string | null;
  sessionId: string | null;
  gatewayRef: string | null;
  createdAt: string;
  settledAt: string | null;
  failedAt: string | null;
  failureReason: string | null;
  allocations: PaymentAllocation[];
  credit: string;
}

export interface Payout {
  payoutId: string;
  amount: string;
  status: PayoutStatus;
  bankRef: string | null;
  initiatedAt: string;
  settledAt: string | null;
  failedAt: string | null;
}

export interface Claim extends Versioned {
  claimId: string;
  market: Market;
  policyNo: string;
  customerId: string;
  type: string;
  status: ClaimStatus;
  claimedAmount: string;
  approvedAmount: string | null;
  currency: Currency;
  notes: string | null;
  incidentDate: string;
  submittedAt: string;
  approvedAt: string | null;
  payouts: Payout[];
}

export type LedgerAccount =
  | 'CASH_CLEARING'
  | 'PREMIUM_RECEIVABLE'
  | 'UNEARNED_PREMIUM'
  | 'POLICY_CREDIT'
  | 'REFUND_PAYABLE'
  | 'CLAIMS_EXPENSE'
  | 'CLAIMS_PAYABLE';

export type LedgerRefType = 'INVOICE' | 'PAYMENT' | 'REFUND' | 'CLAIM' | 'PAYOUT' | 'WRITE_OFF';

export interface LedgerEntry {
  entryId: string;
  txnId: string;
  market: Market;
  account: LedgerAccount;
  side: 'DR' | 'CR';
  amount: string;
  currency: Currency;
  refType: LedgerRefType;
  refId: string;
  policyNo: string | null;
  postedAt: string;
}

export type OutboxEventType = 'PaymentSettled' | 'PaymentFailed' | 'PolicyLapsed' | 'PolicyReinstated' | 'PolicyCancelled' | 'PayoutSettled';

export interface OutboxEvent {
  eventId: string;
  type: OutboxEventType;
  market: Market;
  aggregateId: string;
  payload: Record<string, unknown>;
  createdAt: string;
  publishedAt: string | null;
}

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  paymentId: string;
  createdAt: string;
}

export interface PaymentSession {
  sessionId: string;
  paymentId: string;
  market: Market;
  checkoutUrl: string;
  createdAt: string;
}

export interface StatementLine {
  lineId: string;
  valueDate: string;
  amount: string;
  direction: 'CR' | 'DR';
  reference: string | null;
}

export interface MatchResult {
  lineId: string;
  status: 'MATCHED' | 'UNMATCHED';
  matchedKind: 'PAYMENT' | 'PAYOUT' | null;
  matchedId: string | null;
  rule: 'REFERENCE' | 'AMOUNT_DATE' | null;
}

export interface ReconRun {
  runId: string;
  market: Market;
  statementDate: string;
  currency: Currency;
  lineCount: number;
  matched: number;
  unmatched: number;
  results: MatchResult[];
  createdAt: string;
}

/** Settled money movements that a statement line can match against. */
export interface ReconCandidate {
  kind: 'PAYMENT' | 'PAYOUT';
  id: string;
  reference: string | null;
  amount: string;
  valueDate: string;
}

export interface Policy360 {
  policy: Policy;
  customer: Customer | null;
  invoices: Invoice[];
  payments: Payment[];
  claims: Claim[];
}

export interface AgingTopItem {
  invoiceId: string;
  policyNo: string;
  outstanding: string;
  daysPastDue: number;
}

export interface AgingBucket {
  bucket: AgingBucketName;
  count: number;
  total: string;
  top: AgingTopItem[];
}

export type AgingBucketName = 'CURRENT' | '1-30' | '31-60' | '61-90' | '90+';

export interface AgingReport {
  market: Market;
  asOf: string;
  currency: Currency;
  buckets: AgingBucket[];
}

export interface CollectionsRow {
  day: string;
  market: Market;
  method: PaymentMethod;
  payments: number;
  allocated: string;
  invoicesPaid: number;
}

export interface CustomerHit {
  customerId: string;
  market: Market;
  fullName: string;
  city: string | null;
  score: number;
}

export interface ClaimHit {
  claimId: string;
  market: Market;
  policyNo: string;
  status: ClaimStatus;
  score: number;
  highlights: string[];
}

export interface GatewayEvent {
  type: 'PAYMENT' | 'PAYOUT';
  id: string;
  status: 'SETTLED' | 'FAILED';
  gatewayRef: string | null;
  at: string;
  reason?: string | null;
}
