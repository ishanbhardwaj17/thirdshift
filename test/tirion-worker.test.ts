import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  createWorkItem,
} from "../src/state/work-item.ts";
import {
  WORKER_STATUSES,
  buildFixPrompt,
  type WorkerTask,
} from "../src/workers/agent-worker.ts";
import {
  TIRION_ACCESS_LEVELS,
  TIRION_PERMISSION_MODES,
  TirionWorker,
  buildTirionArgs,
  parseTirionResult,
} from "../src/workers/tirion-worker.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FAKE_TIRION = path.join(__dirname, "fixtures", "fake-tirion.ts");

function makeSampleTask(overrides: Partial<WorkerTask> = {}): WorkerTask {
  const workItem = createWorkItem({
    id: "sonar-sample-1",
    fingerprint: "sonar:org:python:S1244:shared/cache.py:122:0-122:10",
    source: WORK_ITEM_SOURCES.sonar,
    type: WORK_ITEM_TYPES.reliability,
    severity: WORK_ITEM_SEVERITIES.medium,
    title: "[python:S1244] Avoid float equality check",
    description: "Replace direct float equality with math.isclose.",
    filePath: "shared/cache.py",
    line: 122,
    ruleId: "python:S1244",
  });

  return {
    workItem,
    repoPath: process.cwd(),
    prompt: buildFixPrompt(workItem, process.cwd()),
    timeoutMs: 10_000,
    ...overrides,
  };
}

function createFixtureSpawn(): typeof spawn {
  return ((_command: string, args?: readonly string[], options?: Parameters<typeof spawn>[2]) =>
    spawn(process.execPath, [FAKE_TIRION, ...(args ?? [])], options ?? {})) as typeof spawn;
}

describe("agent-worker & buildFixPrompt", () => {
  it("builds deterministic prompt with issue metadata and safety guardrails", () => {
    const task = makeSampleTask();
    const prompt = buildFixPrompt(task.workItem, "/repos/RelayGrid");

    assert.match(prompt, /Repository: \/repos\/RelayGrid/);
    assert.match(prompt, /Work Item ID: sonar-sample-1/);
    assert.match(prompt, /Type: reliability/);
    assert.match(prompt, /Severity: medium/);
    assert.match(prompt, /Location: shared\/cache\.py:122/);
    assert.match(prompt, /Rule: python:S1244/);
    assert.match(prompt, /--only-binary :all:/);
    assert.match(prompt, /Do NOT run git commit, git push, create pull requests/);
  });
});

describe("buildTirionArgs & parseTirionResult", () => {
  it("emits verified Tirion flags, passes multiline prompt via stdin, and applies optional overrides", () => {
    const multilinePrompt = "Line 1 with $HOME && | > \"quotes\"\nLine 2 with 'single' & `ticks`";
    const task = makeSampleTask({
      repoPath: "E:\\repos\\RelayGrid",
      prompt: multilinePrompt,
      timeoutMs: 45_200,
    });

    const spec = buildTirionArgs(task, {
      access: TIRION_ACCESS_LEVELS.workspace,
      permissionMode: TIRION_PERMISSION_MODES.failOnAsk,
      providerProfile: "groq-fast",
      model: "claude-sonnet-4",
      effort: "high",
    });

    assert.deepEqual(spec.args, [
      "--cd",
      "E:\\repos\\RelayGrid",
      "--prompt",
      "-",
      "--format",
      "result-json",
      "--quiet",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--timeout",
      "46",
      "--in-process",
      "--access",
      "workspace",
      "--build-provider-profile",
      "groq-fast",
      "--build-base-model",
      "claude-sonnet-4",
      "--reasoning-effort",
      "high",
    ]);
    assert.equal(spec.stdin, multilinePrompt);

    const outOfProc = buildTirionArgs(task, { inProcess: false });
    assert.equal(outOfProc.args.includes("--in-process"), false);
  });

  it("parses clean result-json, noisy stdout wrapping JSON, non-JSON crashes, permission_denied, and redacts secrets", () => {
    const clean = parseTirionResult(
      JSON.stringify({
        session_id: "sess_100",
        answer: "Patched float comparison using math.isclose.",
        usage: { cost_usd: 0.015 },
      }),
      "",
      0,
    );
    assert.equal(clean.ok, true);
    assert.equal(clean.status, WORKER_STATUSES.succeeded);
    assert.equal(clean.sessionId, "sess_100");
    assert.equal(clean.costUsd, 0.015);
    assert.match(clean.summary, /math\.isclose/);

    const noisy = parseTirionResult(
      `Starting session...\n{"sessionId":"sess_200","summary":"Done cleanly","costUsd":0.02}\nDone.`,
      "",
      0,
    );
    assert.equal(noisy.ok, true);
    assert.equal(noisy.sessionId, "sess_200");
    assert.equal(noisy.costUsd, 0.02);

    const denied = parseTirionResult(
      "",
      "Error: tool call blocked under fail-on-ask permission policy",
      1,
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.status, WORKER_STATUSES.permission_denied);

    const internalTimeout = parseTirionResult("", "Run timed out", 143);
    assert.equal(internalTimeout.ok, false);
    assert.equal(internalTimeout.status, WORKER_STATUSES.timed_out);

    const sigintCancel = parseTirionResult("", "Interrupted", 130);
    assert.equal(sigintCancel.ok, false);
    assert.equal(sigintCancel.status, WORKER_STATUSES.cancelled);

    const quotaResourceExhausted = parseTirionResult(
      "",
      "Provider returned 429 RESOURCE_EXHAUSTED: You exceeded your current quota.",
      1,
    );
    assert.equal(quotaResourceExhausted.ok, false);
    assert.equal(quotaResourceExhausted.status, WORKER_STATUSES.quota_exceeded);

    const quotaRefusedBeforeTokens = parseTirionResult(
      JSON.stringify({
        refused_before_tokens: true,
        error: "Daily quota limit reached for provider.",
      }),
      "",
      1,
    );
    assert.equal(quotaRefusedBeforeTokens.ok, false);
    assert.equal(quotaRefusedBeforeTokens.status, WORKER_STATUSES.quota_exceeded);

    const crashed = parseTirionResult(
      "panic: unexpected EOF",
      "Authorization: Bearer squ_secret_token_1234567890 failed",
      1,
      ["my-custom-secret"],
    );
    assert.equal(crashed.ok, false);
    assert.equal(crashed.status, WORKER_STATUSES.failed);
    assert.ok(!crashed.summary.includes("squ_secret_token_1234567890"));
    assert.ok(!(crashed.error ?? "").includes("squ_secret_token_1234567890"));
    assert.match(crashed.error ?? "", /\[REDACTED\]/);
  });
});

describe("TirionWorker.run()", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-tirion-worker-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("executes happy path, persists redacted transcript, and extracts sessionId & costUsd", async () => {
    const transcriptPath = path.join(tempRoot, "transcripts", "item-1.log");
    const secretSonarToken = "squ_very_secret_987654321";

    const worker = new TirionWorker({
      spawnImpl: createFixtureSpawn(),
      env: {
        ...process.env,
        FAKE_TIRION_MODE: "ok",
        SONAR_TOKEN: secretSonarToken,
      },
    });

    const result = await worker.run(makeSampleTask({ transcriptPath }));

    assert.equal(result.status, WORKER_STATUSES.succeeded);
    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, "sess_abc123");
    assert.equal(result.costUsd, 0.042);
    assert.equal(result.rawOutputPath, path.resolve(transcriptPath));
    assert.ok(!result.summary.includes(secretSonarToken));
    assert.match(result.summary, /\[REDACTED\]/);

    const savedTranscript = await readFile(transcriptPath, "utf8");
    assert.ok(!savedTranscript.includes(secretSonarToken));
    assert.match(savedTranscript, /\[REDACTED\]/);
  });

  it("handles non-zero exit code and permission_denied classification", async () => {
    const secretGroqKey = "gsk_super_secret_key_12345";
    const failWorker = new TirionWorker({
      spawnImpl: createFixtureSpawn(),
      env: {
        ...process.env,
        FAKE_TIRION_MODE: "fail",
        GROQ_API_KEY: secretGroqKey,
      },
    });

    const failResult = await failWorker.run(makeSampleTask());
    assert.equal(failResult.status, WORKER_STATUSES.failed);
    assert.equal(failResult.exitCode, 1);
    assert.ok(!(failResult.error ?? "").includes(secretGroqKey));
    assert.match(failResult.error ?? "", /\[REDACTED\]/);

    const deniedWorker = new TirionWorker({
      spawnImpl: createFixtureSpawn(),
      env: {
        ...process.env,
        FAKE_TIRION_MODE: "permission_denied",
      },
    });

    const deniedResult = await deniedWorker.run(makeSampleTask());
    assert.equal(deniedResult.status, WORKER_STATUSES.permission_denied);
    assert.equal(deniedResult.exitCode, 1);
  });

  it("terminates hanging child on timeout and on caller AbortSignal cancellation", async () => {
    const hangWorker = new TirionWorker({
      spawnImpl: createFixtureSpawn(),
      env: {
        ...process.env,
        FAKE_TIRION_MODE: "hang",
      },
    });

    const timedOut = await hangWorker.run(makeSampleTask({ timeoutMs: 250 }));
    assert.equal(timedOut.status, WORKER_STATUSES.timed_out);

    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 150);

    const cancelled = await hangWorker.run(
      makeSampleTask({ timeoutMs: 10_000, signal: controller.signal }),
    );
    assert.equal(cancelled.status, WORKER_STATUSES.cancelled);
  });

  it("caps captured stdout/stderr bytes using maxOutputBytes", async () => {
    const transcriptPath = path.join(tempRoot, "transcripts", "flood.log");
    const floodWorker = new TirionWorker({
      spawnImpl: createFixtureSpawn(),
      maxOutputBytes: 128,
      env: {
        ...process.env,
        FAKE_TIRION_MODE: "flood",
      },
    });

    const result = await floodWorker.run(makeSampleTask({ transcriptPath }));
    assert.equal(result.status, WORKER_STATUSES.succeeded);

    const transcript = await readFile(transcriptPath, "utf8");
    assert.match(transcript, /\[output truncated\]/);
    assert.ok(transcript.length < 1000);
  });
});
