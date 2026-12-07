// Scoring, verdicts, and references. Pure: no I/O, no clock.
//
// - `CaseRun`: one run of one case. It passes only when every check the
//   case lists passes; a listed check the run did not report counts as
//   `not-run`, which fails.
// - `SuiteOutcome`: the runs of one mode. Pass rate = passing runs / all
//   runs, in percent. `usage` holds each case's mean tokens and dollars per
//   run. A run that hit its cost stop (`capped`) ends the outcome: later
//   cases have no runs.
// - `judgeSuite`: the verdict of an outcome against the stored record.
//   - A capped run gives `degraded` with a cost reason, and keeps every
//     reference. A run that ended `error` gives `errored`: an infra failure
//     says nothing about quality, so it moves no reference.
//   - Only a reference of 100% counts as a reference. With none: a full run
//     of 100% sets the first baseline; a full run below 100% gives
//     `no-reference`; a quick run gives `report`.
//   - Otherwise the run is `degraded` when the pass rate drops more than
//     `tolerance` points below the reference, or when a case's mean tokens
//     or dollars rise more than `tokenTolerance` / `costTolerance` percent
//     above its reference. Every reason is named. Else `accepted`.
//   - References only ratchet down in cost: an accepted full run of 100%
//     lowers each case's token and dollar reference to this run's mean
//     where it is lower. Pass-rate references only move up.
// - `costStops`: the dollar cap of one run of each case: its reference
//   raised by `costTolerance`. No reference, no cap: a first run runs as it
//   would in real work.

import { createHash } from "node:crypto";
import { type ModelTokens, type CheckOutcome, NO_TOKENS, type TokenCounts, addTokens } from "./adapter.js";
import { type Result, err, ok } from "./result.js";
import { type EvalMode, type EvalSuite, RUNS_OF, type SuiteSettings, evalModeOf } from "./suite.js";

export const RUN_ENDS = Object.freeze(["completed", "blocked", "timeout", "error", "capped"] as const);
export type RunEnd = (typeof RUN_ENDS)[number];

export function tokenTotal(tokens: TokenCounts): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheCreation;
}

export type CaseRunFields = {
  case: string;
  run: number;
  end: RunEnd;
  checks: readonly CheckOutcome[];
  tokens: readonly ModelTokens[];
  dollars: number;
  error?: string | undefined;
};

export class CaseRun {
  readonly case: string;
  readonly run: number;
  readonly end: RunEnd;
  readonly checks: readonly CheckOutcome[];
  readonly tokens: readonly ModelTokens[];
  readonly dollars: number;
  readonly error: string | undefined;

  private constructor(fields: CaseRunFields) {
    this.case = fields.case;
    this.run = fields.run;
    this.end = fields.end;
    this.checks = Object.freeze(fields.checks.map((check) => Object.freeze({ ...check })));
    this.tokens = Object.freeze(fields.tokens.map((call) => Object.freeze({ model: call.model, tokens: Object.freeze({ ...call.tokens }) })));
    this.dollars = fields.dollars;
    this.error = fields.end === "error" ? (fields.error ?? "the case run ended with no completed or blocked state") : undefined;
    Object.freeze(this);
  }

  // Throws on a state no runner builds.
  static of(fields: CaseRunFields): CaseRun {
    if (!Number.isInteger(fields.run) || fields.run < 1 || fields.run > RUNS_OF.full) {
      throw new Error(`A case run number must be 1 to ${RUNS_OF.full}, got ${fields.run}.`);
    }
    if (!(RUN_ENDS as readonly string[]).includes(fields.end)) throw new Error(`A case run cannot end as "${fields.end}".`);
    if (!Number.isFinite(fields.dollars) || fields.dollars < 0) throw new Error(`A case run needs dollars of 0 or more, got ${fields.dollars}.`);
    const seen = new Set<string>();
    for (const check of fields.checks) {
      const label = `${check.stage}.${check.check}`;
      if (seen.has(label)) throw new Error(`A case run holds the check "${label}" twice.`);
      seen.add(label);
    }
    return new CaseRun(fields);
  }

  get passed(): boolean {
    return this.checks.length > 0 && this.checks.every((check) => check.verdict === "pass");
  }

  get tokenTotal(): number {
    return this.tokens.reduce((sum, call) => sum + tokenTotal(call.tokens), 0);
  }
}

export type CaseSummary = { readonly case: string; readonly passed: number; readonly runs: number };

export type CaseUsage = { readonly case: string; readonly tokens: number; readonly dollars: number };

export type InvalidOutcome = { readonly code: "invalid-outcome"; readonly message: string };

export class SuiteOutcome {
  readonly mode: EvalMode;
  readonly runs: readonly CaseRun[];
  readonly cases: readonly CaseSummary[];
  readonly usage: readonly CaseUsage[];
  readonly passRate: number;
  readonly tokens: TokenCounts;
  readonly dollars: number;

  private constructor(mode: EvalMode, runs: readonly CaseRun[], cases: readonly CaseSummary[]) {
    this.mode = mode;
    this.runs = Object.freeze([...runs]);
    this.cases = Object.freeze(cases.map((entry) => Object.freeze({ ...entry })));
    this.usage = Object.freeze(
      cases
        .filter((entry) => entry.runs > 0)
        .map((entry) => {
          const own = runs.filter((run) => run.case === entry.case);
          return Object.freeze({
            case: entry.case,
            tokens: own.reduce((sum, run) => sum + run.tokenTotal, 0) / own.length,
            dollars: own.reduce((sum, run) => sum + run.dollars, 0) / own.length,
          });
        }),
    );
    this.passRate = runs.length === 0 ? 0 : (runs.filter((run) => run.passed).length / runs.length) * 100;
    this.tokens = runs.flatMap((run) => run.tokens).reduce((sum, call) => addTokens(sum, call.tokens), NO_TOKENS);
    this.dollars = runs.reduce((sum, run) => sum + run.dollars, 0);
    Object.freeze(this);
  }

  get capped(): CaseRun | undefined {
    return this.runs.find((run) => run.end === "capped");
  }

  get errored(): readonly CaseRun[] {
    return this.runs.filter((run) => run.end === "error");
  }

  // Refuses a run of an unknown case and a case without exactly the runs of
  // `mode`, numbered from 1, unless a capped run cut the outcome short.
  static of(suite: EvalSuite, runs: readonly CaseRun[], mode: EvalMode): Result<SuiteOutcome, InvalidOutcome> {
    const refuse = (message: string) => err({ code: "invalid-outcome" as const, message });
    const stray = runs.find((run) => suite.case(run.case) === undefined);
    if (stray !== undefined) return refuse(`The outcome holds a run of "${stray.case}", which the suite does not hold.`);
    const cappedRuns = runs.filter((run) => run.end === "capped");
    if (cappedRuns.length > 1) return refuse("The outcome holds more than one capped run.");
    const capped = cappedRuns[0];
    const planned = RUNS_OF[mode];
    const normalized: CaseRun[] = [];
    const cases: CaseSummary[] = [];
    let stopped = false;
    for (const evalCase of suite.cases) {
      const own = runs.filter((run) => run.case === evalCase.id).sort((a, b) => a.run - b.run);
      const numbers = own.map((run) => run.run).join(",");
      if (numbers !== own.map((_, index) => index + 1).join(",")) {
        return refuse(`The case "${evalCase.id}" needs runs numbered from 1; it has ${numbers}.`);
      }
      const holdsCap = capped !== undefined && capped.case === evalCase.id;
      const lastCapped = own[own.length - 1]?.end === "capped";
      if (stopped ? own.length > 0 : own.length !== planned && !(holdsCap && lastCapped)) {
        return refuse(`The case "${evalCase.id}" needs exactly ${planned} run(s) in ${mode} mode; it has ${own.length}.`);
      }
      if (holdsCap) stopped = true;
      for (const run of own) {
        const checks = evalCase.checks.map(
          (listed) =>
            run.checks.find((reported) => reported.stage === listed.stage && reported.check === listed.check) ?? {
              stage: listed.stage,
              check: listed.check,
              verdict: "not-run" as const,
            },
        );
        normalized.push(CaseRun.of({ ...run, tokens: run.tokens, checks }));
      }
      cases.push({ case: evalCase.id, passed: normalized.filter((run) => run.case === evalCase.id && run.passed).length, runs: own.length });
    }
    return ok(new SuiteOutcome(mode, normalized, cases));
  }
}

// The fingerprint of a suite: SHA-256 of its covered files, as the sorted
// lines `<path> <sha256 of bytes>\n`. A record is current only while the
// fingerprint it was judged under still holds.
export function fingerprintOf(files: readonly { readonly path: string; readonly sha256: string }[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index]!.path === sorted[index - 1]!.path) throw new Error(`The fingerprint got the file "${sorted[index]!.path}" twice.`);
  }
  return createHash("sha256")
    .update(sorted.map((file) => `${file.path} ${file.sha256}\n`).join(""))
    .digest("hex");
}

export type DegradedReason =
  | { readonly kind: "pass-rate"; readonly baseline: number; readonly rate: number; readonly drop: number; readonly tolerance: number }
  | {
      readonly kind: "tokens" | "cost";
      readonly case: string;
      readonly baseline: number;
      readonly value: number;
      readonly rise: number;
      readonly tolerance: number;
    };

export type SuiteVerdict =
  | { readonly kind: "first-baseline"; readonly rate: number }
  | { readonly kind: "accepted"; readonly rate: number }
  | { readonly kind: "degraded"; readonly rate: number; readonly reasons: readonly DegradedReason[] }
  | { readonly kind: "report"; readonly rate: number }
  | { readonly kind: "errored"; readonly rate: number; readonly errored: number; readonly reason: string }
  | { readonly kind: "no-reference"; readonly rate: number };

export const ALL_PASS = 100;
// Float noise must not turn a drop equal to the tolerance into a failure.
const EPSILON = 1e-9;

export type EvalRecordFields = {
  fingerprint: string;
  mode: EvalMode;
  // The pass-rate reference, or undefined when no run set one.
  baseline: number | undefined;
  // The per-case usage references.
  usage: readonly CaseUsage[];
  // The usage of this run.
  runUsage: readonly CaseUsage[];
  verdict: SuiteVerdict;
  runAt: Date;
};

export type InvalidEvalRecord = { readonly code: "invalid-eval-record"; readonly message: string };

const SHA256 = /^[0-9a-f]{64}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}
function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function usageOf(raw: unknown): CaseUsage[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const usage: CaseUsage[] = [];
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry.case !== "string" || !isAmount(entry.tokens) || !isAmount(entry.dollars)) return undefined;
    if (usage.some((other) => other.case === entry.case)) return undefined;
    usage.push({ case: entry.case, tokens: entry.tokens, dollars: entry.dollars });
  }
  return usage;
}

const VERDICT_KINDS = ["first-baseline", "accepted", "degraded", "report", "errored", "no-reference"];

function verdictOf(raw: unknown): SuiteVerdict | undefined {
  if (!isObject(raw) || typeof raw.kind !== "string" || !VERDICT_KINDS.includes(raw.kind) || !isRate(raw.rate)) return undefined;
  if (raw.kind === "degraded") {
    if (!Array.isArray(raw.reasons)) return undefined;
    return { kind: "degraded", rate: raw.rate, reasons: raw.reasons as DegradedReason[] };
  }
  if (raw.kind === "errored") {
    if (typeof raw.errored !== "number" || typeof raw.reason !== "string") return undefined;
    return { kind: "errored", rate: raw.rate, errored: raw.errored, reason: raw.reason };
  }
  return { kind: raw.kind as "first-baseline" | "accepted" | "report" | "no-reference", rate: raw.rate };
}

export class EvalRecord {
  readonly fingerprint: string;
  readonly mode: EvalMode;
  readonly baseline: number | undefined;
  readonly usage: readonly CaseUsage[];
  readonly runUsage: readonly CaseUsage[];
  readonly verdict: SuiteVerdict;
  readonly runAt: Date;

  private constructor(fields: EvalRecordFields) {
    this.fingerprint = fields.fingerprint;
    this.mode = fields.mode;
    this.baseline = fields.baseline;
    this.usage = Object.freeze(fields.usage.map((entry) => Object.freeze({ ...entry })));
    this.runUsage = Object.freeze(fields.runUsage.map((entry) => Object.freeze({ ...entry })));
    this.verdict = Object.freeze({ ...fields.verdict });
    this.runAt = new Date(fields.runAt.getTime());
    Object.freeze(this);
  }

  // Only a pass-rate reference of 100% counts as a reference.
  get referenced(): boolean {
    return this.baseline !== undefined && this.baseline >= ALL_PASS;
  }

  // Whether the record is a passing one: a reference, and a first-baseline
  // or accepted verdict.
  get passing(): boolean {
    return this.referenced && (this.verdict.kind === "first-baseline" || this.verdict.kind === "accepted");
  }

  static build(fields: EvalRecordFields): EvalRecord {
    if (Number.isNaN(fields.runAt.getTime())) throw new Error("An eval record needs a valid run time.");
    if ((fields.baseline !== undefined && !isRate(fields.baseline)) || !isRate(fields.verdict.rate)) {
      throw new Error("An eval record needs rates from 0 to 100.");
    }
    const kind = fields.verdict.kind;
    if (fields.baseline === undefined && (kind === "first-baseline" || kind === "accepted" || kind === "degraded")) {
      throw new Error(`A "${kind}" eval record needs a baseline.`);
    }
    return new EvalRecord(fields);
  }

  // A stored record, as `toJSON` writes it.
  static parse(raw: unknown): Result<EvalRecord, InvalidEvalRecord> {
    const invalid = (why: string) => err({ code: "invalid-eval-record" as const, message: `The eval record ${why}` });
    if (!isObject(raw)) return invalid("is not an object.");
    if (typeof raw.fingerprint !== "string" || !SHA256.test(raw.fingerprint)) return invalid(`needs "fingerprint" as a SHA-256 hex.`);
    const mode = evalModeOf(raw.mode);
    if (mode === undefined) return invalid(`needs "mode" as quick or full.`);
    if (raw.baseline !== null && !isRate(raw.baseline)) return invalid(`needs "baseline" as a rate from 0 to 100, or null.`);
    const usage = usageOf(raw.usage);
    const runUsage = usageOf(raw["run-usage"]);
    if (usage === undefined || runUsage === undefined) return invalid(`needs "usage" and "run-usage" as lists of case, tokens, and dollars.`);
    const runAt = typeof raw["run-at"] === "string" && ISO_INSTANT.test(raw["run-at"]) ? new Date(raw["run-at"]) : undefined;
    if (runAt === undefined || Number.isNaN(runAt.getTime())) return invalid(`needs "run-at" as an ISO 8601 UTC instant with milliseconds.`);
    const verdict = verdictOf(raw.verdict);
    if (verdict === undefined) return invalid(`needs a valid "verdict".`);
    const baseline = raw.baseline === null ? undefined : (raw.baseline as number);
    try {
      return ok(EvalRecord.build({ fingerprint: raw.fingerprint, mode, baseline, usage, runUsage, verdict, runAt }));
    } catch (error) {
      return invalid((error as Error).message);
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      fingerprint: this.fingerprint,
      mode: this.mode,
      baseline: this.baseline ?? null,
      usage: this.usage,
      "run-usage": this.runUsage,
      verdict: this.verdict,
      "run-at": this.runAt.toISOString(),
    };
  }
}

function usageReasons(usage: readonly CaseUsage[], references: readonly CaseUsage[], settings: SuiteSettings): DegradedReason[] {
  const reasons: DegradedReason[] = [];
  for (const entry of usage) {
    const before = references.find((candidate) => candidate.case === entry.case);
    if (before === undefined) continue;
    const pairs = [
      { kind: "tokens" as const, baseline: before.tokens, value: entry.tokens, tolerance: settings.tokenTolerance },
      { kind: "cost" as const, baseline: before.dollars, value: entry.dollars, tolerance: settings.costTolerance },
    ];
    for (const pair of pairs) {
      if (pair.baseline <= 0) continue;
      const rise = ((pair.value - pair.baseline) / pair.baseline) * 100;
      if (rise > pair.tolerance + EPSILON) reasons.push({ ...pair, case: entry.case, rise });
    }
  }
  return reasons;
}

// The dollar cap of one run of each case. Only a referenced record sets
// them: each case's reference cost raised by the cost tolerance.
export function costStops(
  previous: { readonly referenced: boolean; readonly usage: readonly CaseUsage[] } | undefined,
  settings: SuiteSettings,
): ReadonlyMap<string, number> {
  const stops = new Map<string, number>();
  if (previous?.referenced !== true) return stops;
  for (const entry of previous.usage) {
    if (entry.dollars > 0) stops.set(entry.case, entry.dollars * (1 + settings.costTolerance / 100));
  }
  return stops;
}

// The references after an accepted full run: each the lower of the
// reference and this run's mean; a case with no reference takes this run's.
export function lowerReferences(references: readonly CaseUsage[], usage: readonly CaseUsage[]): readonly CaseUsage[] {
  const lowered = references.map((reference) => {
    const now = usage.find((entry) => entry.case === reference.case);
    return now === undefined
      ? reference
      : { case: reference.case, tokens: Math.min(reference.tokens, now.tokens), dollars: Math.min(reference.dollars, now.dollars) };
  });
  const added = usage.filter((entry) => !references.some((reference) => reference.case === entry.case));
  return Object.freeze([...lowered, ...added].map((entry) => Object.freeze({ ...entry })));
}

export function judgeSuite(
  outcome: SuiteOutcome,
  previous: EvalRecord | undefined,
  settings: SuiteSettings,
  fingerprint: string,
  runAt: Date,
): EvalRecord {
  const rate = outcome.passRate;
  const keep = (verdict: SuiteVerdict) =>
    EvalRecord.build({ fingerprint, mode: outcome.mode, baseline: previous?.baseline, usage: previous?.usage ?? [], runUsage: outcome.usage, verdict, runAt });
  const stopped = outcome.capped;
  if (stopped !== undefined) {
    const reference = previous?.usage.find((entry) => entry.case === stopped.case)?.dollars ?? 0;
    const rise = reference > 0 ? ((stopped.dollars - reference) / reference) * 100 : 0;
    return keep({
      kind: "degraded",
      rate,
      reasons: [{ kind: "cost", case: stopped.case, baseline: reference, value: stopped.dollars, rise, tolerance: settings.costTolerance }],
    });
  }
  const errored = outcome.errored;
  if (errored.length > 0) {
    return keep({ kind: "errored", rate, errored: errored.length, reason: errored[0]!.error ?? "unknown error" });
  }
  const baseline = previous?.referenced === true ? previous.baseline : undefined;
  const references = previous?.referenced === true ? previous.usage : [];
  const allPass = rate >= ALL_PASS;
  if (baseline === undefined) {
    if (outcome.mode === "quick") return keep({ kind: "report", rate });
    if (!allPass) return keep({ kind: "no-reference", rate });
    return EvalRecord.build({
      fingerprint,
      mode: outcome.mode,
      baseline: rate,
      usage: outcome.usage,
      runUsage: outcome.usage,
      verdict: { kind: "first-baseline", rate },
      runAt,
    });
  }
  const reasons: DegradedReason[] = [];
  const drop = baseline - rate;
  if (drop > settings.tolerance + EPSILON) reasons.push({ kind: "pass-rate", baseline, rate, drop, tolerance: settings.tolerance });
  reasons.push(...usageReasons(outcome.usage, references, settings));
  if (reasons.length > 0) return keep({ kind: "degraded", rate, reasons });
  if (outcome.mode === "full" && allPass) {
    return EvalRecord.build({
      fingerprint,
      mode: outcome.mode,
      baseline: Math.max(baseline, rate),
      usage: lowerReferences(references, outcome.usage),
      runUsage: outcome.usage,
      verdict: { kind: "accepted", rate },
      runAt,
    });
  }
  return keep({ kind: "accepted", rate });
}

// Whether a verdict lets a change through.
export function verdictPasses(verdict: SuiteVerdict): boolean {
  return verdict.kind === "first-baseline" || verdict.kind === "accepted" || verdict.kind === "report";
}

// Whether a stored record still vouches for the suite: judged under the
// current fingerprint, and passing.
export function recordGate(record: EvalRecord | undefined, fingerprint: string): { readonly ok: boolean; readonly reason: string } {
  if (record === undefined) return { ok: false, reason: "no record: run the suite in full mode to set a reference" };
  if (record.fingerprint !== fingerprint) return { ok: false, reason: "stale: a covered file changed since the record was written" };
  if (!record.passing) return { ok: false, reason: `not passing: the last verdict is ${record.verdict.kind}` };
  return { ok: true, reason: "current and passing" };
}

// The planned dollars of a run: each case's mean stored dollars times its
// planned runs. A case with no history has no estimate.
export function estimateRun(
  suite: EvalSuite,
  mode: EvalMode,
  history: readonly CaseUsage[],
): { readonly dollars: number; readonly unknown: readonly string[] } {
  let dollars = 0;
  const unknown: string[] = [];
  for (const evalCase of suite.cases) {
    const known = history.find((entry) => entry.case === evalCase.id);
    if (known === undefined) unknown.push(evalCase.id);
    else dollars += known.dollars * RUNS_OF[mode];
  }
  return Object.freeze({ dollars, unknown: Object.freeze(unknown) });
}

export function percent(rate: number): string {
  return `${Number.isInteger(rate) ? rate : rate.toFixed(1)}%`;
}

// One line per reason, for a person.
export function reasonLines(reasons: readonly DegradedReason[]): string[] {
  return reasons.map((reason) =>
    reason.kind === "pass-rate"
      ? `pass rate ${percent(reason.rate)} dropped ${reason.drop.toFixed(1)} points below ${percent(reason.baseline)} (tolerance ${reason.tolerance})`
      : `${reason.case}: ${reason.kind} ${reason.kind === "cost" ? `$${reason.value.toFixed(4)}` : Math.round(reason.value)} is ${reason.rise.toFixed(1)}% over its reference (tolerance ${reason.tolerance}%)`,
  );
}
