// Runs a suite through a workflow adapter and judges the outcome.
//
// For each case, in order, `RUNS_OF[mode]` runs, one after another:
// 1. Copy the case's seeded repo into a fresh temp folder (empty when the
//    case seeds none).
// 2. Call `adapter.runCase` with an abort signal. The signal fires when the
//    case timeout passes (`timeout`), or when the reported usage prices
//    above the case's cost stop (`capped`). The cost stop is the case's
//    reference dollars plus the suite's cost tolerance; a case with no
//    reference has no stop.
// 3. Record the run: its end, its check verdicts, its tokens and dollars.
//    A run that did not pass keeps the adapter's evidence.
// 4. Remove the temp folder, also on failure.
// A capped run ends the eval run: there is no point spending more once the
// verdict is already `degraded` on cost.
//
// Then `judgeSuite` against the previous record gives the new record. The
// caller decides whether to store it (see `store.ts`).

import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaseRunReport, Evidence, UsageSnapshot, WorkflowAdapter } from "./adapter.js";
import { CaseRun, type EvalRecord, type RunEnd, SuiteOutcome, costStops, judgeSuite } from "./outcome.js";
import { type PriceTable, priceOf } from "./pricing.js";
import { type EvalCase, type EvalMode, type EvalSuite, RUNS_OF } from "./suite.js";

export type RunEvidence = { readonly case: string; readonly run: number; readonly evidence: Evidence };

export type ProgressEvent =
  | { readonly kind: "case-run-start"; readonly case: string; readonly run: number; readonly runs: number; readonly costCapUsd: number | undefined }
  | { readonly kind: "case-run-end"; readonly run: CaseRun };

export type RunSuiteOptions = {
  readonly suite: EvalSuite;
  readonly adapter: WorkflowAdapter;
  // The current fingerprint of the suite's covered files.
  readonly fingerprint: string;
  // The stored record, if any: it holds the references.
  readonly previous?: EvalRecord | undefined;
  // Defaults to the suite's mode.
  readonly mode?: EvalMode | undefined;
  // Prices usage the adapter does not price itself.
  readonly prices?: PriceTable | undefined;
  readonly now?: () => Date;
  readonly tmpRoot?: string;
  readonly onProgress?: (event: ProgressEvent) => void;
  readonly log?: (line: string) => void;
};

export type SuiteRunResult = {
  readonly record: EvalRecord;
  readonly outcome: SuiteOutcome;
  readonly evidence: readonly RunEvidence[];
  readonly unpriced: readonly string[];
};

type Stop = "timeout" | "capped";

function dollarsOf(usage: UsageSnapshot, prices: PriceTable | undefined, unpriced: Set<string>): number {
  if (usage.dollars !== undefined) return usage.dollars;
  const priced = priceOf(usage.calls, prices);
  for (const model of priced.unpriced) unpriced.add(model);
  return priced.dollars;
}

async function runOnce(
  options: RunSuiteOptions,
  evalCase: EvalCase,
  run: number,
  costCap: number | undefined,
  unpriced: Set<string>,
): Promise<{ caseRun: CaseRun; evidence: Evidence | undefined }> {
  const log = options.log ?? (() => undefined);
  const workdir = await mkdtemp(join(options.tmpRoot ?? tmpdir(), `eval-${evalCase.id}-${run}-`));
  const controller = new AbortController();
  let stop: Stop | undefined;
  let latest: UsageSnapshot = { calls: [] };
  const abort = (why: Stop) => {
    if (stop !== undefined) return;
    stop = why;
    controller.abort(new Error(`case run ${why === "timeout" ? "timed out" : "passed its cost stop"}`));
  };
  const timer = setTimeout(() => abort("timeout"), evalCase.timeoutSeconds * 1000);
  let report: CaseRunReport | undefined;
  let thrown: unknown;
  try {
    if (evalCase.repo !== undefined) await cp(evalCase.repo, workdir, { recursive: true });
    report = await options.adapter.runCase(
      {
        suite: options.suite.name,
        caseId: evalCase.id,
        run,
        task: evalCase.task,
        startStage: evalCase.startStage,
        skippedStages: evalCase.skippedStages,
        endStage: evalCase.endStage,
        seeds: evalCase.seeds,
        workdir,
        checks: evalCase.checks,
        timeoutMs: evalCase.timeoutSeconds * 1000,
        costCapUsd: costCap,
        params: evalCase.params,
      },
      {
        signal: controller.signal,
        reportUsage: (usage) => {
          latest = usage;
          if (costCap !== undefined && dollarsOf(usage, options.prices, new Set()) > costCap) abort("capped");
        },
        log,
      },
    );
  } catch (error) {
    thrown = error;
  } finally {
    clearTimeout(timer);
    await rm(workdir, { recursive: true, force: true }).catch((error: unknown) => log(`could not remove ${workdir}: ${String(error)}`));
  }
  const usage = report?.usage ?? latest;
  const dollars = dollarsOf(usage, options.prices, unpriced);
  // A run that finished but priced over its cap still counts as capped.
  if (stop === undefined && costCap !== undefined && dollars > costCap) stop = "capped";
  const end: RunEnd = stop ?? (report === undefined ? "error" : report.end);
  const error = end !== "error" ? undefined : report?.error ?? (thrown instanceof Error ? thrown.message : String(thrown ?? "unknown error"));
  const caseRun = CaseRun.of({ case: evalCase.id, run, end, checks: report?.checks ?? [], tokens: usage.calls, dollars, error });
  return { caseRun, evidence: report?.evidence };
}

export async function runSuite(options: RunSuiteOptions): Promise<SuiteRunResult> {
  const { suite } = options;
  const mode = options.mode ?? suite.settings.mode;
  const stops = costStops(options.previous, suite.settings);
  const runs: CaseRun[] = [];
  const evidence: RunEvidence[] = [];
  const unpriced = new Set<string>();
  let capped = false;
  for (const evalCase of suite.cases) {
    if (capped) break;
    const planned = RUNS_OF[mode];
    for (let run = 1; run <= planned; run++) {
      const cap = stops.get(evalCase.id);
      options.onProgress?.({ kind: "case-run-start", case: evalCase.id, run, runs: planned, costCapUsd: cap });
      const result = await runOnce(options, evalCase, run, cap, unpriced);
      runs.push(result.caseRun);
      options.onProgress?.({ kind: "case-run-end", run: result.caseRun });
      if (!result.caseRun.passed && result.evidence !== undefined) evidence.push({ case: evalCase.id, run, evidence: result.evidence });
      if (result.caseRun.end === "capped") {
        capped = true;
        break;
      }
    }
  }
  const outcome = SuiteOutcome.of(suite, runs, mode);
  if (!outcome.ok) throw new Error(outcome.error.message);
  const record = judgeSuite(outcome.value, options.previous, suite.settings, options.fingerprint, (options.now ?? (() => new Date()))());
  return { record, outcome: outcome.value, evidence, unpriced: [...unpriced].sort() };
}
