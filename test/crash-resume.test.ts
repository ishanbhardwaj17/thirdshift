import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CheckpointError } from "../src/engine/checkpoint-saver.ts";
import { resumeShiftWorkflow, runShiftWorkflow } from "../src/engine/workflow.ts";
import { IdempotencyLedger } from "../src/state/ledger.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_STATUSES,
  WORK_ITEM_TYPES,
  createWorkItem,
} from "../src/state/work-item.ts";
import { WorkQueue } from "../src/state/work-queue.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT = path.join(__dirname, "fixtures", "crash-worker.ts");

function waitForOutputLine(child: ChildProcess, marker: string, timeoutMs = 30000): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";

    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for "${marker}". stdout="${buffer}" stderr="${stderr}"`));
    }, timeoutMs);

    const onStdout = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes(marker)) {
        cleanup();
        resolve();
      }
    };

    const onStderr = (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Child exited before emitting "${marker}" (code=${String(code)}, signal=${String(signal)}). stderr="${stderr}"`,
        ),
      );
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("exit", onExit);
  });
}

function waitForExit(child: ChildProcess, timeoutMs = 30000): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child process to exit. stdout="${stdout}" stderr="${stderr}"`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

describe("crash-safe Omega workflow & pull-the-plug resume", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-crash-resume-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("survives an abrupt child process kill after superstep 1 and resumes without duplicating work", async (t) => {
    const workRoot = path.join(tempRoot, "pull-the-plug");
    const stateDir = path.join(workRoot, "state");
    const runsDir = path.join(workRoot, "runs");
    const logFile = path.join(workRoot, "execution.log");
    const threadId = "shift-crash-drill-1";
    const workItemId = "sonar-crash-1";

    const child1 = spawn(
      process.execPath,
      [WORKER_SCRIPT, "run", stateDir, runsDir, logFile, threadId, workItemId],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    t.after(() => {
      if (child1.exitCode === null && !child1.killed) {
        child1.kill();
      }
    });

    await waitForOutputLine(child1, "READY_TO_KILL");
    const child1ExitPromise = waitForExit(child1);
    child1.kill();
    await child1ExitPromise;

    // Verify work item is still in_progress on disk after crash
    const queueMidCrash = new WorkQueue(stateDir);
    await queueMidCrash.load();
    assert.deepEqual(
      queueMidCrash.getInProgress().map((item) => item.id),
      [workItemId],
    );

    // Spawn a brand-new child process to resume from the persisted checkpoint
    const child2 = spawn(
      process.execPath,
      [WORKER_SCRIPT, "resume", stateDir, runsDir, logFile, threadId, workItemId],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    t.after(() => {
      if (child2.exitCode === null && !child2.killed) {
        child2.kill();
      }
    });

    const child2Exit = await waitForExit(child2);
    assert.equal(child2Exit.code, 0, `Resume child failed: ${child2Exit.stderr}`);
    assert.match(child2Exit.stdout, /RESUMED_STATUS=succeeded/);

    // Verify independent append-only execution log shows each step ran exactly ONCE
    const rawLog = await readFile(logFile, "utf8");
    const executedSteps = rawLog
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    assert.deepEqual(executedSteps, ["prepare", "apply", "verify", "publish"]);

    // Verify WorkQueue transitioned to done and IdempotencyLedger recorded each side effect once
    const finalQueue = new WorkQueue(stateDir);
    await finalQueue.load();
    assert.equal(finalQueue.getById(workItemId)?.status, WORK_ITEM_STATUSES.done);
    assert.equal(finalQueue.getInProgress().length, 0);

    const finalLedger = new IdempotencyLedger(stateDir);
    await finalLedger.load();
    assert.equal(finalLedger.getStats().completed, 2);
    for (const entry of finalLedger.list()) {
      assert.equal(entry.attempts, 1);
    }
  });

  it("retries a transient failure in verify and completes cleanly", async () => {
    const stateDir = path.join(tempRoot, "transient-verify", "state");
    const runsDir = path.join(tempRoot, "transient-verify", "runs");
    const workQueue = new WorkQueue(stateDir);
    await workQueue.load();

    const item = createWorkItem({
      id: "verify-retry-1",
      fingerprint: "flake:test.ts:1",
      source: WORK_ITEM_SOURCES.flake,
      type: WORK_ITEM_TYPES.flake,
      severity: WORK_ITEM_SEVERITIES.medium,
      title: "Transient verify failure",
      description: "Verify fails once then succeeds on retry.",
    });

    let verifyCalls = 0;
    const result = await runShiftWorkflow(
      { threadId: "verify-retry-thread", workItem: item },
      {
        stateDir,
        runsDir,
        workQueue,
        verifyMaxAttempts: 3,
        verifyRetryBackoffMs: 5,
        hooks: {
          verify: async () => {
            verifyCalls += 1;
            if (verifyCalls === 1) {
              throw new Error("Transient CI timeout");
            }
            return { step: "verify", attempt: verifyCalls, qualityGate: "OK" };
          },
        },
      },
    );

    assert.equal(result.status, "succeeded");
    assert.equal(verifyCalls, 2);
    assert.equal(workQueue.getById("verify-retry-1")?.status, WORK_ITEM_STATUSES.done);
  });

  it("throws CheckpointError(NOT_FOUND) when resuming a nonexistent thread", async () => {
    const stateDir = path.join(tempRoot, "missing-resume", "state");
    await assert.rejects(
      () => resumeShiftWorkflow("no-such-thread", { stateDir }),
      (error: unknown) => error instanceof CheckpointError && error.code === "NOT_FOUND",
    );
  });
});
