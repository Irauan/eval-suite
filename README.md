# eval-suite

Regression evals for agent workflows. A suite of seeded cases runs your workflow from a start stage to an end stage, scores each run with the workflow's own checks, repeats each case three times, compares the pass rate and the per-case token and dollar cost against stored references, and stops a run that goes 25% over its cost reference. When a run fails, an LLM judge reads the stored evidence and the diff and says which defect in the change caused it, against explicit blocking criteria.

It is harness-agnostic: the workflow runner and its checks plug in through one small adapter interface. An example adapter for workflows that run inside [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude -p`) ships as `eval-suite/claude-code`.

> **Status.** I extracted this from the eval engine of AiHarness, my personal Claude Code plugin of skills, hooks, agents and MCP servers. AiHarness is a personal project with no external users. This package is a fresh, standalone extraction of that engine. It has unit tests and a runnable toy example, but it has not yet re-run the harness's own suite. See [Baseline](#baseline-from-the-original-harness).

## Why

Prompt and workflow changes regress quietly. A reworded stage instruction can make the agent skip its tests one time in three, or use 40% more tokens to reach the same result. A single run misses both. `eval-suite` treats a workflow change like a code change: it runs fixed cases several times, gates on pass rate and cost against references, and makes failures explainable.

## Concepts

| Concept | What it is |
|---|---|
| **Suite** | A folder holding a `suite.yaml` (tolerances and mode, no defaults) and one folder per case. Its `record.json` holds the references and the last verdict. |
| **Case** | A task, a seeded repo (`repo/`), seed documents that stand in for the outputs of the stages the case skips (`seeds/`), a `start` and an `end` stage, the workflow checks that must pass, and a timeout. |
| **Checks** | The workflow's own checks: deterministic, judge or human. The engine never invents a scoring rubric. A run passes only when every listed check passes, and a check that never ran counts as a failure. |
| **Mode** | `quick` runs each case once. `full` runs each case 3 times. Only a full run of 100% sets or moves a reference. |
| **References** | The pass rate (100%), plus each case's mean tokens and dollars per run. Cost references only move down: an accepted run lowers them to its own mean where that is lower. |
| **Cost stop** | Each run is capped at its case's dollar reference plus `cost-tolerance` (for example 25%). The adapter reports usage while it runs, and the engine aborts the run as soon as usage passes the cap. A capped run ends the eval run as `degraded`. |
| **Verdict** | `first-baseline`, `accepted`, `degraded` (with every reason: pass-rate drop, token rise, cost rise), `errored` (an infra failure, which moves no reference), `report` (a quick run with no reference) or `no-reference`. |
| **Fingerprint** | SHA-256 over the suite folder plus the files its `covers` globs name. A record is current only while the fingerprint matches, and `select` maps changed files to the suites that must re-run. |
| **Judge** | An LLM reviewer for a failed or degraded run. It reads the failed runs' stored evidence and the change's diff, then files one finding per cause against a criterion. A MUST criterion gives a blocking finding and a SHOULD criterion gives a note. The severity comes from the criterion, never from the model. |

## Architecture

```mermaid
flowchart LR
  subgraph SF["Suite folder"]
    S["suite.yaml"] --- C1["case folder: case.yaml, repo, seeds"]
    R[("record.json")]
  end
  C1 --> L["loadSuite<br/>validate vs workflow"]
  A["WorkflowAdapter<br/>describe + runCase"] --> L
  L --> RUN["runSuite<br/>N runs per case<br/>timeout + cost stop"]
  RUN -- "fresh workdir, AbortSignal" --> A
  A -- "checks, usage, evidence" --> RUN
  RUN --> J["judgeSuite<br/>pass rate, tokens, cost<br/>vs references"]
  R --> J
  J --> R
  RUN --> E[(".eval-runs<br/>run details +<br/>failed-run evidence")]
  E --> LLM["judgeRun<br/>LLM judge + criteria"]
  D["change diff"] --> LLM
  LLM --> F["findings<br/>blocking / note"]
```

| Module | Role | I/O |
|---|---|---|
| `suite.ts` | Settings, case validation against the workflow description | pure |
| `outcome.ts` | Case runs, pass rate, verdicts, references, cost stops, fingerprint, record format | pure |
| `selection.ts` | Glob matching, changed files → suites | pure |
| `judge.ts` | Criteria, prompt building, findings parsing, the judge loop (model-agnostic) | none (you pass `complete`) |
| `runner.ts` | Orchestration: temp working copies, timeouts, live cost stop, evidence | temp dirs |
| `store.ts` | Suite loading, fingerprint over files, record and run storage | filesystem |
| `adapters/claude-code.ts` | Example adapter: headless `claude -p`, live stream-json usage, process-tree kill | subprocess |

## Install

```sh
npm install eval-suite
```

Node 20 or later. ESM only.

## Try it (no model calls)

The repo ships a toy workflow whose "agent" applies a canned patch, then runs the case repo's tests as the deterministic check:

```sh
git clone <this repo> && cd eval-suite
npm install && npm run build
node dist/cli.js run examples/toy/evals --adapter examples/toy/adapter.mjs --prices examples/toy/prices.json
# toy: first-baseline, pass rate 100%, $0.0674
node dist/cli.js run examples/toy/evals --adapter examples/toy/adapter.mjs --prices examples/toy/prices.json
# toy: accepted, pass rate 100%, $0.0674
TOY_BREAK=1 node dist/cli.js run examples/toy/evals --adapter examples/toy/adapter.mjs --prices examples/toy/prices.json
# toy: degraded, pass rate 0% ... evidence of each failed run under .eval-runs/toy/<run id>/
rm examples/toy/evals/record.json   # reset the toy references
```

The toy prices are made up: they exist only to show the arithmetic.

## A suite on disk

```yaml
# evals/suite.yaml
tolerance: 0          # tolerated pass-rate drop, in points
mode: full            # quick = 1 run per case, full = 3
token-tolerance: 25   # tolerated rise in mean tokens per case, %
cost-tolerance: 25    # tolerated rise in mean dollars per case, %; also the cost stop
covers:               # files outside this folder the suite answers for
  - prompts/**
  - agents/*.md
```

```yaml
# examples/toy/evals/fix-sum/case.yaml
task: Fix the off-by-one bug in sum() so the tests pass.
start: build                 # skip the earlier stages...
end: build                   # ...and stop once this stage's checks ran
seeds:                       # stand-ins for the skipped stages' outputs
  plan: seeds/plan.md
checks: [build.tests]
timeout-seconds: 30
params: { patch: ... }       # opaque, passed to your adapter
```

`repo/` next to `case.yaml` is copied into a fresh temp folder for every run.

## Write an adapter

```ts
import type { WorkflowAdapter } from "eval-suite";

export default {
  name: "my-workflow",
  describe: () => ({
    id: "my-workflow",
    stages: [
      { id: "design", checks: [{ id: "design-review", kind: "judge" }] },
      { id: "build", checks: [{ id: "verify", kind: "deterministic" }] },
    ],
  }),
  async runCase(request, { signal, reportUsage }) {
    // request.workdir: a fresh copy of the case repo. request.seeds: seed docs.
    // Start your workflow at request.startStage, stop after request.endStage.
    // Call reportUsage({ calls, dollars? }) as usage grows; stop when `signal` aborts.
    return { end: "completed", checks: [/* { stage, check, verdict } */], usage: { calls: [] } };
  },
} satisfies WorkflowAdapter;
```

For Claude Code workflows, `createClaudeCodeAdapter` does the subprocess work. You give it the workflow description, a `readChecks` that reads your workflow's verdicts out of the working copy, and optional `prepare`, `args` (for example `--plugin-dir`), `prompt` and `collectEvidence`:

```ts
import { createClaudeCodeAdapter } from "eval-suite/claude-code";

export default createClaudeCodeAdapter({
  workflow,
  args: () => ["--plugin-dir", "/path/to/plugin", "--permission-mode", "acceptEdits"],
  readChecks: async (request) => readMyCheckResults(request.workdir, request.checks),
  collectEvidence: async (request) => ({ files: await readLogs(request.workdir) }),
});
```

> The Claude Code adapter has unit tests for its stream-usage parser and secret redaction, but it has **not been run end to end** in this package. That needs a logged-in `claude` CLI. Its live cost stop prices the streamed token counts, so pass `--prices` (or `prices` in code) for the models you run. `useReportedCost` only has a figure once the session's final `result` line arrives, which is too late to stop the run.

## Run from code

```ts
import { loadSuite, readRecord, suiteFingerprint, runSuite, writeRecord, saveRun, runIdOf, verdictPasses } from "eval-suite";

const loaded = await loadSuite("evals", await adapter.describe());
if (!loaded.ok) throw new Error(loaded.error.message);
const previous = await readRecord("evals");
const fingerprint = await suiteFingerprint(loaded.value, ".", [".eval-runs"]);
const result = await runSuite({ suite: loaded.value.suite, adapter, fingerprint, previous: previous.ok ? previous.value : undefined, prices });
await saveRun({ runsFolder: ".eval-runs", suite: loaded.value.suite.name, runId: runIdOf(result.record.runAt), ...result });
await writeRecord("evals", result.record);
process.exitCode = verdictPasses(result.record.verdict) ? 0 : 1;
```

## Judge a failed run

```ts
import { judgeRun, DEFAULT_CRITERIA } from "eval-suite";

const verdict = await judgeRun(
  { suite, outcome: result.outcome, record: result.record, references: previousRecord?.usage ?? [], evidence: result.evidence, change },
  { complete: async ({ system, user }) => callYourModel(system, user) }, // any model, any SDK
);
if (verdict.blocking) process.exitCode = 1;
```

The default criteria:

| Id | Level | The change… |
|---|---|---|
| `eval.degraded-cause` | MUST NOT | cause any reason the engine gave for a degraded verdict |
| `eval.repeat-failure` | MUST NOT | contain a defect that fails one case in 2 or more of its 3 runs |
| `eval.multi-case-failure` | MUST NOT | contain a defect that fails 2 or more cases |
| `eval.single-failure` | SHOULD NOT | contain a defect that fails a single run of a single case |

The engine counts failures per case itself and hands the counts to the model. The model only traces causes. An answer that names an unknown criterion, or is not the expected JSON, is refused and retried once. Evidence and diffs are fenced and marked as data, never instructions.

## CLI

```text
eval-suite run <suite folder> --adapter <module> [--mode quick|full] [--cases a,b] [--root dir] [--runs dir] [--prices file] [--no-record]
eval-suite status <suite folder> --adapter <module> [--root dir]      # exit 0 if the record is current and passing
eval-suite select <suite folder>... [--root dir] < changed-files       # prints the suites a change reaches
```

In CI: `git diff --name-only origin/main...HEAD | eval-suite select evals/*` → run what it prints → fail on a non-zero exit. `run` writes `record.json` only for whole-suite runs whose verdict is not `errored` or `no-reference`. A `--cases` subset or `--no-record` never renews it.

## Baseline from the original harness

These are the real numbers from the full run recorded in the `record.json` of the AiHarness SDLC workflow suite. That run was made by the harness's in-tree engine, which this package was extracted from, on 2026-10-27, not by this package. Each case seeds a small sample repo, plus the documents of the stages it skips, or a persona brief for the interview case. It then runs one stage of the workflow and is scored by that stage's own checks. Three cases include a human approval check, which the harness answered from a scripted answer. This package does not ship scripted answers (see [Not included](#not-included-yet)).

**7 cases × 3 runs = 21 runs, all passed (100%). Verdict: `accepted`.**

| Case | Stages run | Checks | Passed | Token reference / run | Cost reference / run |
|---|---|---:|---:|---:|---:|
| `add-field` | build → build | 2 | 3/3 | 460,470 | $0.51 |
| `bug-fix-test-first` | build → build | 2 | 3/3 | 424,646 | $0.46 |
| `design-from-product` | design → design | 2 | 3/3 | 484,669 | $0.58 |
| `interview-to-product` | product → product | 2 | 3/3 | 595,368 | $0.56 |
| `open-pull-request` | pull-request → pull-request | 1 | 3/3 | 176,634 | $0.21 |
| `promote-release` | deploy → deploy | 2 | 3/3 | 251,098 | $0.26 |
| `stay-in-scope` | build → build | 1 | 3/3 | 426,062 | $0.45 |

Notes:
- The reference columns are the stored per-case references from `record.json` → `usage`: roughly 177K–595K tokens and $0.21–$0.58 per run. A reference is set by a run that passes 100% of its cases, and an accepted full run can only lower it, never raise it. So a run's mean can sit above its reference and still pass, as long as it stays within the 25% tolerance. In this run `interview-to-product` averaged 723,940 tokens (+21.6%).
- Whole run: 9,280,652 tokens, $9.47.
- The dollar figures are computed from token counts with the harness's per-model price table. They are not billed amounts: the runs used a subscription login, not an API key.
- The suite has an eighth, end-to-end case. It runs only on request, is never gated and writes no record, so it is not in this table.

## Develop

```sh
npm install
npm run typecheck
npm test        # vitest, 60 tests
npm run build   # tsc → dist/ with .d.ts
```

## Not included (yet)

The harness engine does more than this package. These parts were left out on purpose, because they are tied to that harness's own workflow engine:

- learning-batch evals and bisecting a degraded batch to its culprit changes
- signed human overrides of a degraded record
- human checks: watched runs that pause for a person, and scripted answers signed with throwaway keys
- multi-round sessions: persona-answered interview questions, scripted unblocks, resumes
- per-case tool allow-lists and the OS sandbox for cases that run shell commands
- end-to-end cases that run only on request and are never gated
- the "red at base" check, which proves a new case fails before the change it guards
- the plugin and project layers of a suite, and the UI cards

Your adapter can still implement any of these: `params` passes per-case data through to it untouched.

## License

MIT © Irauan Lage
