// The file layout of suites, records, and stored runs.
//
//   <suite folder>/suite.yaml          settings, optional `name` and `covers`
//   <suite folder>/<case>/case.yaml    one case
//   <suite folder>/<case>/repo/        the seeded repo (optional)
//   <suite folder>/<case>/seeds/...    seed documents (paths named in case.yaml)
//   <suite folder>/record.json         the record: references and last verdict
//
//   <runs folder>/<suite>/<run id>.json                 run details
//   <runs folder>/<suite>/<run id>/<case>/<run>/...     failed-run evidence
//
// Every write goes to a temp file renamed over its target, so a crash never
// leaves a half-written record.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { WorkflowDescription } from "./adapter.js";
import { EvalRecord, type InvalidEvalRecord, type SuiteOutcome, fingerprintOf } from "./outcome.js";
import { type Result, err, ok } from "./result.js";
import type { RunEvidence } from "./runner.js";
import { matchesAny } from "./selection.js";
import { type CaseCheck, EvalCase, EvalSuite, type InvalidSuite, suiteSettingsOf } from "./suite.js";

export const SUITE_FILE = "suite.yaml";
export const CASE_FILE = "case.yaml";
export const RECORD_FILE = "record.json";
const REPO_FOLDER = "repo";
const SKIPPED = new Set(["node_modules", ".git"]);
const SUITE_KEYS = ["name", "tolerance", "mode", "token-tolerance", "cost-tolerance", "covers"];
const CASE_KEYS = ["task", "start", "end", "seeds", "checks", "timeout-seconds", "repo", "params"];

function invalid(message: string): Result<never, InvalidSuite> {
  return err({ code: "invalid-suite", message });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function readYaml(path: string): Promise<Result<unknown, string>> {
  try {
    return ok(parseYaml(await readFile(path, "utf8")));
  } catch (error) {
    return err((error as Error).message);
  }
}

// A path named in a suite file: relative, staying under `root`.
function inside(root: string, rel: string): string | undefined {
  if (isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) return undefined;
  return join(root, rel);
}

export type LoadedSuite = { readonly suite: EvalSuite; readonly folder: string };

// Loads the suite in `folder`, validated against `workflow`.
export async function loadSuite(folder: string, workflow: WorkflowDescription): Promise<Result<LoadedSuite, InvalidSuite>> {
  const raw = await readYaml(join(folder, SUITE_FILE));
  if (!raw.ok) return invalid(`${join(folder, SUITE_FILE)} could not be read: ${raw.error}`);
  if (!isObject(raw.value)) return invalid(`${SUITE_FILE} must be a mapping.`);
  const fields = raw.value;
  const extra = Object.keys(fields).find((key) => !SUITE_KEYS.includes(key));
  if (extra !== undefined) return invalid(`${SUITE_FILE} has the unknown key "${extra}".`);
  const settings = suiteSettingsOf({
    tolerance: fields.tolerance,
    mode: fields.mode,
    tokenTolerance: fields["token-tolerance"],
    costTolerance: fields["cost-tolerance"],
  });
  if (!settings.ok) return settings;
  const covers = fields.covers ?? [];
  if (!Array.isArray(covers) || !covers.every((glob) => typeof glob === "string")) return invalid(`"covers" must be a list of globs.`);
  const name = fields.name ?? basename(resolve(folder));
  if (typeof name !== "string") return invalid(`"name" must be a string.`);
  const cases: EvalCase[] = [];
  const entries = (await readdir(folder, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  for (const id of entries) {
    const caseFolder = join(folder, id);
    if (!(await exists(join(caseFolder, CASE_FILE)))) continue;
    const loaded = await loadCase(caseFolder, id, workflow);
    if (!loaded.ok) return loaded;
    cases.push(loaded.value);
  }
  const suite = EvalSuite.of({ name, workflow, settings: settings.value, cases, covers: covers as string[] });
  return suite.ok ? ok({ suite: suite.value, folder }) : suite;
}

async function loadCase(folder: string, id: string, workflow: WorkflowDescription): Promise<Result<EvalCase, InvalidSuite>> {
  const where = `Eval case "${id}" (${folder})`;
  const raw = await readYaml(join(folder, CASE_FILE));
  if (!raw.ok) return invalid(`${where} has a ${CASE_FILE} that is not YAML: ${raw.error}`);
  if (!isObject(raw.value)) return invalid(`${where} has a ${CASE_FILE} that is not a mapping.`);
  const fields = raw.value;
  const extra = Object.keys(fields).find((key) => !CASE_KEYS.includes(key));
  if (extra !== undefined) return invalid(`${where} has the unknown key "${extra}".`);
  const seeds: Record<string, string> = {};
  if (fields.seeds !== undefined) {
    if (!isObject(fields.seeds)) return invalid(`${where} needs "seeds" as a mapping of output id to a file in the case folder.`);
    for (const [output, file] of Object.entries(fields.seeds)) {
      const path = typeof file === "string" ? inside(folder, file) : undefined;
      if (path === undefined || !(await exists(path))) return invalid(`${where} has the seed "${output}", which names no file in the case folder.`);
      seeds[output] = path;
    }
  }
  if (!Array.isArray(fields.checks)) return invalid(`${where} needs "checks" as a list of <stage>.<check>.`);
  const checks: CaseCheck[] = [];
  for (const label of fields.checks) {
    const match = typeof label === "string" ? /^([^.]+)\.(.+)$/.exec(label) : null;
    if (match === null) return invalid(`${where} has a check that is not <stage>.<check>: ${JSON.stringify(label)}.`);
    checks.push({ stage: match[1]!, check: match[2]! });
  }
  let repo: string | undefined;
  if (fields.repo !== undefined) {
    repo = typeof fields.repo === "string" ? inside(folder, fields.repo) : undefined;
    if (repo === undefined || !(await exists(repo))) return invalid(`${where} has a "repo" that names no folder in the case folder.`);
  } else if (await exists(join(folder, REPO_FOLDER))) {
    repo = join(folder, REPO_FOLDER);
  }
  if (fields.params !== undefined && !isObject(fields.params)) return invalid(`${where} needs "params" as a mapping.`);
  return EvalCase.of(
    {
      id,
      task: fields.task,
      start: fields.start,
      end: fields.end,
      seeds,
      checks,
      timeoutSeconds: fields["timeout-seconds"],
      repo,
      params: fields.params as Record<string, unknown> | undefined,
    },
    workflow,
  );
}

async function walk(folder: string): Promise<string[]> {
  const found: string[] = [];
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await walk(path)));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

// The files a suite's fingerprint covers, relative to `projectRoot`: every
// file of the suite folder but its record, and every project file a
// `covers` glob matches. `exclude` names folders to skip (the runs folder).
export async function coveredFiles(
  loaded: LoadedSuite,
  projectRoot: string,
  exclude: readonly string[] = [],
): Promise<readonly { path: string; sha256: string }[]> {
  const root = resolve(projectRoot);
  const skip = exclude.map((folder) => resolve(root, folder));
  const record = resolve(loaded.folder, RECORD_FILE);
  const files = new Set<string>();
  for (const file of await walk(resolve(loaded.folder))) if (file !== record) files.add(file);
  if (loaded.suite.covers.length > 0) {
    for (const file of await walk(root)) {
      if (skip.some((folder) => file.startsWith(folder + sep))) continue;
      if (file !== record && matchesAny(toPosix(relative(root, file)), loaded.suite.covers)) files.add(file);
    }
  }
  const out: { path: string; sha256: string }[] = [];
  for (const file of [...files].sort()) {
    out.push({ path: toPosix(relative(root, file)), sha256: createHash("sha256").update(await readFile(file)).digest("hex") });
  }
  return out;
}

export async function suiteFingerprint(loaded: LoadedSuite, projectRoot: string, exclude: readonly string[] = []): Promise<string> {
  return fingerprintOf(await coveredFiles(loaded, projectRoot, exclude));
}

async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readRecord(suiteFolder: string): Promise<Result<EvalRecord | undefined, InvalidEvalRecord>> {
  let text: string;
  try {
    text = await readFile(join(suiteFolder, RECORD_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ok(undefined);
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err({ code: "invalid-eval-record", message: "The eval record is not JSON." });
  }
  return EvalRecord.parse(raw);
}

export async function writeRecord(suiteFolder: string, record: EvalRecord): Promise<void> {
  await writeAtomic(join(suiteFolder, RECORD_FILE), `${JSON.stringify(record.toJSON(), null, 2)}\n`);
}

// A run id: its time, file-name safe, and a random part.
export function runIdOf(at: Date): string {
  return `${at.toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
}

// Saves the details of one suite run and the evidence of its failed case
// runs. Answers the path of the run file.
export async function saveRun(input: {
  runsFolder: string;
  suite: string;
  runId: string;
  record: EvalRecord;
  outcome: SuiteOutcome;
  evidence: readonly RunEvidence[];
}): Promise<string> {
  const folder = join(input.runsFolder, input.suite);
  const runFolder = join(folder, input.runId);
  try {
    for (const { case: caseId, run, evidence } of input.evidence) {
      for (const file of evidence.files) {
        const path = inside(join(runFolder, caseId, String(run)), file.path);
        if (path === undefined) continue;
        await writeAtomic(path, file.text);
      }
    }
    const details = {
      suite: input.suite,
      ...input.record.toJSON(),
      "pass-rate": input.outcome.passRate,
      cases: input.outcome.cases,
      runs: input.outcome.runs.map((run) => ({
        case: run.case,
        run: run.run,
        end: run.end,
        passed: run.passed,
        checks: run.checks,
        "token-total": run.tokenTotal,
        tokens: run.tokens,
        dollars: run.dollars,
        ...(run.error === undefined ? {} : { error: run.error }),
      })),
      tokens: input.outcome.tokens,
      dollars: input.outcome.dollars,
    };
    const path = join(folder, `${input.runId}.json`);
    await writeAtomic(path, `${JSON.stringify(details, null, 2)}\n`);
    return path;
  } catch (error) {
    await rm(runFolder, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

// Reads back the evidence files of one failed case run.
export async function readEvidence(runsFolder: string, suite: string, runId: string, caseId: string, run: number): Promise<{ path: string; text: string }[]> {
  const folder = join(runsFolder, suite, runId, caseId, String(run));
  const files = await walk(folder);
  return Promise.all(files.sort().map(async (file) => ({ path: toPosix(relative(folder, file)), text: await readFile(file, "utf8") })));
}
