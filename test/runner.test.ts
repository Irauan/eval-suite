import { describe, expect, it } from "vitest";
import { judgeSuite, SuiteOutcome, CaseRun } from "../src/outcome.js";
import { runSuite } from "../src/runner.js";
import { EvalSuite } from "../src/suite.js";
import { SETTINGS, WORKFLOW, evalCase, fakeAdapter, passing, suiteOf, usage } from "./helpers.js";

const FP = "c".repeat(64);
const now = () => new Date("2026-12-01T00:00:00.000Z");

async function referenced(dollars: number) {
  const suite = suiteOf(["a"]);
  const runs = [1, 2, 3].map((run) =>
    CaseRun.of({ case: "a", run, end: "completed", checks: [{ stage: "build", check: "tests", verdict: "pass" }], tokens: usage(dollars).calls, dollars }),
  );
  const outcome = SuiteOutcome.of(suite, runs, "full");
  if (!outcome.ok) throw new Error();
  return judgeSuite(outcome.value, undefined, SETTINGS, FP, now());
}

describe("runSuite", () => {
  it("runs each case three times in full mode, each in a fresh working copy", async () => {
    const adapter = fakeAdapter(passing());
    const result = await runSuite({ suite: suiteOf(["a", "b"]), adapter, fingerprint: FP, now });
    expect(adapter.requests.map((r) => `${r.caseId}#${r.run}`)).toEqual(["a#1", "a#2", "a#3", "b#1", "b#2", "b#3"]);
    expect(new Set(adapter.requests.map((r) => r.workdir)).size).toBe(6);
    expect(result.record.verdict.kind).toBe("first-baseline");
    expect(result.outcome.passRate).toBe(100);
  });

  it("runs once per case in quick mode", async () => {
    const adapter = fakeAdapter(passing());
    await runSuite({ suite: suiteOf(["a"]), adapter, fingerprint: FP, mode: "quick", now });
    expect(adapter.requests).toHaveLength(1);
  });

  it("passes no cost cap without a reference, and reference +25% with one", async () => {
    const first = fakeAdapter(passing());
    await runSuite({ suite: suiteOf(["a"]), adapter: first, fingerprint: FP, now });
    expect(first.requests[0]!.costCapUsd).toBeUndefined();
    const second = fakeAdapter(passing(0.4));
    await runSuite({ suite: suiteOf(["a"]), adapter: second, fingerprint: FP, previous: await referenced(0.4), now });
    expect(second.requests[0]!.costCapUsd).toBeCloseTo(0.5);
  });

  it("aborts a run whose live usage passes its cost stop, and stops the eval run", async () => {
    let aborted = false;
    const adapter = fakeAdapter(async (request, context) => {
      context.reportUsage(usage(0.3));
      context.reportUsage(usage(0.6));
      aborted = context.signal.aborted;
      return { end: "completed", checks: request.checks.map((c) => ({ ...c, verdict: "pass" as const })), usage: usage(0.6) };
    });
    const result = await runSuite({ suite: suiteOf(["a", "b"]), adapter, fingerprint: FP, previous: await referenced(0.4), now });
    expect(aborted).toBe(true);
    expect(adapter.requests).toHaveLength(1);
    expect(result.outcome.runs[0]!.end).toBe("capped");
    expect(result.record.verdict.kind).toBe("degraded");
  });

  it("ends a run that outlives its timeout as timeout", async () => {
    // A 1-second timeout: the adapter waits for the abort signal.
    const made = EvalSuite.of({ name: "demo", workflow: WORKFLOW, settings: SETTINGS, cases: [evalCase("a", { timeoutSeconds: 1 })] });
    if (!made.ok) throw new Error(made.error.message);
    const adapter = fakeAdapter(
      (_request, context) =>
        new Promise((resolve) => {
          context.signal.addEventListener("abort", () => resolve({ end: "completed", checks: [], usage: usage(0) }));
        }),
    );
    const result = await runSuite({ suite: made.value, adapter, fingerprint: FP, mode: "quick", now });
    expect(result.outcome.runs[0]!.end).toBe("timeout");
    expect(result.outcome.runs[0]!.passed).toBe(false);
  }, 10_000);

  it("turns a throwing adapter into an errored run, not a crash", async () => {
    const adapter = fakeAdapter(async () => {
      throw new Error("spawn ENOENT");
    });
    const result = await runSuite({ suite: suiteOf(["a"]), adapter, fingerprint: FP, mode: "quick", now });
    expect(result.outcome.runs[0]!.end).toBe("error");
    expect(result.record.verdict).toMatchObject({ kind: "errored", reason: "spawn ENOENT" });
  });

  it("keeps evidence only for failed runs", async () => {
    let count = 0;
    const adapter = fakeAdapter(async (request) => {
      count++;
      const verdict = count === 2 ? ("fail" as const) : ("pass" as const);
      return {
        end: "completed",
        checks: request.checks.map((c) => ({ ...c, verdict })),
        usage: usage(0.1),
        evidence: { files: [{ path: "events.jsonl", text: `run ${count}` }] },
      };
    });
    const result = await runSuite({ suite: suiteOf(["a"]), adapter, fingerprint: FP, now });
    expect(result.evidence).toEqual([{ case: "a", run: 2, evidence: { files: [{ path: "events.jsonl", text: "run 2" }] } }]);
  });

  it("prices usage with a table when the adapter gives no dollars", async () => {
    const adapter = fakeAdapter(async (request) => ({
      end: "completed",
      checks: request.checks.map((c) => ({ ...c, verdict: "pass" as const })),
      usage: { calls: [{ model: "m", tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheCreation: 0 } }, { model: "x", tokens: { input: 1, output: 0, cacheRead: 0, cacheCreation: 0 } }] },
    }));
    const result = await runSuite({
      suite: suiteOf(["a"]),
      adapter,
      fingerprint: FP,
      mode: "quick",
      prices: { m: { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75 } },
      now,
    });
    expect(result.outcome.dollars).toBeCloseTo(3);
    expect(result.unpriced).toEqual(["x"]);
  });
});
