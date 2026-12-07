// The suite model: settings, cases, and their validation against the
// workflow a suite evaluates. Pure: no I/O.
//
// - A suite declares every setting; there are no defaults, so a suite
//   author always states the tolerance they accept:
//   - `tolerance`: the tolerated drop of the pass rate below its reference,
//     in percentage points, 0 to 100
//   - `mode`: `quick` (one run per case) or `full` (three runs per case)
//   - `tokenTolerance` and `costTolerance`: the tolerated rise of a case's
//     mean tokens or dollars over its reference, in percent. The cost
//     tolerance also sets the cost stop: a case run is aborted once its
//     dollars pass the case's reference by this much.
// - A case seeds a repo and the documents of the stages it skips, runs the
//   workflow from a start stage to an end stage, and lists the workflow's
//   own checks that must pass. It is refused when it names a stage or a
//   check the workflow does not hold, or a check that would never run.

import type { WorkflowDescription } from "./adapter.js";
import { type Result, err, ok } from "./result.js";

export type InvalidSuite = { readonly code: "invalid-suite"; readonly message: string };

function invalid(message: string): Result<never, InvalidSuite> {
  return err({ code: "invalid-suite", message });
}

export const EVAL_MODES = Object.freeze(["quick", "full"] as const);
export type EvalMode = (typeof EVAL_MODES)[number];

// The runs of each case in a mode.
export const RUNS_OF: Readonly<Record<EvalMode, 1 | 3>> = Object.freeze({ quick: 1, full: 3 });

export function evalModeOf(raw: unknown): EvalMode | undefined {
  return (EVAL_MODES as readonly unknown[]).includes(raw) ? (raw as EvalMode) : undefined;
}

export type SuiteSettings = {
  readonly tolerance: number;
  readonly mode: EvalMode;
  readonly tokenTolerance: number;
  readonly costTolerance: number;
};

export function suiteSettingsOf(raw: {
  tolerance: unknown;
  mode: unknown;
  tokenTolerance: unknown;
  costTolerance: unknown;
}): Result<SuiteSettings, InvalidSuite> {
  const { tolerance, tokenTolerance, costTolerance } = raw;
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 100) {
    return invalid(`The suite needs "tolerance" as percentage points from 0 to 100; there is no default.`);
  }
  const mode = evalModeOf(raw.mode);
  if (mode === undefined) {
    return invalid(`The suite needs "mode" as quick or full; there is no default.`);
  }
  for (const [name, value] of [
    ["token-tolerance", tokenTolerance],
    ["cost-tolerance", costTolerance],
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return invalid(`The suite needs "${name}" as a rise in percent of 0 or more; there is no default.`);
    }
  }
  return ok(Object.freeze({ tolerance, mode, tokenTolerance: tokenTolerance as number, costTolerance: costTolerance as number }));
}

export type CaseCheck = { readonly stage: string; readonly check: string };

export type EvalCaseFields = {
  id: string;
  task: unknown;
  start: unknown;
  end: unknown;
  // Output id to absolute path of its seed document.
  seeds: Readonly<Record<string, string>>;
  checks: readonly CaseCheck[];
  timeoutSeconds: unknown;
  // The absolute path of the seeded repo, or undefined for an empty one.
  repo: string | undefined;
  params?: Readonly<Record<string, unknown>>;
};

const CASE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export class EvalCase {
  readonly id: string;
  readonly task: string;
  readonly startStage: string;
  readonly skippedStages: readonly string[];
  readonly endStage: string | undefined;
  readonly seeds: Readonly<Record<string, string>>;
  readonly checks: readonly CaseCheck[];
  readonly timeoutSeconds: number;
  readonly repo: string | undefined;
  readonly params: Readonly<Record<string, unknown>>;

  private constructor(fields: Omit<EvalCase, never>) {
    this.id = fields.id;
    this.task = fields.task;
    this.startStage = fields.startStage;
    this.skippedStages = Object.freeze([...fields.skippedStages]);
    this.endStage = fields.endStage;
    this.seeds = Object.freeze({ ...fields.seeds });
    this.checks = Object.freeze(fields.checks.map((check) => Object.freeze({ stage: check.stage, check: check.check })));
    this.timeoutSeconds = fields.timeoutSeconds;
    this.repo = fields.repo;
    this.params = Object.freeze({ ...fields.params });
    Object.freeze(this);
  }

  // The case, validated against `workflow`.
  static of(fields: EvalCaseFields, workflow: WorkflowDescription): Result<EvalCase, InvalidSuite> {
    const where = `Eval case "${fields.id}"`;
    if (!CASE_ID.test(fields.id)) {
      return invalid(`${where} needs an id of lower-case letters, digits, and single hyphens.`);
    }
    if (typeof fields.task !== "string" || fields.task.trim().length === 0) {
      return invalid(`${where} needs a non-blank "task".`);
    }
    const timeout = fields.timeoutSeconds;
    if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0) {
      return invalid(`${where} needs "timeout-seconds" as a positive integer.`);
    }
    const order = workflow.stages.map((stage) => stage.id);
    if (order.length === 0) {
      return invalid(`${where} runs the workflow "${workflow.id}", which holds no stage.`);
    }
    const start = fields.start ?? order[0];
    if (typeof start !== "string" || !order.includes(start)) {
      return invalid(`${where} has a "start" that names no stage of "${workflow.id}".`);
    }
    const end = fields.end;
    if (end !== undefined && (typeof end !== "string" || !order.includes(end))) {
      return invalid(`${where} has an "end" that names no stage of "${workflow.id}".`);
    }
    if (end !== undefined && order.indexOf(end) < order.indexOf(start)) {
      return invalid(`${where} ends at "${end}", before its start "${start}".`);
    }
    const skipped = order.slice(0, order.indexOf(start));
    const reached = order.filter((stage) => !skipped.includes(stage) && (end === undefined || order.indexOf(stage) <= order.indexOf(end)));
    if (fields.checks.length === 0) {
      return invalid(`${where} needs at least one check that must pass.`);
    }
    const seen = new Set<string>();
    for (const { stage, check } of fields.checks) {
      const label = `${stage}.${check}`;
      if (seen.has(label)) return invalid(`${where} lists the check "${label}" twice.`);
      seen.add(label);
      const declared = workflow.stages.find((candidate) => candidate.id === stage);
      if (declared === undefined) return invalid(`${where} names the stage "${stage}", which "${workflow.id}" does not hold.`);
      if (!declared.checks.some((candidate) => candidate.id === check)) {
        return invalid(`${where} names the check "${label}", which "${workflow.id}" does not hold.`);
      }
      if (!reached.includes(stage)) {
        return invalid(`${where} names the check "${label}" of a stage the case never runs.`);
      }
    }
    if (skipped.length > 0 && Object.keys(fields.seeds).length === 0) {
      return invalid(`${where} starts at "${start}" and skips ${skipped.join(", ")}, but seeds no document for them.`);
    }
    return ok(
      new EvalCase({
        id: fields.id,
        task: fields.task,
        startStage: start,
        skippedStages: skipped,
        endStage: end as string | undefined,
        seeds: fields.seeds,
        checks: fields.checks,
        timeoutSeconds: timeout,
        repo: fields.repo,
        params: fields.params ?? {},
      }),
    );
  }
}

export class EvalSuite {
  readonly name: string;
  readonly workflow: WorkflowDescription;
  readonly settings: SuiteSettings;
  readonly cases: readonly EvalCase[];
  // Glob patterns, relative to the project root, of the files whose change
  // the suite must answer for. They feed its fingerprint and its selection.
  readonly covers: readonly string[];

  private constructor(fields: { name: string; workflow: WorkflowDescription; settings: SuiteSettings; cases: readonly EvalCase[]; covers: readonly string[] }) {
    this.name = fields.name;
    this.workflow = fields.workflow;
    this.settings = fields.settings;
    this.cases = Object.freeze([...fields.cases]);
    this.covers = Object.freeze([...fields.covers]);
    Object.freeze(this);
  }

  static of(fields: {
    name: string;
    workflow: WorkflowDescription;
    settings: SuiteSettings;
    cases: readonly EvalCase[];
    covers?: readonly string[];
  }): Result<EvalSuite, InvalidSuite> {
    if (fields.name.trim().length === 0) return invalid("A suite needs a name.");
    if (fields.cases.length === 0) return invalid(`The suite "${fields.name}" holds no case.`);
    const ids = new Set<string>();
    for (const evalCase of fields.cases) {
      if (ids.has(evalCase.id)) return invalid(`The suite "${fields.name}" holds the case "${evalCase.id}" twice.`);
      ids.add(evalCase.id);
    }
    return ok(new EvalSuite({ ...fields, covers: fields.covers ?? [] }));
  }

  case(id: string): EvalCase | undefined {
    return this.cases.find((evalCase) => evalCase.id === id);
  }

  // The same suite with only the named cases, or a refusal naming the
  // first unknown case.
  only(ids: readonly string[]): Result<EvalSuite, InvalidSuite> {
    const unknown = ids.find((id) => this.case(id) === undefined);
    if (unknown !== undefined) return invalid(`The suite "${this.name}" holds no case "${unknown}".`);
    return EvalSuite.of({ ...this, cases: this.cases.filter((evalCase) => ids.includes(evalCase.id)) });
  }
}
