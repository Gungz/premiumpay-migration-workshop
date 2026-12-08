import type { Market } from './domain/markets.ts';
import type {
  AgingReport, Claim, ClaimHit, CollectionsRow, Customer, CustomerHit, IdempotencyRecord, Invoice, LedgerEntry,
  OutboxEvent, Payment, PaymentSession, Policy, Policy360, ReconCandidate, ReconRun,
} from './domain/types.ts';

/*
 * Repository ports. The services depend only on these interfaces; each backend
 * (memory reference, Couchbase legacy, MongoDB target) implements them.
 * Lab 4 = implement MongoPolicyRepository / MongoPaymentRepository / MongoClaimRepository.
 *
 * Concurrency contract for update(): the entity must be one previously returned by
 * get()/insert()/update() of the same repository (it carries `_rev`). If the stored
 * document changed in between, update() throws ConflictError (Couchbase: CAS mismatch,
 * MongoDB: version filter matched 0 documents).
 */
export interface PolicyRepository {
  get(policyNo: string): Promise<Policy | null>;
  insert(p: Policy): Promise<Policy>;
  update(p: Policy): Promise<Policy>;
}

export interface InvoiceRepository {
  get(invoiceId: string): Promise<Invoice | null>;
  insert(inv: Invoice): Promise<Invoice>;
  update(inv: Invoice): Promise<Invoice>;
  /** All invoices of a policy, oldest due date first. */
  listByPolicy(policyNo: string): Promise<Invoice[]>;
  /** OPEN/PARTIAL invoices whose grace period ended before `asOf` (yyyy-mm-dd). Not available inside transactions. */
  findGraceExpired(market: Market, asOf: string, limit: number): Promise<Invoice[]>;
}

export interface PaymentRepository {
  get(paymentId: string): Promise<Payment | null>;
  insert(p: Payment): Promise<Payment>;
  update(p: Payment): Promise<Payment>;
  listByPolicy(policyNo: string, limit: number): Promise<Payment[]>;
}

export interface ClaimRepository {
  get(claimId: string): Promise<Claim | null>;
  insert(c: Claim): Promise<Claim>;
  update(c: Claim): Promise<Claim>;
  /**
   * Exclusive lock for the payout worker (Couchbase getAndLock; MongoDB lease field).
   * Throws LockedError if another worker holds it. update() with the returned entity
   * releases the lock; unlock() releases it without changes.
   */
  lockForPayout(claimId: string, seconds: number): Promise<Claim>;
  unlock(c: Claim): Promise<void>;
  /** Claim that owns a payout id (SG-CLM-000045-P1 -> SG-CLM-000045). */
  getByPayoutId(payoutId: string): Promise<Claim | null>;
}

export interface CustomerRepository {
  get(customerId: string): Promise<Customer | null>;
  insert(c: Customer): Promise<Customer>;
  update(c: Customer): Promise<Customer>;
}

export interface LedgerRepository {
  append(entries: LedgerEntry[]): Promise<void>;
  listByRef(market: Market, refId: string): Promise<LedgerEntry[]>;
  listByPolicy(policyNo: string): Promise<LedgerEntry[]>;
}

export interface OutboxRepository {
  add(e: OutboxEvent): Promise<void>;
  listUnpublished(market: Market, limit: number): Promise<OutboxEvent[]>;
  markPublished(eventId: string, market: Market, at: string): Promise<void>;
}

export interface IdempotencyRepository {
  get(market: Market, key: string): Promise<IdempotencyRecord | null>;
  /** Insert-if-absent with expiry. Returns false if the key already exists. */
  insertIfAbsent(market: Market, rec: IdempotencyRecord, ttlSeconds: number): Promise<boolean>;
}

export interface SessionRepository {
  insert(s: PaymentSession, ttlSeconds: number): Promise<void>;
  get(sessionId: string): Promise<PaymentSession | null>;
}

export interface CounterRepository {
  /** Atomically adds `n` and returns the new value (so the reserved range is value-n+1 .. value). */
  next(name: string, n?: number): Promise<number>;
}

export interface ReconRepository {
  insert(run: ReconRun): Promise<void>;
  get(runId: string): Promise<ReconRun | null>;
}

export interface Repositories {
  policies: PolicyRepository;
  invoices: InvoiceRepository;
  payments: PaymentRepository;
  claims: ClaimRepository;
  customers: CustomerRepository;
  ledger: LedgerRepository;
  outbox: OutboxRepository;
  idempotency: IdempotencyRepository;
  sessions: SessionRepository;
  counters: CounterRepository;
  recon: ReconRepository;
}

/** Repositories usable inside a transaction (no expiry, counters, locks or scans). */
export type TxRepositories = Pick<Repositories, 'policies' | 'invoices' | 'payments' | 'claims' | 'customers' | 'ledger' | 'outbox'>;

/** Read models: the SQL++ JOIN/NEST, window-function and FTS queries of the legacy app. */
export interface ReadModels {
  policy360(policyNo: string): Promise<Policy360 | null>;
  aging(market: Market, asOf: string): Promise<AgingReport>;
  collections(from: string, to: string, market?: Market): Promise<CollectionsRow[]>;
  searchCustomers(q: string, market: Market | undefined, limit: number): Promise<CustomerHit[]>;
  searchClaims(q: string, market: Market | undefined, limit: number): Promise<ClaimHit[]>;
  reconCandidates(market: Market, fromDate: string, toDate: string): Promise<ReconCandidate[]>;
}

/*
 * Where the "after a payment settles" work happens (ledger, customer.lastPaymentAt, CRM notify):
 *   in-transaction : inside the settlement transaction (MongoDB target design, memory reference)
 *   eventing       : by the Couchbase Eventing function `onPaymentSettled` (legacy design, needs Eventing)
 *   post-commit    : by the app right after commit; emulates Eventing where it is unavailable
 *                    (Capella free tier). Not atomic: that is the point being taught.
 */
export type SettlementMode = 'in-transaction' | 'eventing' | 'post-commit';

/** Optional server-side logic (legacy Couchbase UDFs). When absent, the domain services compute it. */
export interface ServerLogic {
  calcInstallments?(args: {
    policyNo: string; effectiveDate: string; frequency: string; dueDay: number; graceDays: number;
    annualPremiumMinor: number; throughPeriod: string; existingPeriods: string[];
  }): Promise<Array<{ k: number; period: string; installmentNo: number; policyYear: number; dueDate: string; graceEndsAt: string; coverageFrom: string; coverageTo: string; amountMinor: number }>>;
  allocatePayment?(policyNo: string, amountMinor: number): Promise<{
    lines: Array<{ invoiceId: string; amountMinor: number; outstandingBeforeMinor: number; fullyPaid: boolean; coverageTo: string }>;
    remainderMinor: number;
    seen: string[];
  }>;
  proRataRefund?(rows: Array<{ invoiceId: string; paidMinor: number; coverageFrom: string; coverageTo: string; cancelDate: string }>): Promise<Array<{ invoiceId: string; refundMinor: number }>>;
}

export interface DataStore {
  readonly name: 'memory' | 'couchbase' | 'mongodb';
  readonly settlementMode: SettlementMode;
  readonly serverLogic?: ServerLogic;
  readonly repos: Repositories;
  readonly read: ReadModels;
  /** Runs fn atomically. Adapters retry transient conflicts; fn must have no external side effects. */
  transaction<T>(fn: (tx: TxRepositories) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** External side effects (CRM / notification service). Mocked in tests. */
export interface Notifier {
  notify(event: OutboxEvent): Promise<void>;
}

export type Clock = () => Date;
