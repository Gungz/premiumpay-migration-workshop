import { cdcRun } from './cdc.ts';
import { lab1Assess, lab2Plan, lab2Samples, lab2Validate } from './lab12.ts';
import { lab3Rehearse, lab3Transform, lab3Traps, SABOTAGE } from './lab3.ts';
import { lab4Concurrency, lab5Golden, lab5Replay } from './lab45.ts';
import { reset as tourReset, step as tourStep } from './tour.ts';

/*
 * POST /api/live/<name> handlers. Each panel in public/panels.js calls one or more of these.
 * Everything runs in-process on the repository's own code and the offline tiny dataset:
 * no cluster, no network.
 */
type Handler = (body: any) => Promise<unknown>;
const clientOf = (b: { client?: unknown } | undefined) => (typeof b?.client === 'string' && /^[\w-]{1,64}$/.test(b.client) ? b.client : 'default');

export const LIVE: Record<string, Handler> = {
  'tour/reset': (b) => tourReset(clientOf(b)),
  'tour/step': (b) => tourStep(String(b?.id), clientOf(b), b?.rerun === true),
  assess: (b) => lab1Assess(b ?? {}),
  'atlas-plan': () => lab2Plan(),
  'validator/samples': () => lab2Samples(),
  'validator/check': (b) => lab2Validate(b),
  traps: () => lab3Traps(),
  transform: (b) => lab3Transform(b),
  'rehearse/options': async () => SABOTAGE,
  rehearse: (b) => lab3Rehearse(b ?? {}),
  concurrency: () => lab4Concurrency(),
  golden: () => lab5Golden(),
  replay: () => lab5Replay(),
  cdc: () => cdcRun(),
};
