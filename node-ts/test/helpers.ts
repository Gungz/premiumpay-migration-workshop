import { MemoryStore, type MemoryStoreOptions } from '../src/adapters/inmemory/memoryStore.ts';
import { DEFAULT_CONFIG, type Ctx } from '../src/services/context.ts';
import { loadFixtures } from '../src/services/fixtures.ts';
import type { OutboxEvent } from '../src/domain/types.ts';

export function makeCtx(opts: MemoryStoreOptions & { now?: () => number; today?: string } = {}) {
  let nowMs = opts.today ? Date.parse(`${opts.today}T02:00:00.000Z`) : Date.parse('2026-11-19T02:00:00.000Z');
  const store = new MemoryStore({ ...opts, now: () => nowMs });
  const notified: OutboxEvent[] = [];
  const ctx: Ctx = {
    store,
    clock: () => new Date(nowMs),
    notifier: { notify: async (e) => void notified.push(e) },
    config: { ...DEFAULT_CONFIG },
  };
  return {
    ctx, store, notified,
    setNow: (iso: string) => void (nowMs = Date.parse(iso)),
    advance: (ms: number) => void (nowMs += ms),
  };
}

export async function seedBasic(ctx: Ctx) {
  await loadFixtures(ctx, {
    customers: [
      { customerId: 'SG-000981', fullName: 'Tan Wei Ming', email: 'wm.tan@example.sg', city: 'Singapore' },
      { customerId: 'ID-000310', fullName: 'Siti Rahmawati', email: 'siti.r@example.co.id', city: 'Jakarta' },
    ],
    policies: [
      { policyNo: 'SG-POL-000123', customerId: 'SG-000981', annualPremium: '1840.50', effectiveDate: '2026-01-05', billing: { frequency: 'MONTHLY', method: 'CARD', dueDay: 5, graceDays: 31 } },
      { policyNo: 'SG-POL-000124', customerId: 'SG-000981', annualPremium: '1200.00', effectiveDate: '2026-03-10', billing: { frequency: 'QUARTERLY', method: 'BANK_TRANSFER', dueDay: 10, graceDays: 31 } },
      { policyNo: 'ID-POL-000777', customerId: 'ID-000310', annualPremium: '3600000', effectiveDate: '2026-06-01', billing: { frequency: 'MONTHLY', method: 'VIRTUAL_ACCOUNT', dueDay: 1, graceDays: 30 } },
    ],
    claims: [
      { claimId: 'SG-CLM-000045', policyNo: 'SG-POL-000123', claimedAmount: '5200.00', incidentDate: '2026-09-12', type: 'HOSPITALISATION', notes: 'Admitted to Mount Elizabeth hospital for dengue fever, 4 nights ward stay' },
      { claimId: 'ID-CLM-000012', policyNo: 'ID-POL-000777', claimedAmount: '15000000', incidentDate: '2026-08-20', type: 'ACCIDENT', notes: 'Motorcycle accident in Bandung, fractured wrist, outpatient surgery' },
    ],
  });
}
