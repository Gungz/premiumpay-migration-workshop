/*
 * Payment allocation: oldest invoice first (dueDate, then invoiceId); anything left
 * over becomes policy credit. Reference implementation of the legacy Couchbase
 * JavaScript UDF `allocatePayment()`.
 */
export interface AllocatableInvoice {
  invoiceId: string;
  dueDate: string;
  coverageTo: string;
  outstandingMinor: bigint;
}

export interface AllocationLine {
  invoiceId: string;
  amountMinor: bigint;
  outstandingBeforeMinor: bigint;
  fullyPaid: boolean;
  coverageTo: string;
}

export interface AllocationPlan {
  lines: AllocationLine[];
  allocatedMinor: bigint;
  remainderMinor: bigint;
}

export function sortForAllocation<T extends { dueDate: string; invoiceId: string }>(invoices: T[]): T[] {
  return [...invoices].sort((a, b) =>
    a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0,
  );
}

export function allocate(amountMinor: bigint, invoices: AllocatableInvoice[]): AllocationPlan {
  if (amountMinor < 0n) throw new Error('amount must not be negative');
  let remaining = amountMinor;
  const lines: AllocationLine[] = [];
  for (const inv of sortForAllocation(invoices)) {
    if (remaining <= 0n) break;
    if (inv.outstandingMinor <= 0n) continue;
    const take = remaining < inv.outstandingMinor ? remaining : inv.outstandingMinor;
    lines.push({
      invoiceId: inv.invoiceId,
      amountMinor: take,
      outstandingBeforeMinor: inv.outstandingMinor,
      fullyPaid: take === inv.outstandingMinor,
      coverageTo: inv.coverageTo,
    });
    remaining -= take;
  }
  return { lines, allocatedMinor: amountMinor - remaining, remainderMinor: remaining };
}

/** paidToDate only advances; oldest-first allocation guarantees older invoices were paid first. */
export function advancePaidToDate(current: string | null, lines: AllocationLine[]): string | null {
  let best = current;
  for (const l of lines) if (l.fullyPaid && (best === null || l.coverageTo > best)) best = l.coverageTo;
  return best;
}
