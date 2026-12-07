import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkflowDescription } from "../src/adapter.js";
import { EvalRecord, recordGate } from "../src/outcome.js";
import { runSuite } from "../src/runner.js";
import { coveredFiles, loadSuite, readEvidence, readRecord, runIdOf, saveRun, suiteFingerprint, writeRecord } from "../src/store.js";

const TOY: WorkflowDescription = {
  id: "toy",
  stages: [
    { id: "plan", checks: [{ id: "plan-review", kind: "judge" }] },
    { id: "build", checks: [{ id: "tests", kind: "deterministic" }] },
  ],
};

let root: string;
const suiteFolder = () => join(root, "examples", "toy", "evals");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "eval-suite-store-"));
  await cp(join(import.meta.dirname, "..", "examples"), join(root, "examples"), { recursive: true });
  await rm(join(suiteFolder(), "record.json"), { force: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loadSuite", () => {
  it("loads the toy suite with its cases, seeds, and repos", async () => {
    const loaded = await loadSuite(suiteFolder(), TOY);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const { suite } = loaded.value;
    expect(suite.name).toBe("toy");
    expect(suite.cases.map((c) => c.id)).toEqual(["add-greeting", "fix-sum"]);
    expect(suite.cases[1]!.skippedStages).toEqual(["plan"]);
    expect(suite.cases[1]!.repo).toBe(join(suiteFolder(), "fix-sum", "repo"));
    expect(suite.covers).toEqual(["examples/toy/adapter.mjs"]);
  });

  it("refuses an unknown key and a seed outside the case folder", async () => {
    const file = join(suiteFolder(), "fix-sum", "case.yaml");
    const original = await readFile(file, "utf8");
    await writeFile(file, `${original}\nretries: 2\n`);
    expect((await loadSuite(suiteFolder(), TOY)).ok).toBe(false);
    await writeFile(file, original.replace("seeds/plan.md", "../../../../etc/passwd"));
    const refused = await loadSuite(suiteFolder(), TOY);
    expect(!refused.ok && refused.error.message).toContain('the seed "plan"');
  });
});

describe("fingerprint", () => {
  it("covers the suite folder and the covers globs, never the record", async () => {
    const loaded = await loadSuite(suiteFolder(), TOY);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const paths = (await coveredFiles(loaded.value, root)).map((file) => file.path);
    expect(paths).toContain("examples/toy/adapter.mjs");
    expect(paths).toContain("examples/toy/evals/fix-sum/seeds/plan.md");
    expect(paths).not.toContain("examples/toy/prices.json");
  });

  it("goes stale when a covered file changes", async () => {
    const loaded = await loadSuite(suiteFolder(), TOY);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const before = await suiteFingerprint(loaded.value, root);
    await writeFile(join(root, "examples", "toy", "prices.json"), "{}");
    expect(await suiteFingerprint(loaded.value, root)).toBe(before);
    await writeFile(join(suiteFolder(), "fix-sum", "seeds", "plan.md"), "# A new plan\n");
    expect(await suiteFingerprint(loaded.value, root)).not.toBe(before);
  });
});

describe("records and runs on disk", () => {
  it("runs the toy suite, stores the record, and keeps failed-run evidence", async () => {
    const adapter = (await import(pathToFileURL(join(root, "examples", "toy", "adapter.mjs")).href)).default;
    const loaded = await loadSuite(suiteFolder(), TOY);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const fingerprint = await suiteFingerprint(loaded.value, root);
    const first = await runSuite({ suite: loaded.value.suite, adapter, fingerprint });
    await writeRecord(suiteFolder(), first.record);
    const stored = await readRecord(suiteFolder());
    expect(stored.ok && stored.value?.verdict.kind).toBe("first-baseline");
    expect(stored.ok && recordGate(stored.value, fingerprint).ok).toBe(true);

    process.env.TOY_BREAK = "1";
    try {
      const broken = await runSuite({ suite: loaded.value.suite, adapter, fingerprint, previous: first.record });
      expect(broken.record.verdict.kind).toBe("degraded");
      const runsFolder = join(root, ".eval-runs");
      const runId = runIdOf(broken.record.runAt);
      const path = await saveRun({ runsFolder, suite: "toy", runId, record: broken.record, outcome: broken.outcome, evidence: broken.evidence });
      const details = JSON.parse(await readFile(path, "utf8"));
      expect(details.runs).toHaveLength(6);
      const files = await readEvidence(runsFolder, "toy", runId, "fix-sum", 2);
      expect(files.map((file) => file.path)).toEqual(["checks/build/tests.log"]);
      expect(files[0]!.text).toContain("AssertionError");
    } finally {
      delete process.env.TOY_BREAK;
    }
  }, 30_000);

  it("reads a record written by the original harness (extra override field)", () => {
    const parsed = EvalRecord.parse({
      fingerprint: "6".repeat(64),
      mode: "full",
      baseline: 100,
      usage: [{ case: "a", tokens: 176634.33, dollars: 0.2069 }],
      "run-usage": [{ case: "a", tokens: 178072.33, dollars: 0.2171 }],
      verdict: { kind: "accepted", rate: 100 },
      override: null,
      "run-at": "2026-10-27T14:05:04.447Z",
    });
    expect(parsed.ok).toBe(true);
  });
});
