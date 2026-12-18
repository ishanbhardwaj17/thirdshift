import assert from "node:assert/strict";
import { execFile, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  GIT_ERROR_CODES,
  GitAdapter,
  buildBranchName,
} from "../src/adapters/git-adapter.ts";
import {
  GitHubPrAdapter,
  type PullRequestResult,
} from "../src/adapters/github-pr.ts";
import { SonarClient } from "../src/adapters/sonar-client.ts";
import { CheckpointSaver } from "../src/engine/checkpoint-saver.ts";
import {
  SHIFT_RUN_STATUSES,
  buildWorkerEnv,
  runOneShiftItem,
} from "../src/engine/shift-runner.ts";
import { IdempotencyLedger, buildIdempotencyKey } from "../src/state/ledger.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_STATUSES,
  WORK_ITEM_TYPES,
  type NewWorkItemInput,
} from "../src/state/work-item.ts";
import { WorkQueue } from "../src/state/work-queue.ts";
import { atomicWriteFile } from "../src/utils/atomic-fs.ts";
import {
  WORKER_STATUSES,
  type AgentWorker,
  type WorkerResult,
  type WorkerTask,
} from "../src/workers/agent-worker.ts";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, "..", "src", "bin", "thirdshift.ts");

async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function createTempFixtureEnv(): Promise<{
  root: string;
  bareDir: string;
  repoDir: string;
  stateDir: string;
  runsDir: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-shift-runner-"));
  const bareDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "repo");
  const stateDir = path.join(root, "state");
  const runsDir = path.join(root, "runs");

  await mkdir(bareDir, { recursive: true });
  await gitRaw(bareDir, ["init", "--bare", "--initial-branch=main"]);
  await gitRaw(root, ["clone", bareDir, repoDir]);
  await gitRaw(repoDir, ["config", "user.name", "ThirdShift Test"]);
  await gitRaw(repoDir, ["config", "user.email", "test@example.invalid"]);

  await writeFile(path.join(repoDir, "app.ts"), "export const value = 1;\n", "utf8");
  await gitRaw(repoDir, ["add", "app.ts"]);
  await gitRaw(repoDir, ["commit", "-m", "chore: initial commit"]);
  await gitRaw(repoDir, ["push", "-u", "origin", "main"]);

  return { root, bareDir, repoDir, stateDir, runsDir };
}

function makeQueueInput(overrides: Partial<NewWorkItemInput> = {}): NewWorkItemInput {
  return {
    id: "sonar-item-1234",
    fingerprint: "sonar:proj:ts:S1234:app.ts:1:0-1:20",
    source: WORK_ITEM_SOURCES.sonar,
    type: WORK_ITEM_TYPES.reliability,
    severity: WORK_ITEM_SEVERITIES.high,
    title: "Fix numeric comparison",
    description: "Ensure numeric value is handled safely.",
    filePath: "app.ts",
    line: 1,
    ruleId: "ts:S1234",
    ...overrides,
  };
}

function createFakeWorker(
  onRun: (task: WorkerTask) => Promise<Partial<WorkerResult>> | Partial<WorkerResult>,
): AgentWorker {
  return {
    name: "fake-worker",
    run: async (task: WorkerTask): Promise<WorkerResult> => {
      const partial = await onRun(task);
      if (task.transcriptPath !== undefined) {
        await atomicWriteFile(task.transcriptPath, "Fake worker transcript [REDACTED]\n");
      }
      return {
        status: WORKER_STATUSES.succeeded,
        exitCode: 0,
        summary: "Applied minimal fix cleanly.",
        durationMs: 42,
        costUsd: 0.012,
        sessionId: "sess_test_1",
        rawOutputPath: task.transcriptPath,
        ...partial,
      };
    },
  };
}

function createMockGhSpawn(options: {
  existingPr?: PullRequestResult | null;
  createdPr: PullRequestResult;
  onCreate?: () => void;
}): typeof spawn {
  return ((_command: string, args: readonly string[] = []) => {
    const child = new EventEmitter() as ChildProcess & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      killed: boolean;
      exitCode: number | null;
      kill: () => boolean;
    };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = stdin;
    child.killed = false;
    child.exitCode = null;
    child.kill = () => true;

    stdin.on("data", () => undefined);
    stdin.on("finish", () => {
      setImmediate(() => {
        if (args[0] === "pr" && args[1] === "list") {
          const list = options.existingPr ? [options.existingPr] : [];
          stdout.write(JSON.stringify(list));
        } else if (args[0] === "pr" && args[1] === "create") {
          options.onCreate?.();
          stdout.write(`${options.createdPr.url}\n`);
        } else if (args[0] === "pr" && args[1] === "view") {
          stdout.write(JSON.stringify(options.createdPr));
        } else {
          stdout.write("[]");
        }
        stdout.end();
        stderr.end();
        child.exitCode = 0;
        child.emit("close", 0);
      });
    });

    return child;
  }) as unknown as typeof spawn;
}

describe("shift-runner end-to-end offline tests", () => {
  it("buildWorkerEnv strips ThirdShift orchestrator/SCM tokens while preserving user/OS vars", () => {
    const env = buildWorkerEnv({
      PATH: "/usr/bin",
      SONAR_TOKEN: "squ_secret",
      GROQ_API_KEY: "gsk_secret",
      GH_TOKEN: "ghp_secret",
      GITHUB_TOKEN: "ghp_secret_2",
      OMEGA_STORE_KEY: "base64key",
      ANTHROPIC_API_KEY: "user_tirion_provider_key",
      CUSTOM_VAR: "keep-me",
    });

    assert.equal(env.SONAR_TOKEN, undefined);
    assert.equal(env.GROQ_API_KEY, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.OMEGA_STORE_KEY, undefined);
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.ANTHROPIC_API_KEY, "user_tirion_provider_key");
    assert.equal(env.CUSTOM_VAR, "keep-me");
  });

  it("claims highest-priority item, edits, commits, pushes, opens draft PR, and records NONE quality gate honestly", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueueMany([
      makeQueueInput({
        id: "low-item-1",
        fingerprint: "fp-low",
        severity: WORK_ITEM_SEVERITIES.low,
        title: "Low priority item",
      }),
      makeQueueInput({
        id: "crit-item-99",
        fingerprint: "fp-crit",
        severity: WORK_ITEM_SEVERITIES.critical,
        title: "Critical security fix",
        type: WORK_ITEM_TYPES.security,
        ruleId: "ts:S5852",
      }),
    ]);

    const expectedBranch = buildBranchName(queue.getById("crit-item-99")!);
    const mockPr: PullRequestResult = {
      number: 7,
      url: "https://github.com/org/repo/pull/7",
      headRefName: expectedBranch,
      baseRefName: "main",
      title: "fix(security): Critical security fix",
      state: "OPEN",
      isDraft: true,
    };

    let prCreateCalls = 0;
    const prAdapter = new GitHubPrAdapter({
      repoPath: fx.repoDir,
      spawnImpl: createMockGhSpawn({
        existingPr: null,
        createdPr: mockPr,
        onCreate: () => {
          prCreateCalls += 1;
        },
      }),
    });

    const sonarClient = new SonarClient({
      token: "mock-sonar-token",
      fetchImpl: async () =>
        new Response(JSON.stringify({ projectStatus: { status: "NONE", conditions: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const worker = createFakeWorker(async (task) => {
      await writeFile(path.join(task.repoPath, "app.ts"), "export const value = 2;\n", "utf8");
      return { summary: "Updated value safely." };
    });

    const result = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      projectKey: "org_repo",
      workQueue: queue,
      prAdapter,
      worker,
      sonarClient,
      threadId: "thread-happy-1",
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.done);
    assert.equal(result.workItemId, "crit-item-99");
    assert.equal(result.branchName, expectedBranch);
    assert.equal(result.baseBranch, "main");
    assert.equal(result.pushed, true);
    assert.equal(result.prUrl, mockPr.url);
    assert.equal(result.prNumber, 7);
    assert.equal(result.qualityGateStatus, "NONE");
    assert.equal(prCreateCalls, 1);

    const git = new GitAdapter({ repoPath: fx.repoDir });
    assert.equal(await git.hasRemoteBranch(expectedBranch), true);
    assert.equal(queue.getById("crit-item-99")?.status, WORK_ITEM_STATUSES.done);
    assert.equal(queue.getById("low-item-1")?.status, WORK_ITEM_STATUSES.pending);

    assert.ok(result.runRecordPath !== undefined);
    const savedRun = JSON.parse(await readFile(result.runRecordPath, "utf8")) as {
      result: { qualityGateStatus: string; prUrl: string };
    };
    assert.equal(savedRun.result.qualityGateStatus, "NONE");
    assert.equal(savedRun.result.prUrl, mockPr.url);

    assert.ok(result.transcriptPath !== undefined);
    const transcript = await readFile(result.transcriptPath, "utf8");
    assert.match(transcript, /Fake worker transcript/);
  });

  it("supports --no-push mode: commits locally without pushing or opening a PR", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueue(makeQueueInput({ id: "local-only-1", fingerprint: "fp-local-1" }));

    let prCalled = false;
    const prAdapter = new GitHubPrAdapter({
      repoPath: fx.repoDir,
      spawnImpl: createMockGhSpawn({
        createdPr: {
          number: 1,
          url: "https://github.com/org/repo/pull/1",
          headRefName: "b",
          baseRefName: "main",
          title: "t",
          state: "OPEN",
          isDraft: true,
        },
        onCreate: () => {
          prCalled = true;
        },
      }),
    });

    const worker = createFakeWorker(async (task) => {
      await writeFile(path.join(task.repoPath, "app.ts"), "export const value = 3;\n", "utf8");
      return {};
    });

    const result = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
      workQueue: queue,
      prAdapter,
      worker,
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.done);
    assert.equal(result.pushed, false);
    assert.equal(result.prUrl, undefined);
    assert.equal(prCalled, false);
    assert.ok(result.commitSha !== undefined);

    const git = new GitAdapter({ repoPath: fx.repoDir });
    assert.equal(await git.hasRemoteBranch(result.branchName!), false);
    assert.equal(queue.getById("local-only-1")?.status, WORK_ITEM_STATUSES.done);
  });

  it("transitions item to skipped when worker produces zero file changes", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueue(makeQueueInput({ id: "noop-item-1", fingerprint: "fp-noop" }));

    const worker = createFakeWorker(async () => ({ summary: "Already fixed, no changes needed." }));

    const result = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
      workQueue: queue,
      worker,
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.skipped);
    assert.equal(result.skipReason, "no_changes");
    assert.equal(result.commitSha, undefined);
    assert.equal(queue.getById("noop-item-1")?.status, WORK_ITEM_STATUSES.skipped);
  });

  it("rejects worker edits to sensitive files (.env) with SENSITIVE_FILE and refuses to commit", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueue(makeQueueInput({ id: "sensitive-1", fingerprint: "fp-sens" }));

    const worker = createFakeWorker(async (task) => {
      await writeFile(path.join(task.repoPath, ".env"), "SECRET=oops\n", "utf8");
      return {};
    });

    const result = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
      workQueue: queue,
      worker,
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.failed);
    assert.equal(result.errorCode, GIT_ERROR_CODES.SENSITIVE_FILE);
    assert.equal(result.commitSha, undefined);
    assert.equal(queue.getById("sensitive-1")?.status, WORK_ITEM_STATUSES.failed);
  });

  it("refuses to start on main when worktree has uncommitted changes (DIRTY_WORKTREE) without burning a queue attempt", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    await writeFile(path.join(fx.repoDir, "app.ts"), "export const dirty = true;\n", "utf8");
    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueue(makeQueueInput({ id: "dirty-1", fingerprint: "fp-dirty" }));

    let workerInvoked = false;
    const worker = createFakeWorker(async () => {
      workerInvoked = true;
      return {};
    });

    const result = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
      workQueue: queue,
      worker,
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.failed);
    assert.equal(result.errorCode, GIT_ERROR_CODES.DIRTY_WORKTREE);
    assert.equal(workerInvoked, false);
    assert.equal(queue.getById("dirty-1")?.status, WORK_ITEM_STATUSES.pending);
    assert.equal(queue.getById("dirty-1")?.attempts, 0);
  });

  it("fails cleanly with missing_repo when repoPath does not exist", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-missing-repo-"));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const missingPath = path.join(root, "does-not-exist");
    const result = await runOneShiftItem({
      repoPath: missingPath,
      stateDir: path.join(root, "state"),
      runsDir: path.join(root, "runs"),
      noPush: true,
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.failed);
    assert.equal(result.errorCode, "missing_repo");
    assert.match(result.error ?? "", /does not exist/i);
  });

  it("fires onHeartbeat during slow worker execution and cleans up afterward", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    await queue.enqueue(makeQueueInput({ id: "hb-item-1", fingerprint: "fp-hb-1" }));

    const heartbeats: number[] = [];
    const worker = createFakeWorker(async (task) => {
      await new Promise((resolve) => setTimeout(resolve, 90));
      await writeFile(path.join(task.repoPath, "app.ts"), "export const value = 77;\n", "utf8");
      return {};
    });

    const result = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
      workQueue: queue,
      worker,
      heartbeatIntervalMs: 25,
      onHeartbeat: (elapsedMs) => {
        heartbeats.push(elapsedMs);
      },
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.done);
    const countAfterFinish = heartbeats.length;
    assert.ok(countAfterFinish >= 2, `Expected >=2 heartbeats, got ${countAfterFinish}`);

    // Verify timer was cleared in finally (no further heartbeats fire)
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(heartbeats.length, countAfterFinish);
  });

  it("returns { status: 'empty' } cleanly when queue has no pending items", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const result = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      noPush: true,
    });

    assert.deepEqual(result, { status: SHIFT_RUN_STATUSES.empty });
  });

  it("recovers cleanly from a crash mid-gh.create_pr without duplicating commit, push, or PR", async (t) => {
    const fx = await createTempFixtureEnv();
    t.after(async () => {
      await rm(fx.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fx.stateDir);
    await queue.load();
    const { item } = await queue.enqueue(
      makeQueueInput({ id: "reconcile-item-1", fingerprint: "fp-reconcile" }),
    );
    const branchName = buildBranchName(item);
    const threadId = "thread-crash-pr";

    // Run 1: fails inside gh.create_pr AFTER commit and push succeeded (simulating crash mid-PR creation)
    const failingPrAdapter = new GitHubPrAdapter({
      repoPath: fx.repoDir,
      spawnImpl: (() => {
        const child = new EventEmitter() as ChildProcess & {
          stdout: PassThrough;
          stderr: PassThrough;
          stdin: PassThrough;
          killed: boolean;
          exitCode: number | null;
          kill: () => boolean;
        };
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.killed = false;
        child.exitCode = null;
        child.kill = () => true;
        child.stdin.on("data", () => undefined);
        child.stdin.on("finish", () => {
          setImmediate(() => {
            child.stderr.write("Transient disconnect after PR created on server\n");
            child.stdout.end();
            child.stderr.end();
            child.exitCode = 1;
            child.emit("close", 1);
          });
        });
        return child;
      }) as unknown as typeof spawn,
    });

    let workerCalls = 0;
    const worker = createFakeWorker(async (task) => {
      workerCalls += 1;
      await writeFile(path.join(task.repoPath, "app.ts"), "export const value = 99;\n", "utf8");
      return { summary: "Fixed issue once." };
    });

    const firstAttempt = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      threadId,
      workQueue: queue,
      prAdapter: failingPrAdapter,
      worker,
    });
    assert.equal(firstAttempt.status, SHIFT_RUN_STATUSES.failed);
    assert.equal(workerCalls, 1);

    // Simulate an in-flight crash state: PR key stuck in "started" on disk and item back in_progress
    const ledgerForCrash = new IdempotencyLedger(fx.stateDir);
    await ledgerForCrash.load();
    const prKey = buildIdempotencyKey({
      runId: threadId,
      workItemId: item.id,
      step: "gh.create_pr",
    });
    await ledgerForCrash.recordStarted(prKey, "gh.create_pr", item.id);

    await queue.transition(item.id, WORK_ITEM_STATUSES.pending);
    await queue.transition(item.id, WORK_ITEM_STATUSES.in_progress);

    // Run 2 (resume): existing PR is found on GitHub -> reconcile promotes without calling gh pr create or worker!
    const existingPr: PullRequestResult = {
      number: 42,
      url: "https://github.com/org/repo/pull/42",
      headRefName: branchName,
      baseRefName: "main",
      title: "fix(reliability): Fix numeric comparison",
      state: "OPEN",
      isDraft: true,
    };

    let prCreateCallsOnResume = 0;
    const recoveredPrAdapter = new GitHubPrAdapter({
      repoPath: fx.repoDir,
      spawnImpl: createMockGhSpawn({
        existingPr,
        createdPr: existingPr,
        onCreate: () => {
          prCreateCallsOnResume += 1;
        },
      }),
    });

    const resumed = await runOneShiftItem({
      repoPath: fx.repoDir,
      stateDir: fx.stateDir,
      runsDir: fx.runsDir,
      resumeThreadId: threadId,
      workQueue: queue,
      prAdapter: recoveredPrAdapter,
      worker,
    });

    assert.equal(resumed.status, SHIFT_RUN_STATUSES.done);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.prUrl, existingPr.url);
    assert.equal(resumed.prNumber, 42);
    assert.equal(workerCalls, 1);
    assert.equal(prCreateCallsOnResume, 0);
    assert.equal(queue.getById(item.id)?.status, WORK_ITEM_STATUSES.done);
  });

  it("CLI `thirdshift status` reports queue, ledger, checkpoints, and in-progress items", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-status-cli-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const queue = new WorkQueue(tempDir);
    await queue.load();
    await queue.enqueue(makeQueueInput({ id: "status-item-1", fingerprint: "fp-status-1" }));
    await queue.claimNext();

    const ledger = new IdempotencyLedger(tempDir);
    await ledger.load();
    await ledger.recordStarted("k1", "git.commit", "status-item-1");
    await ledger.recordCompleted("k1", { sha: "abc" });

    const saver = new CheckpointSaver(tempDir);
    await saver.save("status-thread-1", "run-1", {
      id: "cp-1",
      phase: "after_superstep",
      superstep: 0,
      createdAt: new Date().toISOString(),
      completedNodeIds: ["prepare"],
      scheduledNodeIds: ["prepare"],
      matchedEdgeIds: [],
      nextNodeIds: ["apply"],
      state: {},
    });

    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, "status", "--state-dir", tempDir],
      { windowsHide: true },
    );

    assert.match(stdout, /ThirdShift Status/);
    assert.match(stdout, /"in_progress":1/);
    assert.match(stdout, /"completed":1/);
    assert.match(stdout, /Checkpoints: 1/);
    assert.match(stdout, /status-thread-1/);
    assert.match(stdout, /status-item-1/);
  });
});
