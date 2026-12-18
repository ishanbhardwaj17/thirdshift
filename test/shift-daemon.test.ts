import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildBranchName } from "../src/adapters/git-adapter.ts";
import { CheckpointSaver } from "../src/engine/checkpoint-saver.ts";
import { LOCK_ERROR_CODES, LockError, ProcessLock } from "../src/engine/process-lock.ts";
import {
  SHIFT_STOP_REASONS,
  parseDurationMs,
  runShift,
} from "../src/engine/shift-daemon.ts";
import { SHIFT_RUN_STATUSES } from "../src/engine/shift-runner.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_STATUSES,
  WORK_ITEM_TYPES,
  type NewWorkItemInput,
} from "../src/state/work-item.ts";
import { WorkQueue } from "../src/state/work-queue.ts";
import {
  WORKER_STATUSES,
  type AgentWorker,
  type WorkerResult,
} from "../src/workers/agent-worker.ts";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, "..", "src", "bin", "thirdshift.ts");

async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function createTempShiftRepo(): Promise<{
  root: string;
  bareDir: string;
  repoDir: string;
  stateDir: string;
  runsDir: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-daemon-"));
  const bareDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "repo");
  const stateDir = path.join(root, "state");
  const runsDir = path.join(root, "runs");

  await mkdir(bareDir, { recursive: true });
  await gitRaw(bareDir, ["init", "--bare", "--initial-branch=main"]);
  await gitRaw(root, ["clone", bareDir, repoDir]);
  await gitRaw(repoDir, ["config", "user.name", "ThirdShift Daemon"]);
  await gitRaw(repoDir, ["config", "user.email", "daemon@example.invalid"]);

  await writeFile(path.join(repoDir, "file1.ts"), "export const a = 1;\n", "utf8");
  await writeFile(path.join(repoDir, "file2.ts"), "export const b = 1;\n", "utf8");
  await gitRaw(repoDir, ["add", "file1.ts", "file2.ts"]);
  await gitRaw(repoDir, ["commit", "-m", "chore: initial"]);
  await gitRaw(repoDir, ["push", "-u", "origin", "main"]);

  return { root, bareDir, repoDir, stateDir, runsDir };
}

function makeItemInput(id: string, filePath: string, severity: "critical" | "high" | "medium" | "low"): NewWorkItemInput {
  return {
    id,
    fingerprint: `sonar:proj:rule:${filePath}:${id}`,
    source: WORK_ITEM_SOURCES.sonar,
    type: WORK_ITEM_TYPES.reliability,
    severity,
    title: `Fix ${id}`,
    description: `Fix issue in ${filePath}`,
    filePath,
    line: 1,
    ruleId: "ts:S1000",
  };
}

describe("parseDurationMs", () => {
  it("parses valid duration combinations and rejects invalid inputs", () => {
    assert.equal(parseDurationMs("90s"), 90_000);
    assert.equal(parseDurationMs("30m"), 1_800_000);
    assert.equal(parseDurationMs("2h"), 7_200_000);
    assert.equal(parseDurationMs("1h30m"), 5_400_000);
    assert.equal(parseDurationMs("8h"), 28_800_000);

    for (const bad of ["", "0s", "-5m", "10d", "abc", "1h-20m", "   ", "1.s", `${"9".repeat(50_000)}x`]) {
      assert.throws(() => parseDurationMs(bad), /Invalid duration|greater than zero/);
    }
  });
});

describe("ShiftDaemon (runShift)", () => {
  it("drains multiple items against a real Git repo, branching each from baseBranch (not chained), and writes summaryPath JSON", async (t) => {
    const fx = await createTempShiftRepo();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const mainSha = await gitRaw(fx.repoDir, ["rev-parse", "main"]);
    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueueMany([
      makeItemInput("item-one", "file1.ts", "critical"),
      makeItemInput("item-two", "file2.ts", "high"),
    ]);

    const worker: AgentWorker = {
      name: "multi-item-fake",
      run: async (task): Promise<WorkerResult> => {
        const target = task.workItem.filePath ?? "file1.ts";
        await writeFile(
          path.join(task.repoPath, target),
          `export const fixed = "${task.workItem.id}";\n`,
          "utf8",
        );
        return {
          status: WORKER_STATUSES.succeeded,
          exitCode: 0,
          summary: `Fixed ${task.workItem.id}`,
          durationMs: 25,
          costUsd: 0.015,
        };
      },
    };

    const summary = await runShift({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      shiftId: "shift-multi-1",
      noPush: true,
      workQueue: queue,
      worker,
    });

    assert.equal(summary.stopReason, SHIFT_STOP_REASONS.completed_queue);
    assert.equal(summary.itemsAttempted, 2);
    assert.equal(summary.succeeded, 2);
    assert.equal(summary.failed, 0);
    assert.equal(summary.unknownCostItems, 0);
    assert.ok(Math.abs(summary.totalCostUsd - 0.03) < 1e-9);

    // Verify each branch's parent commit is mainSha (branched off baseBranch, NOT chained!)
    const branch1 = buildBranchName(queue.getById("item-one")!);
    const branch2 = buildBranchName(queue.getById("item-two")!);
    const parent1 = await gitRaw(fx.repoDir, ["rev-parse", `${branch1}^`]);
    const parent2 = await gitRaw(fx.repoDir, ["rev-parse", `${branch2}^`]);
    assert.equal(parent1, mainSha);
    assert.equal(parent2, mainSha);

    // Verify summaryPath JSON, eventLogPath, reportHtmlPath, reportMarkdownPath, and CLI `report --latest`
    assert.ok(summary.summaryPath !== undefined);
    assert.ok(summary.eventLogPath !== undefined);
    assert.ok(summary.reportHtmlPath !== undefined);
    assert.ok(summary.reportMarkdownPath !== undefined);

    const saved = JSON.parse(await readFile(summary.summaryPath, "utf8")) as {
      stopReason: string;
      succeeded: number;
    };
    assert.equal(saved.stopReason, SHIFT_STOP_REASONS.completed_queue);
    assert.equal(saved.succeeded, 2);

    const eventLogRaw = await readFile(summary.eventLogPath, "utf8");
    assert.match(eventLogRaw, /"shift\.started"/);
    assert.match(eventLogRaw, /"item\.succeeded"/);
    assert.match(eventLogRaw, /"shift\.finished"/);

    const htmlReport = await readFile(summary.reportHtmlPath, "utf8");
    assert.match(htmlReport, /shift-multi-1/);
    assert.match(htmlReport, /completed_queue/);

    const mdReport = await readFile(summary.reportMarkdownPath, "utf8");
    assert.match(mdReport, /shift-multi-1/);

    const customOutDir = path.join(fx.root, "custom-reports");
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, "report", "--latest", "--runs-dir", fx.runsDir, "--out-dir", customOutDir],
      { windowsHide: true },
    );
    assert.match(cliOut, /ThirdShift Morning Report \(shift: shift-multi-1\)/);
    assert.match(cliOut, /Report \(HTML\):/);
    assert.match(cliOut, /Report \(MD\):/);

    const lock = new ProcessLock(fx.stateDir);
    assert.equal(await lock.read(), null);
  });

  it("enforces maxItems, durationMs, maxCostUsd (+ unknownCostItems), and maxConsecutiveFailures budgets", async (t) => {
    const fx = await createTempShiftRepo();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    // 1) maxItems
    let count = 0;
    const maxItemsSummary = await runShift({
      repoPath: fx.repoDir,
      stateDir: path.join(fx.root, "state-max-items"),
      runsDir: fx.runsDir,
      noPush: true,
      maxItems: 2,
      runOneImpl: async () => {
        count += 1;
        return {
          status: SHIFT_RUN_STATUSES.done,
          workItemId: `w-${count}`,
          workerCostUsd: 0.1,
        };
      },
    });
    assert.equal(maxItemsSummary.stopReason, SHIFT_STOP_REASONS.max_items);
    assert.equal(maxItemsSummary.itemsAttempted, 2);

    // 2) durationMs with injectable nowImpl
    let fakeNow = 1_000_000;
    const durationSummary = await runShift({
      repoPath: fx.repoDir,
      stateDir: path.join(fx.root, "state-duration"),
      runsDir: fx.runsDir,
      noPush: true,
      durationMs: 5_000,
      nowImpl: () => fakeNow,
      runOneImpl: async () => {
        fakeNow += 6_000;
        return { status: SHIFT_RUN_STATUSES.done, workItemId: "w-dur", workerCostUsd: 0.05 };
      },
    });
    assert.equal(durationSummary.stopReason, SHIFT_STOP_REASONS.duration_budget);
    assert.equal(durationSummary.itemsAttempted, 1);

    // 3) maxCostUsd + unknownCostItems tracking
    let costCall = 0;
    const costSummary = await runShift({
      repoPath: fx.repoDir,
      stateDir: path.join(fx.root, "state-cost"),
      runsDir: fx.runsDir,
      noPush: true,
      maxCostUsd: 0.5,
      runOneImpl: async () => {
        costCall += 1;
        if (costCall === 1) {
          return { status: SHIFT_RUN_STATUSES.done, workItemId: "w-unknown" };
        }
        return { status: SHIFT_RUN_STATUSES.done, workItemId: "w-costly", workerCostUsd: 0.55 };
      },
    });
    assert.equal(costSummary.stopReason, SHIFT_STOP_REASONS.max_cost_budget);
    assert.equal(costSummary.unknownCostItems, 1);
    assert.equal(costSummary.totalCostUsd, 0.55);

    // 4) maxConsecutiveFailures
    const failSummary = await runShift({
      repoPath: fx.repoDir,
      stateDir: path.join(fx.root, "state-fail"),
      runsDir: fx.runsDir,
      noPush: true,
      maxConsecutiveFailures: 2,
      runOneImpl: async () => ({
        status: SHIFT_RUN_STATUSES.failed,
        workItemId: "w-fail",
        error: "tests failed",
      }),
    });
    assert.equal(failSummary.stopReason, SHIFT_STOP_REASONS.max_consecutive_failures);
    assert.equal(failSummary.failed, 2);
  });

  it("stops immediately on quota_exceeded, dirty_worktree, missing_repo, and AbortSignal (releasing lock)", async (t) => {
    const fx = await createTempShiftRepo();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    // quota_exceeded
    const quotaState = path.join(fx.root, "state-quota");
    const quotaSummary = await runShift({
      repoPath: fx.repoDir,
      stateDir: quotaState,
      runsDir: fx.runsDir,
      noPush: true,
      runOneImpl: async () => ({
        status: SHIFT_RUN_STATUSES.failed,
        workItemId: "w-quota",
        errorCode: WORKER_STATUSES.quota_exceeded,
        error: "RESOURCE_EXHAUSTED",
      }),
    });
    assert.equal(quotaSummary.stopReason, SHIFT_STOP_REASONS.quota_exceeded);
    assert.equal(quotaSummary.itemsAttempted, 1);

    // missing_repo
    const missingSummary = await runShift({
      repoPath: path.join(fx.root, "nonexistent-repo"),
      stateDir: path.join(fx.root, "state-missing"),
      runsDir: fx.runsDir,
      noPush: true,
    });
    assert.equal(missingSummary.stopReason, SHIFT_STOP_REASONS.missing_repo);

    // signal_aborted
    const abortState = path.join(fx.root, "state-abort");
    const controller = new AbortController();
    const abortSummary = await runShift({
      repoPath: fx.repoDir,
      stateDir: abortState,
      runsDir: fx.runsDir,
      noPush: true,
      signal: controller.signal,
      runOneImpl: async () => {
        controller.abort();
        return { status: SHIFT_RUN_STATUSES.done, workItemId: "w-abort", workerCostUsd: 0.01 };
      },
    });
    assert.equal(abortSummary.stopReason, SHIFT_STOP_REASONS.signal_aborted);
    assert.equal(await new ProcessLock(abortState).read(), null);

    // dirty_worktree
    await writeFile(path.join(fx.repoDir, "file1.ts"), "export const dirty = true;\n", "utf8");
    const dirtySummary = await runShift({
      repoPath: fx.repoDir,
      stateDir: path.join(fx.root, "state-dirty"),
      runsDir: fx.runsDir,
      noPush: true,
      runOneImpl: async () => ({ status: SHIFT_RUN_STATUSES.done, workItemId: "never" }),
    });
    assert.equal(dirtySummary.stopReason, SHIFT_STOP_REASONS.dirty_worktree);
    assert.equal(dirtySummary.itemsAttempted, 0);
  });

  it("auto-resumes an interrupted in_progress item with a matching saved checkpoint before claiming new items", async (t) => {
    const fx = await createTempShiftRepo();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueueMany([
      makeItemInput("interrupted-1", "file1.ts", "high"),
      makeItemInput("fresh-2", "file2.ts", "medium"),
    ]);
    const claimed = await queue.claimNext();
    assert.equal(claimed?.id, "interrupted-1");

    const saver = new CheckpointSaver(fx.stateDir);
    await saver.save(
      "thread-interrupted-1",
      "run-old",
      {
        id: "cp-0",
        phase: "after_superstep",
        superstep: 0,
        createdAt: new Date().toISOString(),
        completedNodeIds: ["prepare"],
        scheduledNodeIds: ["prepare"],
        matchedEdgeIds: [],
        nextNodeIds: ["apply"],
        state: {},
      },
      {
        idempotencyRunId: "thread-interrupted-1",
        workItem: claimed,
        stepState: { branchName: buildBranchName(claimed!), baseBranch: "main" },
      },
    );

    const callOrder: Array<{ resumeThreadId?: string }> = [];
    const summary = await runShift({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
      workQueue: queue,
      checkpointSaver: saver,
      runOneImpl: async (opts) => {
        callOrder.push({ resumeThreadId: opts.resumeThreadId });
        if (opts.resumeThreadId !== undefined) {
          await queue.transition("interrupted-1", WORK_ITEM_STATUSES.done);
          return {
            status: SHIFT_RUN_STATUSES.done,
            threadId: opts.resumeThreadId,
            workItemId: "interrupted-1",
            resumed: true,
            workerCostUsd: 0.02,
          };
        }
        const next = await queue.claimNext();
        if (next === null) {
          return { status: SHIFT_RUN_STATUSES.empty };
        }
        await queue.transition(next.id, WORK_ITEM_STATUSES.done);
        return {
          status: SHIFT_RUN_STATUSES.done,
          workItemId: next.id,
          resumed: false,
          workerCostUsd: 0.01,
        };
      },
    });

    assert.equal(summary.stopReason, SHIFT_STOP_REASONS.completed_queue);
    assert.equal(summary.resumed, 1);
    assert.equal(summary.succeeded, 2);
    assert.equal(callOrder[0].resumeThreadId, "thread-interrupted-1");
    assert.equal(callOrder[1].resumeThreadId, undefined);
  });

  it("rejects a concurrent second runShift on the same stateDir with LockError(LOCKED)", async (t) => {
    const fx = await createTempShiftRepo();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    let releaseFirst: () => void = () => undefined;
    let signalInside!: () => void;
    const insidePromise = new Promise<void>((resolve) => {
      signalInside = resolve;
    });
    const gatePromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstShift = runShift({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
      lockOptions: { pid: 55001, isPidAliveImpl: () => true },
      runOneImpl: async () => {
        signalInside();
        await gatePromise;
        return { status: SHIFT_RUN_STATUSES.empty };
      },
    });

    await insidePromise;

    await assert.rejects(
      () =>
        runShift({
          repoPath: fx.repoDir,
          stateDir: fx.stateDir,
          runsDir: fx.runsDir,
          noPush: true,
          lockOptions: { pid: 55002, isPidAliveImpl: () => true },
        }),
      (error: unknown) => error instanceof LockError && error.code === LOCK_ERROR_CODES.LOCKED,
    );

    releaseFirst();
    const completed = await firstShift;
    assert.equal(completed.stopReason, SHIFT_STOP_REASONS.completed_queue);
  });
});
