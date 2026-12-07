// An example adapter for workflows that run inside Claude Code: it runs one
// headless `claude -p` session per case run, in the engine's working copy.
//
// It is generic over the workflow: you describe the stages and checks, and
// give `readChecks` to read the verdicts your workflow left behind (files
// in the working copy, a database, a log). Everything specific to one
// harness (plugin folders, MCP tools, seeding an item at a later stage)
// goes in `args`, `prepare`, and `prompt`.
//
// Usage is read from the stream-json output as it arrives: each assistant
// message counts once, by its message id, and each `result` line settles
// the count to its `modelUsage`. Every update is reported to the engine,
// which aborts the run once it prices above the case's cost stop; the
// adapter then kills the process tree.
//
// Not covered by this package's tests end to end: it needs a logged-in
// `claude` CLI. The stream parser is unit-tested.

import { spawn } from "node:child_process";
import type {
  CaseRunContext,
  CaseRunReport,
  CaseRunRequest,
  CheckOutcome,
  Evidence,
  ModelTokens,
  TokenCounts,
  UsageSnapshot,
  WorkflowAdapter,
  WorkflowDescription,
} from "../adapter.js";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

// The running usage of one stream-json session.
export class StreamUsage {
  #settled: ModelTokens[] = [];
  #settledCost: number | undefined;
  readonly #since = new Map<string, ModelTokens>();

  // Feeds one parsed stream line. Answers whether the usage changed.
  add(event: unknown): boolean {
    if (!isObject(event)) return false;
    if (event.type === "result" && isObject(event.modelUsage)) {
      const settled: ModelTokens[] = [];
      let cost = 0;
      let priced = true;
      for (const [model, usage] of Object.entries(event.modelUsage)) {
        if (!isObject(usage)) continue;
        settled.push({
          model,
          tokens: {
            input: count(usage.inputTokens),
            output: count(usage.outputTokens),
            cacheRead: count(usage.cacheReadInputTokens),
            cacheCreation: count(usage.cacheCreationInputTokens),
          },
        });
        if (typeof usage.costUSD === "number") cost += usage.costUSD;
        else priced = false;
      }
      this.#settled = settled;
      this.#settledCost = priced ? cost : undefined;
      this.#since.clear();
      return true;
    }
    if (event.type === "assistant" && isObject(event.message)) {
      const message = event.message;
      if (typeof message.id !== "string" || !isObject(message.usage)) return false;
      const usage = message.usage;
      const tokens: TokenCounts = {
        input: count(usage.input_tokens),
        output: count(usage.output_tokens),
        cacheRead: count(usage.cache_read_input_tokens),
        cacheCreation: count(usage.cache_creation_input_tokens),
      };
      this.#since.set(message.id, { model: typeof message.model === "string" ? message.model : "unknown", tokens });
      return true;
    }
    return false;
  }

  get calls(): readonly ModelTokens[] {
    return [...this.#settled, ...this.#since.values()];
  }

  // The session's own dollar figure, when the stream settled with a cost
  // for every model and nothing arrived since.
  get reportedDollars(): number | undefined {
    return this.#since.size === 0 ? this.#settledCost : undefined;
  }

  get settled(): boolean {
    return this.#settled.length > 0;
  }
}

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;
const STDERR_LINES = 20;

// The last lines of `stderr`, with every secret value of `env` and every
// Anthropic key removed.
export function redact(stderr: string, env: Readonly<Record<string, string | undefined>>): string[] {
  let text = stderr.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]");
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_NAME.test(name) && value !== undefined && value.length >= 6) text = text.split(value).join("[redacted]");
  }
  return text.split(/\r?\n/).filter((line) => line.trim() !== "").slice(-STDERR_LINES);
}

export type ClaudeCodeAdapterOptions = {
  readonly workflow: WorkflowDescription;
  // Reads the verdict of each requested check after the session ends.
  readonly readChecks: (request: CaseRunRequest) => Promise<readonly CheckOutcome[]>;
  // Whether the workflow reached `completed` or `blocked`. Defaults to
  // `completed` when the session exited 0.
  readonly readState?: (request: CaseRunRequest) => Promise<"completed" | "blocked">;
  // Prepares the working copy before the session: git init, seeding the
  // documents of skipped stages, starting the item at its start stage.
  readonly prepare?: (request: CaseRunRequest) => Promise<void>;
  // Collects the evidence a failed run keeps.
  readonly collectEvidence?: (request: CaseRunRequest) => Promise<Evidence>;
  readonly prompt?: (request: CaseRunRequest) => string;
  // Extra CLI flags, such as `--plugin-dir`, `--permission-mode`, `--tools`.
  readonly args?: (request: CaseRunRequest) => readonly string[];
  readonly claudePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  // Use the session's own `costUSD` figures instead of the engine's table.
  readonly useReportedCost?: boolean;
};

export function defaultPrompt(request: CaseRunRequest): string {
  return [
    "This is a headless eval run. No person answers questions, so ask none.",
    `The task: ${request.task}`,
    request.skippedStages.length > 0 ? `The stages ${request.skippedStages.join(", ")} are done; their outputs are seeded. Start at "${request.startStage}".` : "",
    request.endStage === undefined
      ? "Run the workflow until it completes or blocks. Then stop."
      : `Run the workflow until the stage "${request.endStage}" passes. Then stop: do not start the next stage.`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export function createClaudeCodeAdapter(options: ClaudeCodeAdapterOptions): WorkflowAdapter {
  return {
    name: `claude-code:${options.workflow.id}`,
    describe: () => options.workflow,
    async runCase(request: CaseRunRequest, context: CaseRunContext): Promise<CaseRunReport> {
      await options.prepare?.(request);
      const env = options.env ?? process.env;
      const usage = new StreamUsage();
      const snapshot = (): UsageSnapshot => {
        const dollars = options.useReportedCost === true ? usage.reportedDollars : undefined;
        return dollars === undefined ? { calls: usage.calls } : { calls: usage.calls, dollars };
      };
      const args = [
        "-p",
        (options.prompt ?? defaultPrompt)(request),
        "--output-format",
        "stream-json",
        "--verbose",
        ...(options.args?.(request) ?? []),
      ];
      const exit = await new Promise<{ code: number | null; stderr: string; startError?: string }>((resolveExit) => {
        const child = spawn(options.claudePath ?? "claude", args, {
          cwd: request.workdir,
          env,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let buffer = "";
        let stderr = "";
        const onAbort = () => killTree(child.pid);
        context.signal.addEventListener("abort", onAbort, { once: true });
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          buffer += chunk;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
            if (line === "") continue;
            try {
              if (usage.add(JSON.parse(line))) context.reportUsage(snapshot());
            } catch {
              // Not a JSON line.
            }
          }
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-64_000);
        });
        child.on("error", (error) => {
          context.signal.removeEventListener("abort", onAbort);
          resolveExit({ code: null, stderr, startError: error.message });
        });
        child.on("close", (code) => {
          context.signal.removeEventListener("abort", onAbort);
          resolveExit({ code, stderr });
        });
      });
      const final = snapshot();
      if (context.signal.aborted) return { end: "error", checks: [], usage: final, error: "aborted" };
      const checks = await options.readChecks(request);
      const evidence = await options.collectEvidence?.(request);
      const failed = exit.startError !== undefined || exit.code !== 0 || !usage.settled;
      if (failed) {
        const lines = redact(exit.stderr, env);
        const reason = exit.startError !== undefined ? `claude did not start: ${exit.startError}` : `claude exited with code ${exit.code}${lines.length > 0 ? `: ${lines[lines.length - 1]}` : ""}`;
        return { end: "error", checks, usage: final, error: reason, ...(evidence === undefined ? {} : { evidence }) };
      }
      const state = (await options.readState?.(request)) ?? "completed";
      return { end: state, checks, usage: final, ...(evidence === undefined ? {} : { evidence }) };
    },
  };
}
