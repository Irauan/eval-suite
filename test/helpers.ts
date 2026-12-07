import type { CaseRunContext, CaseRunReport, CaseRunRequest, WorkflowAdapter, WorkflowDescription } from "../src/adapter.js";
import { EvalCase, EvalSuite, type SuiteSettings } from "../src/suite.js";

export const WORKFLOW: WorkflowDescription = {
  id: "demo",
  stages: [
    { id: "spec", checks: [{ id: "review", kind: "judge" }, { id: "approval", kind: "human" }] },
    { id: "plan", checks: [{ id: "review", kind: "judge" }] },
    { id: "build", checks: [{ id: "tests", kind: "deterministic" }, { id: "review", kind: "judge" }] },
  ],
};

export const SETTINGS: SuiteSettings = { tolerance: 0, mode: "full", tokenTolerance: 25, costTolerance: 25 };

export function evalCase(id: string, overrides: Partial<Parameters<typeof EvalCase.of>[0]> = {}): EvalCase {
  const made = EvalCase.of(
    {
      id,
      task: `Task of ${id}`,
      start: "build",
      end: "build",
      seeds: { spec: "/seeds/spec.md", plan: "/seeds/plan.md" },
      checks: [{ stage: "build", check: "tests" }],
      timeoutSeconds: 5,
      repo: undefined,
      ...overrides,
    },
    WORKFLOW,
  );
  if (!made.ok) throw new Error(made.error.message);
  return made.value;
}

export function suiteOf(ids: readonly string[], settings: SuiteSettings = SETTINGS): EvalSuite {
  const made = EvalSuite.of({ name: "demo", workflow: WORKFLOW, settings, cases: ids.map((id) => evalCase(id)) });
  if (!made.ok) throw new Error(made.error.message);
  return made.value;
}

export type Script = (request: CaseRunRequest, context: CaseRunContext) => Promise<CaseRunReport>;

export function fakeAdapter(script: Script): WorkflowAdapter & { requests: CaseRunRequest[] } {
  const requests: CaseRunRequest[] = [];
  return {
    name: "fake",
    requests,
    describe: () => WORKFLOW,
    runCase: (request, context) => {
      requests.push(request);
      return script(request, context);
    },
  };
}

export function usage(dollars: number, tokens = 1000) {
  return { calls: [{ model: "m", tokens: { input: tokens, output: 0, cacheRead: 0, cacheCreation: 0 } }], dollars };
}

export function passing(dollars = 0.1, tokens = 1000): Script {
  return async (request) => ({
    end: "completed",
    checks: request.checks.map((check) => ({ ...check, verdict: "pass" as const })),
    usage: usage(dollars, tokens),
  });
}
