// A toy WorkflowAdapter: no model calls. Its "agent" applies the patch the
// case names in `params.patch`, then the workflow's deterministic check runs
// the repo's tests. It shows the adapter contract end to end, for free.
//
// Set TOY_BREAK=1 to make the agent skip its patch: every case then fails,
// and the suite reports a degraded run.

import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const workflow = {
  id: "toy",
  stages: [
    { id: "plan", checks: [{ id: "plan-review", kind: "judge" }] },
    { id: "build", checks: [{ id: "tests", kind: "deterministic" }] },
  ],
};

export default {
  name: "toy",
  describe: () => workflow,
  async runCase(request, context) {
    const plan = await readFile(request.seeds.plan, "utf8");
    const patch = process.env.TOY_BREAK === "1" ? {} : (request.params.patch ?? {});
    for (const [path, text] of Object.entries(patch)) {
      await mkdir(dirname(join(request.workdir, path)), { recursive: true });
      await writeFile(join(request.workdir, path), text);
    }
    // Pretend usage: a fixed cost per character read and written.
    const written = Object.values(patch).join("").length;
    const usage = { calls: [{ model: "toy-model", tokens: { input: 2000 + plan.length * 4, output: 200 + written, cacheRead: 0, cacheCreation: 0 } }] };
    context.reportUsage(usage);
    const test = spawnSync(process.execPath, ["test/run.js"], { cwd: request.workdir, encoding: "utf8" });
    const passed = test.status === 0;
    return {
      end: "completed",
      checks: [{ stage: "build", check: "tests", verdict: passed ? "pass" : "fail" }],
      usage,
      evidence: passed ? undefined : { files: [{ path: "checks/build/tests.log", text: `${test.stdout}\n${test.stderr}` }] },
    };
  },
};
