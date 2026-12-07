import { describe, expect, it } from "vitest";
import { EvalCase, EvalSuite, suiteSettingsOf } from "../src/suite.js";
import { SETTINGS, WORKFLOW, evalCase } from "./helpers.js";

const base = {
  id: "fix-sum",
  task: "Add a field.",
  start: "build",
  end: "build",
  seeds: { plan: "/p.md" },
  checks: [{ stage: "build", check: "tests" }],
  timeoutSeconds: 60,
  repo: undefined,
};

describe("suite settings", () => {
  it("has no defaults", () => {
    const result = suiteSettingsOf({ tolerance: 5, mode: "full", tokenTolerance: undefined, costTolerance: 25 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("token-tolerance");
  });

  it("refuses a tolerance outside 0 to 100 and an unknown mode", () => {
    expect(suiteSettingsOf({ tolerance: 101, mode: "full", tokenTolerance: 1, costTolerance: 1 }).ok).toBe(false);
    expect(suiteSettingsOf({ tolerance: 1, mode: "slow", tokenTolerance: 1, costTolerance: 1 }).ok).toBe(false);
    expect(suiteSettingsOf({ tolerance: 12, mode: "quick", tokenTolerance: 25, costTolerance: 25 }).ok).toBe(true);
  });
});

describe("eval case", () => {
  it("computes the skipped stages from its start", () => {
    const made = evalCase("x");
    expect(made.startStage).toBe("build");
    expect(made.skippedStages).toEqual(["spec", "plan"]);
    expect(made.endStage).toBe("build");
  });

  it("starts at the first stage when no start is named", () => {
    const made = EvalCase.of({ ...base, start: undefined, end: undefined, seeds: {} }, WORKFLOW);
    expect(made.ok && made.value.startStage).toBe("spec");
  });

  it.each([
    [{ id: "Bad_Id" }, "id"],
    [{ task: "  " }, "task"],
    [{ timeoutSeconds: 0 }, "timeout-seconds"],
    [{ start: "release" }, '"start"'],
    [{ end: "spec" }, "before its start"],
    [{ checks: [] }, "at least one check"],
    [{ checks: [{ stage: "build", check: "lint" }] }, "does not hold"],
    [{ checks: [{ stage: "plan", check: "review" }] }, "never runs"],
    [{ checks: [{ stage: "build", check: "tests" }, { stage: "build", check: "tests" }] }, "twice"],
    [{ seeds: {} }, "seeds no document"],
  ])("refuses %o", (override, message) => {
    const made = EvalCase.of({ ...base, ...override }, WORKFLOW);
    expect(made.ok).toBe(false);
    if (!made.ok) expect(made.error.message).toContain(message);
  });
});

describe("eval suite", () => {
  it("refuses an empty suite and a duplicate case", () => {
    expect(EvalSuite.of({ name: "s", workflow: WORKFLOW, settings: SETTINGS, cases: [] }).ok).toBe(false);
    expect(EvalSuite.of({ name: "s", workflow: WORKFLOW, settings: SETTINGS, cases: [evalCase("a"), evalCase("a")] }).ok).toBe(false);
  });

  it("narrows to named cases and refuses an unknown one", () => {
    const suite = EvalSuite.of({ name: "s", workflow: WORKFLOW, settings: SETTINGS, cases: [evalCase("a"), evalCase("b")] });
    if (!suite.ok) throw new Error();
    const only = suite.value.only(["b"]);
    expect(only.ok && only.value.cases.map((c) => c.id)).toEqual(["b"]);
    expect(suite.value.only(["c"]).ok).toBe(false);
  });
});
