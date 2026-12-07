// The ports between the engine and the system under eval.
//
// The engine knows nothing about how a workflow runs. A `WorkflowAdapter`
// describes the workflow's stages and checks, and runs one case once in a
// fresh working copy the engine prepared. The engine owns everything else:
// validation of cases against the description, repetition, timeouts, the
// cost stop, scoring, references, and the stored evidence.

export type CheckKind = "deterministic" | "judge" | "human";

export type CheckDescription = { readonly id: string; readonly kind: CheckKind };

export type StageDescription = { readonly id: string; readonly checks: readonly CheckDescription[] };

// What a workflow holds: its stages in run order, each with its checks.
export type WorkflowDescription = { readonly id: string; readonly stages: readonly StageDescription[] };

export type CheckVerdict = "pass" | "fail" | "not-run";

export type CheckOutcome = { readonly stage: string; readonly check: string; readonly verdict: CheckVerdict };

export type TokenCounts = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheCreation: number;
};

export const NO_TOKENS: TokenCounts = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });

export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheCreation: a.cacheCreation + b.cacheCreation,
  };
}

// The tokens one model used.
export type ModelTokens = { readonly model: string; readonly tokens: TokenCounts };

// Usage so far in a case run. `dollars` is optional: when the adapter does
// not price its own calls, the engine prices `calls` with its price table.
export type UsageSnapshot = { readonly calls: readonly ModelTokens[]; readonly dollars?: number };

// Files a failed run keeps for the judge and for a person: logs, stage
// outputs, check results. Paths are relative, with `/`.
export type Evidence = { readonly files: readonly { readonly path: string; readonly text: string }[] };

export type CaseRunRequest = {
  readonly suite: string;
  readonly caseId: string;
  // 1-based run number within this eval run.
  readonly run: number;
  readonly task: string;
  // The stage the case starts at, and the stages it skips before it.
  readonly startStage: string;
  readonly skippedStages: readonly string[];
  // The stage after whose checks the run ends; undefined runs to the end.
  readonly endStage: string | undefined;
  // Seed documents standing in for the outputs of the skipped stages:
  // output id to absolute path.
  readonly seeds: Readonly<Record<string, string>>;
  // A fresh copy of the case's seeded repo. The adapter may change it
  // freely; the engine removes it afterwards.
  readonly workdir: string;
  // The checks whose verdicts the run must report.
  readonly checks: readonly { readonly stage: string; readonly check: string }[];
  readonly timeoutMs: number;
  // The dollars this run may use before the engine stops it, if any.
  readonly costCapUsd: number | undefined;
  // Opaque per-case parameters from case.yaml, for the adapter alone.
  readonly params: Readonly<Record<string, unknown>>;
};

export type CaseRunContext = {
  // Aborted when the run passes its timeout or its cost cap. An adapter
  // must stop its work (kill its subprocess) when this fires.
  readonly signal: AbortSignal;
  // Report usage as it grows, so the engine can apply the cost stop while
  // the run is still going. Each call replaces the previous snapshot.
  readonly reportUsage: (usage: UsageSnapshot) => void;
  readonly log: (line: string) => void;
};

export type CaseRunReport = {
  // `completed` or `blocked`: the workflow reached a resting state.
  // `error`: the adapter could not run the case to a state.
  readonly end: "completed" | "blocked" | "error";
  readonly checks: readonly CheckOutcome[];
  readonly usage: UsageSnapshot;
  readonly evidence?: Evidence;
  readonly error?: string;
};

export interface WorkflowAdapter {
  readonly name: string;
  describe(): WorkflowDescription | Promise<WorkflowDescription>;
  runCase(request: CaseRunRequest, context: CaseRunContext): Promise<CaseRunReport>;
}
