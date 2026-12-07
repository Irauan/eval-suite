import { describe, expect, it } from "vitest";
import {
  CaseRun,
  type CaseRunFields,
  EvalRecord,
  SuiteOutcome,
  costStops,
  estimateRun,
  fingerprintOf,
  judgeSuite,
  lowerReferences,
  recordGate,
} from "../src/outcome.js";
import type { EvalMode } from "../src/suite.js";
import { SETTINGS, suiteOf } from "./helpers.js";

const FP = "a".repeat(64);
const AT = new Date("2026-10-27T14:05:04.447Z");

function run(caseId: string, number: number, fields: Partial<CaseRunFields> = {}): CaseRun {
  return CaseRun.of({
    case: caseId,
    run: number,
    end: "completed",
    checks: [{ stage: "build", check: "tests", verdict: "pass" }],
    tokens: [{ model: "m", tokens: { input: 100, output: 0, cacheRead: 0, cacheCreation: 0 } }],
    dollars: 1,
    ...fields,
  });
}

function outcome(runs: CaseRun[], mode: EvalMode = "full", ids = ["a", "b"]) {
  const made = SuiteOutcome.of(suiteOf(ids), runs, mode);
  if (!made.ok) throw new Error(made.error.message);
  return made.value;
}

function fullPass(dollars = 1, tokens = 100) {
  const tokenList = [{ model: "m", tokens: { input: tokens, output: 0, cacheRead: 0, cacheCreation: 0 } }];
  return ["a", "b"].flatMap((id) => [1, 2, 3].map((n) => run(id, n, { dollars, tokens: tokenList })));
}

function firstBaseline() {
  return judgeSuite(outcome(fullPass()), undefined, SETTINGS, FP, AT);
}

describe("case runs and outcomes", () => {
  it("passes a run only when every listed check passes, and treats unreported checks as not run", () => {
    const made = SuiteOutcome.of(suiteOf(["a"]), [1, 2, 3].map((n) => run("a", n, { checks: [] })), "full");
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value.runs[0]!.checks[0]!.verdict).toBe("not-run");
    expect(made.value.passRate).toBe(0);
  });

  it("computes pass rate and mean usage per case", () => {
    const runs = fullPass();
    runs[0] = run("a", 1, { checks: [{ stage: "build", check: "tests", verdict: "fail" }], dollars: 4 });
    const result = outcome(runs);
    expect(result.passRate).toBeCloseTo((5 / 6) * 100);
    expect(result.usage.find((u) => u.case === "a")!.dollars).toBeCloseTo(2);
  });

  it("needs exactly the runs of its mode", () => {
    expect(SuiteOutcome.of(suiteOf(["a"]), [run("a", 1)], "full").ok).toBe(false);
    expect(SuiteOutcome.of(suiteOf(["a"]), [run("a", 1)], "quick").ok).toBe(true);
  });

  it("lets a capped run end the outcome early", () => {
    const made = SuiteOutcome.of(suiteOf(["a", "b"]), [run("a", 1), run("a", 2, { end: "capped" })], "full");
    expect(made.ok).toBe(true);
  });
});

describe("judgeSuite", () => {
  it("sets the first baseline from a full run of 100%", () => {
    const record = firstBaseline();
    expect(record.verdict.kind).toBe("first-baseline");
    expect(record.baseline).toBe(100);
    expect(record.passing).toBe(true);
  });

  it("gives no-reference for a full run below 100% with no reference, and report for a quick run", () => {
    const runs = fullPass();
    runs[0] = run("a", 1, { checks: [{ stage: "build", check: "tests", verdict: "fail" }] });
    expect(judgeSuite(outcome(runs), undefined, SETTINGS, FP, AT).verdict.kind).toBe("no-reference");
    expect(judgeSuite(outcome([run("a", 1), run("b", 1)], "quick"), undefined, SETTINGS, FP, AT).verdict.kind).toBe("report");
  });

  it("degrades on a pass-rate drop beyond the tolerance", () => {
    const runs = fullPass();
    runs[0] = run("a", 1, { checks: [{ stage: "build", check: "tests", verdict: "fail" }] });
    const record = judgeSuite(outcome(runs), firstBaseline(), { ...SETTINGS, tolerance: 12 }, FP, AT);
    expect(record.verdict.kind).toBe("degraded");
  });

  it("accepts a drop within the tolerance", () => {
    const runs = fullPass();
    runs[0] = run("a", 1, { checks: [{ stage: "build", check: "tests", verdict: "fail" }] });
    const record = judgeSuite(outcome(runs), firstBaseline(), { ...SETTINGS, tolerance: 20 }, FP, AT);
    expect(record.verdict.kind).toBe("accepted");
    // A run below 100% never moves a reference.
    expect(record.usage).toEqual(firstBaseline().usage);
  });

  it("degrades on a cost rise beyond 25% and names the case", () => {
    const record = judgeSuite(outcome(fullPass(1.3)), firstBaseline(), SETTINGS, FP, AT);
    expect(record.verdict.kind).toBe("degraded");
    if (record.verdict.kind !== "degraded") return;
    expect(record.verdict.reasons.map((r) => r.kind)).toEqual(["cost", "cost"]);
    expect(judgeSuite(outcome(fullPass(1.25)), firstBaseline(), SETTINGS, FP, AT).verdict.kind).toBe("accepted");
  });

  it("degrades on a token rise beyond its tolerance", () => {
    const record = judgeSuite(outcome(fullPass(1, 200)), firstBaseline(), SETTINGS, FP, AT);
    expect(record.verdict.kind).toBe("degraded");
  });

  it("lowers references after an accepted full run, never raises them", () => {
    const record = judgeSuite(outcome(fullPass(0.8, 90)), firstBaseline(), SETTINGS, FP, AT);
    expect(record.verdict.kind).toBe("accepted");
    expect(record.usage[0]!.tokens).toBe(90);
    expect(record.usage[0]!.dollars).toBeCloseTo(0.8);
    expect(lowerReferences([{ case: "a", tokens: 10, dollars: 1 }], [{ case: "a", tokens: 20, dollars: 0.5 }])).toEqual([
      { case: "a", tokens: 10, dollars: 0.5 },
    ]);
  });

  it("turns a capped run into a degraded cost verdict that keeps references", () => {
    const capped = outcome([run("a", 1), run("a", 2, { end: "capped", dollars: 1.4 })]);
    const record = judgeSuite(capped, firstBaseline(), SETTINGS, FP, AT);
    expect(record.verdict.kind).toBe("degraded");
    if (record.verdict.kind === "degraded") expect(record.verdict.reasons[0]).toMatchObject({ kind: "cost", case: "a", value: 1.4 });
    expect(record.usage).toEqual(firstBaseline().usage);
  });

  it("gives errored for an infra failure and keeps references", () => {
    const runs = fullPass();
    runs[2] = run("a", 3, { end: "error", error: "claude did not start" });
    const record = judgeSuite(outcome(runs), firstBaseline(), SETTINGS, FP, AT);
    expect(record.verdict).toMatchObject({ kind: "errored", errored: 1, reason: "claude did not start" });
  });
});

describe("cost stops", () => {
  it("caps each case at its reference plus the cost tolerance", () => {
    const stops = costStops(firstBaseline(), SETTINGS);
    expect(stops.get("a")).toBeCloseTo(1.25);
  });

  it("sets no stop without a 100% reference", () => {
    expect(costStops(undefined, SETTINGS).size).toBe(0);
    expect(costStops({ referenced: false, usage: [{ case: "a", tokens: 1, dollars: 1 }] }, SETTINGS).size).toBe(0);
  });
});

describe("records", () => {
  it("round-trips through JSON", () => {
    const record = firstBaseline();
    const parsed = EvalRecord.parse(JSON.parse(JSON.stringify(record.toJSON())));
    expect(parsed.ok && parsed.value.toJSON()).toEqual(record.toJSON());
  });

  it("refuses a broken record", () => {
    expect(EvalRecord.parse({ fingerprint: "nope" }).ok).toBe(false);
    expect(EvalRecord.parse({ ...firstBaseline().toJSON(), baseline: null }).ok).toBe(false);
  });

  it("gates on a current fingerprint and a passing verdict", () => {
    expect(recordGate(undefined, FP).ok).toBe(false);
    expect(recordGate(firstBaseline(), "b".repeat(64)).reason).toContain("stale");
    expect(recordGate(firstBaseline(), FP).ok).toBe(true);
  });
});

describe("fingerprint and estimate", () => {
  it("does not depend on file order, and refuses a duplicate", () => {
    const files = [
      { path: "b.md", sha256: "2" },
      { path: "a.md", sha256: "1" },
    ];
    expect(fingerprintOf(files)).toBe(fingerprintOf([...files].reverse()));
    expect(fingerprintOf(files)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => fingerprintOf([files[0]!, files[0]!])).toThrow();
  });

  it("estimates the planned dollars and names cases with no history", () => {
    const estimate = estimateRun(suiteOf(["a", "b"]), "full", [{ case: "a", tokens: 1, dollars: 0.5 }]);
    expect(estimate.dollars).toBeCloseTo(1.5);
    expect(estimate.unknown).toEqual(["b"]);
  });
});
