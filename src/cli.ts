#!/usr/bin/env node
// eval-suite CLI.
//
//   eval-suite run <suite folder> --adapter <module> [--mode quick|full]
//              [--cases a,b] [--root <dir>] [--runs <dir>] [--prices <json>] [--no-record]
//   eval-suite status <suite folder> --adapter <module> [--root <dir>]
//   eval-suite select <suite folder>... [--root <dir>] < changed-files.txt
//
// The adapter module's default export is a WorkflowAdapter, or a function
// (sync or async) that answers one.

import { readFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import type { WorkflowAdapter } from "./adapter.js";
import { percent, reasonLines, recordGate, verdictPasses } from "./outcome.js";
import type { PriceTable } from "./pricing.js";
import { runSuite } from "./runner.js";
import { selectSuites } from "./selection.js";
import { SUITE_FILE, loadSuite, readRecord, runIdOf, saveRun, suiteFingerprint, writeRecord } from "./store.js";
import { evalModeOf } from "./suite.js";

type Flags = { positional: string[]; values: Map<string, string>; switches: Set<string> };

function parseArgs(argv: readonly string[]): Flags {
  const flags: Flags = { positional: [], values: new Map(), switches: new Set() };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) flags.positional.push(arg);
    else if (arg === "--no-record") flags.switches.add(arg);
    else {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value.`);
      flags.values.set(arg, value);
      index++;
    }
  }
  return flags;
}

async function loadAdapter(spec: string | undefined): Promise<WorkflowAdapter> {
  if (spec === undefined) throw new Error("--adapter <module> is required.");
  const module = (await import(pathToFileURL(resolve(spec)).href)) as { default?: unknown };
  let adapter = module.default;
  if (typeof adapter === "function") adapter = await (adapter as () => unknown)();
  const candidate = adapter as Partial<WorkflowAdapter> | undefined;
  if (typeof candidate?.describe !== "function" || typeof candidate.runCase !== "function") {
    throw new Error(`${spec} does not export a WorkflowAdapter as its default export.`);
  }
  return candidate as WorkflowAdapter;
}

async function load(flags: Flags) {
  const folder = flags.positional[1];
  if (folder === undefined) throw new Error("Name the suite folder.");
  const adapter = await loadAdapter(flags.values.get("--adapter"));
  const loaded = await loadSuite(folder, await adapter.describe());
  if (!loaded.ok) throw new Error(loaded.error.message);
  const root = flags.values.get("--root") ?? ".";
  const runs = flags.values.get("--runs") ?? join(root, ".eval-runs");
  const fingerprint = await suiteFingerprint(loaded.value, root, [runs]);
  const record = await readRecord(folder);
  if (!record.ok) throw new Error(record.error.message);
  return { adapter, loaded: loaded.value, root, runs, fingerprint, previous: record.value };
}

async function run(flags: Flags): Promise<number> {
  const { adapter, loaded, runs, fingerprint, previous } = await load(flags);
  let suite = loaded.suite;
  const only = flags.values.get("--cases");
  if (only !== undefined) {
    const scoped = suite.only(only.split(",").map((id) => id.trim()));
    if (!scoped.ok) throw new Error(scoped.error.message);
    suite = scoped.value;
  }
  const rawMode = flags.values.get("--mode");
  const mode = rawMode === undefined ? undefined : evalModeOf(rawMode);
  if (rawMode !== undefined && mode === undefined) throw new Error("--mode must be quick or full.");
  const pricesPath = flags.values.get("--prices");
  const prices = pricesPath === undefined ? undefined : (JSON.parse(await readFile(pricesPath, "utf8")) as PriceTable);
  const result = await runSuite({
    suite,
    adapter,
    fingerprint,
    previous,
    mode,
    prices,
    log: (line) => console.error(line),
    onProgress: (event) => {
      if (event.kind === "case-run-start") {
        const cap = event.costCapUsd === undefined ? "" : ` (cost stop $${event.costCapUsd.toFixed(4)})`;
        console.error(`> ${event.case} run ${event.run}/${event.runs}${cap}`);
      } else {
        const run = event.run;
        console.error(`  ${run.passed ? "pass" : "FAIL"} ${run.end} ${run.tokenTotal} tokens $${run.dollars.toFixed(4)}`);
      }
    },
  });
  const runId = runIdOf(result.record.runAt);
  const path = await saveRun({ runsFolder: runs, suite: suite.name, runId, record: result.record, outcome: result.outcome, evidence: result.evidence });
  const verdict = result.record.verdict;
  // A partial run (named cases) or --no-record never renews the record.
  const renew = !flags.switches.has("--no-record") && only === undefined && verdict.kind !== "errored" && verdict.kind !== "no-reference";
  if (renew) await writeRecord(loaded.folder, result.record);
  console.log(`${suite.name}: ${verdict.kind}, pass rate ${percent(result.outcome.passRate)}, $${result.outcome.dollars.toFixed(4)}`);
  if (verdict.kind === "degraded") for (const line of reasonLines(verdict.reasons)) console.log(`  - ${line}`);
  if (verdict.kind === "errored") console.log(`  - ${verdict.reason}`);
  if (result.unpriced.length > 0) console.log(`  unpriced models: ${result.unpriced.join(", ")}`);
  console.log(`run details: ${path}${renew ? "" : " (record not renewed)"}`);
  return verdictPasses(verdict) ? 0 : 1;
}

async function status(flags: Flags): Promise<number> {
  const { loaded, fingerprint, previous } = await load(flags);
  const gate = recordGate(previous, fingerprint);
  console.log(`${loaded.suite.name}: ${gate.reason}`);
  return gate.ok ? 0 : 1;
}

async function select(flags: Flags): Promise<number> {
  const root = resolve(flags.values.get("--root") ?? ".");
  const folders = flags.positional.slice(1);
  if (folders.length === 0) throw new Error("Name at least one suite folder.");
  const suites = [];
  for (const folder of folders) {
    const raw = (parseYaml(await readFile(join(folder, SUITE_FILE), "utf8")) ?? {}) as { name?: unknown; covers?: unknown };
    suites.push({
      name: typeof raw.name === "string" ? raw.name : basename(resolve(folder)),
      folder: relative(root, resolve(folder)).split(sep).join("/"),
      covers: Array.isArray(raw.covers) ? raw.covers.filter((glob): glob is string => typeof glob === "string") : [],
    });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const changed = Buffer.concat(chunks)
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\\/g, "/"))
    .filter((line) => line !== "");
  for (const name of selectSuites(changed, suites)) console.log(name);
  return 0;
}

const USAGE = `usage:
  eval-suite run <suite folder> --adapter <module> [--mode quick|full] [--cases a,b] [--root dir] [--runs dir] [--prices file] [--no-record]
  eval-suite status <suite folder> --adapter <module> [--root dir]
  eval-suite select <suite folder>... [--root dir] < changed-files`;

async function main(): Promise<number> {
  const flags = parseArgs(process.argv.slice(2));
  switch (flags.positional[0]) {
    case "run":
      return run(flags);
    case "status":
      return status(flags);
    case "select":
      return select(flags);
    default:
      console.error(USAGE);
      return 2;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  },
);
