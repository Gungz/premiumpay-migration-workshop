import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NotFoundError, ValidationError } from '../errors.ts';
import { addDaysIso, toIsoDate } from '../domain/dates.ts';
import { newReconRunId } from '../domain/ids.ts';
import { currencyOf, requireMarket } from '../domain/markets.ts';
import { matchStatement, parseStatementCsv, validateLine } from '../domain/recon.ts';
import type { ReconRun, StatementLine } from '../domain/types.ts';
import { type Ctx, nowIso } from './context.ts';

/**
 * POST /reconciliation/runs
 * body { market, statementDate, csv? | lines? }   (neither -> read STATEMENT_DIR/<market>-<date>.csv,
 * which is what the daily kickoff does: Eventing OnDeploy recurring timer / Atlas Scheduled Trigger)
 */
export async function runReconciliation(ctx: Ctx, body: Record<string, unknown>): Promise<ReconRun> {
  const market = requireMarket(body?.market);
  const statementDate = toIsoDate(body?.statementDate);
  if (!statementDate) throw new ValidationError('statementDate is required');
  let lines: StatementLine[];
  if (typeof body.csv === 'string') lines = parseStatementCsv(body.csv);
  else if (Array.isArray(body.lines)) lines = body.lines.map((l, i) => validateLine(l as Record<string, unknown>, i + 1));
  else if (ctx.config.statementDir) {
    const file = path.join(ctx.config.statementDir, `${market}-${statementDate}.csv`);
    lines = parseStatementCsv(await readFile(file, 'utf8').catch(() => {
      throw new NotFoundError('statement file', path.basename(file));
    }));
  } else throw new ValidationError('provide csv or lines');
  if (new Set(lines.map((l) => l.lineId)).size !== lines.length) throw new ValidationError('lineId values must be unique');

  const currency = currencyOf(market);
  const candidates = await ctx.store.read.reconCandidates(market, addDaysIso(statementDate, -3), addDaysIso(statementDate, 1));
  const results = matchStatement(lines, candidates, currency);
  const matched = results.filter((r) => r.status === 'MATCHED').length;
  const run: ReconRun = {
    runId: newReconRunId(market, statementDate), market, statementDate, currency,
    lineCount: lines.length, matched, unmatched: lines.length - matched, results, createdAt: nowIso(ctx),
  };
  await ctx.store.repos.recon.insert(run);
  return run;
}

export async function getReconRun(ctx: Ctx, runId: string): Promise<ReconRun> {
  const r = await ctx.store.repos.recon.get(runId);
  if (!r) throw new NotFoundError('recon run', runId);
  return r;
}
