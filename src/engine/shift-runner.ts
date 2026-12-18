import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "@future-agi/omega-core";
import {
  GIT_ERROR_CODES,
  GitAdapter,
  GitError,
  buildBranchName,
  isSensitiveFilePath,
} from "../adapters/git-adapter.ts";
import {
  GitHubPrAdapter,
  buildPrBody,
  buildPrTitle,
  type PullRequestResult,
} from "../adapters/github-pr.ts";
import type { SonarClient, SonarQualityGateStatusValue } from "../adapters/sonar-client.ts";
import { DocsDriftScout, type DocsDriftScoutOptions } from "../scouts/docs-drift-scout.ts";
import {
  IdempotencyLedger,
  buildIdempotencyKey,
} from "../state/ledger.ts";
import {
  WORK_ITEM_SOURCES,
  WORK_ITEM_STATUSES,
  type WorkItem,
  type WorkItemSource,
} from "../state/work-item.ts";
import { WorkQueue } from "../state/work-queue.ts";
import { atomicWriteJson } from "../utils/atomic-fs.ts";
import { terminateChildProcessTree } from "../utils/process-tree.ts";
import {
  WORKER_STATUSES,
  buildFixPrompt,
  type AgentWorker,
  type WorkerStatus,
} from "../workers/agent-worker.ts";
import {
  TIRION_ACCESS_LEVELS,
  TIRION_PERMISSION_MODES,
  TirionWorker,
  redactSensitiveText,
} from "../workers/tirion-worker.ts";
import {
  CheckpointError,
  CheckpointSaver,
  sanitizeThreadId,
} from "./checkpoint-saver.ts";
import {
  resumeShiftWorkflow,
  runShiftWorkflow,
  type ShiftStepContext,
  type ShiftStepHooks,
} from "./workflow.ts";

const STRIPPED_WORKER_ENV_KEYS = new Set([
  "SONAR_TOKEN",
  "GROQ_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "OMEGA_STORE_KEY",
]);

const DEFAULT_WORKER_TIMEOUT_MS = 300_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_FLAKY_VERIFY_RUNS = 3;
const MAX_VERIFY_OUTPUT_BYTES = 256 * 1024;

export const SHIFT_RUN_STATUSES = {
  empty: "empty",
  done: "done",
  skipped: "skipped",
  failed: "failed",
} as const;

export type ShiftRunStatus =
  (typeof SHIFT_RUN_STATUSES)[keyof typeof SHIFT_RUN_STATUSES];

export interface ShiftVerifyCommand {
  command: string;
  args?: readonly string[];
  timeoutMs?: number;
}

export type ShiftVerifyFn = (ctx: {
  repoPath: string;
  branchName: string;
  workItem: WorkItem;
}) => Promise<string | void> | string | void;

export interface ShiftRunnerOptions {
  repoPath: string;
  stateDir: string;
  runsDir: string;
  projectKey?: string;
  baseBranch?: string;
  threadId?: string;
  workerTimeoutMs?: number;
  providerProfile?: string;
  inProcess?: boolean;
  effort?: string;
  model?: string;
  noPush?: boolean;
  noPr?: boolean;
  requireQualityGate?: boolean;
  resumeThreadId?: string;
  verifyMaxAttempts?: number;
  signal?: AbortSignal;
  onHeartbeat?: (elapsedMs: number) => void;
  heartbeatIntervalMs?: number;
  verifyCommand?: ShiftVerifyCommand | string;
  verifyArgs?: readonly string[];
  verifyRuns?: number;
  verifyFn?: ShiftVerifyFn;
  onStepCompleted?: (stepId: string, output: unknown) => Promise<void> | void;
  workQueue?: WorkQueue;
  ledger?: IdempotencyLedger;
  checkpointSaver?: CheckpointSaver;
  git?: GitAdapter;
  prAdapter?: GitHubPrAdapter;
  worker?: AgentWorker;
  sonarClient?: SonarClient;
}

export interface ShiftRunOneResult {
  status: ShiftRunStatus;
  source?: WorkItemSource;
  threadId?: string;
  workItemId?: string;
  resumed?: boolean;
  branchName?: string;
  baseBranch?: string;
  commitSha?: string;
  pushed?: boolean;
  prUrl?: string;
  prNumber?: number;
  skipReason?: string;
  qualityGateStatus?: SonarQualityGateStatusValue;
  workerStatus?: WorkerStatus;
  workerCostUsd?: number;
  workerDurationMs?: number;
  workerSessionId?: string;
  transcriptPath?: string;
  runRecordPath?: string;
  error?: string;
  errorCode?: string;
}

interface ShiftStepState {
  branchName?: string;
  baseBranch?: string;
  skipReason?: string;
  commitSha?: string;
  pushed?: boolean;
  prUrl?: string;
  prNumber?: number;
  qualityGateStatus?: SonarQualityGateStatusValue;
  verificationNotes?: string;
  workerStatus?: WorkerStatus;
  workerExitCode?: number | null;
  workerCostUsd?: number;
  workerDurationMs?: number;
  workerSessionId?: string;
  workerSummary?: string;
  transcriptPath?: string;
}

interface WorkerLedgerSnapshot {
  status: WorkerStatus;
  exitCode: number | null;
  summary: string;
  durationMs: number;
  costUsd?: number;
  sessionId?: string;
  transcriptPath?: string;
}

interface CommitLedgerSnapshot {
  sha: string;
  committedFiles: string[];
}

export function buildWorkerEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (STRIPPED_WORKER_ENV_KEYS.has(key.toUpperCase())) {
      continue;
    }
    if (value !== undefined) {
      filtered[key] = value;
    }
  }
  return filtered;
}

function getTypedErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function resolveVerifyCommandSpec(
  options: ShiftRunnerOptions,
  workItem: WorkItem,
): ShiftVerifyCommand | null {
  if (typeof options.verifyCommand === "string") {
    const cmd = options.verifyCommand.trim();
    if (cmd.length === 0) {
      return null;
    }
    return { command: cmd, args: options.verifyArgs };
  }
  if (options.verifyCommand !== undefined) {
    return options.verifyCommand;
  }
  if (workItem.source === WORK_ITEM_SOURCES.flaky) {
    const metaCmd = workItem.metadata?.verifyCommand;
    if (typeof metaCmd === "string" && metaCmd.trim().length > 0) {
      const metaArgsRaw = workItem.metadata?.verifyArgs;
      const metaArgs = Array.isArray(metaArgsRaw)
        ? metaArgsRaw.filter((entry): entry is string => typeof entry === "string")
        : [];
      return { command: metaCmd.trim(), args: metaArgs };
    }
  }
  return null;
}

function resolveVerifyRunCount(
  options: ShiftRunnerOptions,
  workItem: WorkItem,
  spec: ShiftVerifyCommand | null,
): number {
  if (spec === null) {
    return 0;
  }
  if (options.verifyRuns !== undefined) {
    return Math.max(0, options.verifyRuns);
  }
  if (workItem.source === WORK_ITEM_SOURCES.flaky) {
    return DEFAULT_FLAKY_VERIFY_RUNS;
  }
  return 1;
}

async function executeVerifyOnce(
  spec: ShiftVerifyCommand,
  repoPath: string,
  signal?: AbortSignal,
): Promise<{ code: number | null; detail: string; timedOut: boolean; aborted: boolean }> {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  let timedOut = false;
  let aborted = false;

  if (signal?.aborted) {
    return { code: null, detail: "Verification aborted before launch.", timedOut: false, aborted: true };
  }

  const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const verifyEnv = buildWorkerEnv(process.env);
      delete verifyEnv.NODE_TEST_CONTEXT;
      const child = spawn(spec.command, spec.args ?? [], {
        cwd: repoPath,
        env: verifyEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildProcessTree(child);
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        terminateChildProcessTree(child);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes < MAX_VERIFY_OUTPUT_BYTES) {
          const take = chunk.subarray(0, MAX_VERIFY_OUTPUT_BYTES - stdoutBytes);
          stdoutChunks.push(take);
          stdoutBytes += take.byteLength;
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes < MAX_VERIFY_OUTPUT_BYTES) {
          const take = chunk.subarray(0, MAX_VERIFY_OUTPUT_BYTES - stderrBytes);
          stderrChunks.push(take);
          stderrBytes += take.byteLength;
        }
      });
      child.once("error", (err: Error) => {
        cleanup();
        reject(err);
      });
      child.once("close", (code: number | null) => {
        cleanup();
        resolve({
          code,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });
    },
  );

  const detail = redactSensitiveText(
    (outcome.stderr.trim() || outcome.stdout.trim() || `exit code ${String(outcome.code)}`).slice(
      0,
      400,
    ),
    [],
    process.env,
  );
  return { code: outcome.code, detail, timedOut, aborted };
}

async function verifyDocsDriftResolved(
  repoPath: string,
  workItem: WorkItem,
  signal?: AbortSignal,
): Promise<string> {
  const scoutOptions: DocsDriftScoutOptions = {};
  if (workItem.filePath !== undefined && workItem.filePath.trim().length > 0) {
    scoutOptions.paths = [workItem.filePath];
  }
  const metaHelpCmd = workItem.metadata?.helpCommand;
  if (typeof metaHelpCmd === "string" && metaHelpCmd.trim().length > 0) {
    scoutOptions.helpCommand = metaHelpCmd.trim();
  }
  const metaHelpArgs = workItem.metadata?.helpArgs;
  if (Array.isArray(metaHelpArgs)) {
    scoutOptions.helpArgs = metaHelpArgs.filter((entry): entry is string => typeof entry === "string");
  }
  const metaCliName = workItem.metadata?.cliName;
  if (typeof metaCliName === "string" && metaCliName.trim().length > 0) {
    scoutOptions.cliName = metaCliName.trim();
  }

  const scout = new DocsDriftScout(scoutOptions);
  const remaining = await scout.discover({ repoPath, signal });

  const normalizedFile = workItem.filePath?.replace(/\\/g, "/");
  const targetMeta =
    typeof workItem.metadata?.target === "string" ? workItem.metadata.target.trim() : undefined;

  const stillPresent = remaining.some((candidate) => {
    if (candidate.fingerprint === workItem.fingerprint) {
      return true;
    }
    const candFile = candidate.filePath?.replace(/\\/g, "/");
    const candTarget =
      typeof candidate.metadata?.target === "string" ? candidate.metadata.target.trim() : undefined;
    return (
      normalizedFile !== undefined &&
      candFile === normalizedFile &&
      workItem.ruleId !== undefined &&
      candidate.ruleId === workItem.ruleId &&
      targetMeta !== undefined &&
      targetMeta.length > 0 &&
      candTarget === targetMeta
    );
  });

  if (stillPresent) {
    const label = targetMeta ?? workItem.filePath ?? workItem.id;
    throw new Error(
      `Docs drift verification failed: issue "${workItem.ruleId ?? "docs"}" (${label}) is still present in ${workItem.filePath ?? "docs"}.`,
    );
  }

  return `Docs drift re-check passed for ${workItem.filePath ?? "docs"}.`;
}

async function runVerifyCommand(
  spec: ShiftVerifyCommand,
  repoPath: string,
  runs = 1,
  signal?: AbortSignal,
): Promise<string> {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  for (let runIndex = 1; runIndex <= runs; runIndex += 1) {
    const attempt = await executeVerifyOnce(spec, repoPath, signal);
    if (attempt.aborted) {
      throw new Error(`Verification aborted on run ${runIndex}/${runs}.`);
    }
    if (attempt.timedOut) {
      throw new Error(
        runs > 1
          ? `Stability check timed out on run ${runIndex}/${runs} after ${timeoutMs}ms.`
          : `Verification command timed out after ${timeoutMs}ms.`,
      );
    }
    if (attempt.code !== 0) {
      throw new Error(
        runs > 1
          ? `Stability check failed on run ${runIndex}/${runs} (${spec.command}): ${attempt.detail}`
          : `Verification command failed (${spec.command}): ${attempt.detail}`,
      );
    }
  }

  return runs > 1
    ? `Stability verification passed (${runs}/${runs} consecutive runs): ${spec.command}`
    : `Verification command passed: ${spec.command}`;
}

function createDefaultWorker(options: ShiftRunnerOptions): AgentWorker {
  return new TirionWorker({
    access: TIRION_ACCESS_LEVELS.workspace,
    permissionMode: TIRION_PERMISSION_MODES.failOnAsk,
    providerProfile: options.providerProfile,
    inProcess: options.inProcess ?? true,
    effort: options.effort,
    model: options.model,
    env: buildWorkerEnv(process.env),
  });
}

async function checkRepoDirectoryExists(repoPath: string): Promise<boolean> {
  try {
    const info = await stat(repoPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function ensureQueueAndLedger(options: ShiftRunnerOptions): Promise<{
  workQueue: WorkQueue;
  ledger: IdempotencyLedger;
  checkpointSaver: CheckpointSaver;
}> {
  const workQueue = options.workQueue ?? new WorkQueue(options.stateDir);
  if (options.workQueue === undefined) {
    await workQueue.load();
  }

  const ledger = options.ledger ?? new IdempotencyLedger(options.stateDir);
  if (options.ledger === undefined) {
    await ledger.load();
  }

  const checkpointSaver = options.checkpointSaver ?? new CheckpointSaver(options.stateDir);
  return { workQueue, ledger, checkpointSaver };
}

function createShiftHooks(params: {
  options: ShiftRunnerOptions;
  repoPath: string;
  runsDir: string;
  git: GitAdapter;
  prAdapter: GitHubPrAdapter;
  worker: AgentWorker;
  captureFailure: (code: string | undefined, message: string) => void;
}): ShiftStepHooks {
  const { options, repoPath, runsDir, git, prAdapter, worker, captureFailure } = params;
  const workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;

  const wrapFailure = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error: unknown) {
      const code = getTypedErrorCode(error);
      const message = error instanceof Error ? error.message : String(error);
      captureFailure(code, redactSensitiveText(message, [], process.env));
      throw error;
    }
  };

  return {
    onStepCompleted: options.onStepCompleted,

    prepare: async (ctx: ShiftStepContext): Promise<JsonObject> =>
      wrapFailure(async () => {
        const state = ctx.stepState as ShiftStepState;
        if (!(await git.isRepo())) {
          throw new GitError(
            `Target path "${repoPath}" is not a Git repository.`,
            GIT_ERROR_CODES.NOT_A_REPO,
          );
        }

        const branchName = state.branchName ?? buildBranchName(ctx.workItem);
        const baseBranch =
          state.baseBranch ??
          (options.baseBranch !== undefined && options.baseBranch.trim().length > 0
            ? options.baseBranch.trim()
            : await git.getDefaultBranch());

        const currentBranch = await git.getCurrentBranch();
        if (currentBranch !== branchName && !(await git.isClean())) {
          throw new GitError(
            `Working tree at "${repoPath}" has uncommitted changes on branch "${currentBranch}". Commit or stash changes before running ThirdShift.`,
            GIT_ERROR_CODES.DIRTY_WORKTREE,
          );
        }

        const branchOutcome = await git.ensureWorkBranch(branchName, baseBranch);
        state.branchName = branchOutcome.branch;
        state.baseBranch = baseBranch;

        return {
          branchName: branchOutcome.branch,
          baseBranch,
          created: branchOutcome.created,
        };
      }),

    apply: async (ctx: ShiftStepContext): Promise<JsonObject> =>
      wrapFailure(async () => {
        const state = ctx.stepState as ShiftStepState;
        const branchName = state.branchName ?? buildBranchName(ctx.workItem);
        const shortId = ctx.workItem.id.slice(0, 8);
        const transcriptPath = path.join(
          runsDir,
          "transcripts",
          `${sanitizeThreadId(ctx.threadId)}.log`,
        );

        const applyKey = buildIdempotencyKey({
          runId: ctx.runId,
          workItemId: ctx.workItem.id,
          step: "worker.apply",
        });

        const outcome = await ctx.ledger.runOnce<WorkerLedgerSnapshot>(
          applyKey,
          "worker.apply",
          async () => {
            const prompt = buildFixPrompt(ctx.workItem, repoPath);
            const workerStartedAt = Date.now();
            const heartbeatTimer =
              options.onHeartbeat !== undefined
                ? setInterval(() => {
                    options.onHeartbeat?.(Date.now() - workerStartedAt);
                  }, Math.max(10, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS))
                : null;

            let workerResult;
            try {
              workerResult = await worker.run({
                workItem: ctx.workItem,
                repoPath,
                prompt,
                timeoutMs: workerTimeoutMs,
                signal: options.signal,
                transcriptPath,
              });
            } finally {
              if (heartbeatTimer !== null) {
                clearInterval(heartbeatTimer);
              }
            }

            state.workerStatus = workerResult.status;
            state.workerExitCode = workerResult.exitCode;
            state.workerDurationMs = workerResult.durationMs;
            state.workerCostUsd = workerResult.costUsd;
            state.workerSessionId = workerResult.sessionId;
            state.workerSummary = workerResult.summary;
            state.transcriptPath = workerResult.rawOutputPath ?? transcriptPath;

            if (workerResult.status !== WORKER_STATUSES.succeeded) {
              const detail = workerResult.error ?? workerResult.summary;
              const workerErr = Object.assign(
                new Error(`Worker failed (${workerResult.status}): ${detail}`),
                { code: workerResult.status },
              );
              throw workerErr;
            }

            return {
              status: workerResult.status,
              exitCode: workerResult.exitCode,
              summary: workerResult.summary,
              durationMs: workerResult.durationMs,
              costUsd: workerResult.costUsd,
              sessionId: workerResult.sessionId,
              transcriptPath: workerResult.rawOutputPath ?? transcriptPath,
            };
          },
          {
            workItemId: ctx.workItem.id,
            reconcile: async () => {
              const hasChanges = !(await git.isClean());
              const hasCommit = (await git.hasCommitMatching(branchName, shortId)).found;
              if (hasChanges || hasCommit) {
                return {
                  found: true,
                  result: {
                    status: WORKER_STATUSES.succeeded,
                    exitCode: 0,
                    summary: "Reconciled existing workspace changes from interrupted run.",
                    durationMs: 0,
                    transcriptPath,
                  },
                };
              }
              return { found: false };
            },
          },
        );

        const snap = outcome.result;
        state.workerStatus = snap.status;
        state.workerExitCode = snap.exitCode;
        state.workerDurationMs = snap.durationMs;
        state.workerCostUsd = snap.costUsd;
        state.workerSessionId = snap.sessionId;
        state.workerSummary = snap.summary;
        state.transcriptPath = snap.transcriptPath ?? transcriptPath;

        return {
          status: snap.status,
          durationMs: snap.durationMs,
          ledgerExecuted: outcome.executed,
          ledgerReconciled: outcome.reconciled,
        };
      }),

    verify: async (ctx: ShiftStepContext): Promise<JsonObject> =>
      wrapFailure<JsonObject>(async (): Promise<JsonObject> => {
        const state = ctx.stepState as ShiftStepState;
        const branchName = state.branchName ?? buildBranchName(ctx.workItem);
        const shortId = ctx.workItem.id.slice(0, 8);
        const changedFiles = await git.getChangedFiles();

        for (const file of changedFiles) {
          if (isSensitiveFilePath(file)) {
            throw new GitError(
              `Worker modified sensitive file "${file}"; refusing to stage or commit.`,
              GIT_ERROR_CODES.SENSITIVE_FILE,
            );
          }
        }

        const existingCommit = await git.hasCommitMatching(branchName, shortId);
        if (changedFiles.length === 0 && !existingCommit.found) {
          state.skipReason = "no_changes";
          return { skipped: true, reason: "no_changes" };
        }

        const notes: string[] = [];
        if (ctx.workItem.source === WORK_ITEM_SOURCES.docs) {
          notes.push(await verifyDocsDriftResolved(repoPath, ctx.workItem, options.signal));
        }
        const verifySpec = resolveVerifyCommandSpec(options, ctx.workItem);
        const verifyRuns = resolveVerifyRunCount(options, ctx.workItem, verifySpec);
        if (verifySpec !== null && verifyRuns >= 1) {
          notes.push(await runVerifyCommand(verifySpec, repoPath, verifyRuns, options.signal));
        }
        if (options.verifyFn !== undefined) {
          const customNote = await options.verifyFn({
            repoPath,
            branchName,
            workItem: ctx.workItem,
          });
          if (typeof customNote === "string" && customNote.trim().length > 0) {
            notes.push(customNote.trim());
          }
        }

        if (options.sonarClient !== undefined && options.projectKey !== undefined) {
          const qg = await options.sonarClient.getQualityGateStatus({
            projectKey: options.projectKey,
          });
          state.qualityGateStatus = qg.status;
          notes.push(
            qg.status === "NONE"
              ? "SonarQube Quality Gate: NONE (unconfigured baseline)"
              : `SonarQube Quality Gate: ${qg.status}`,
          );
          if (qg.status === "ERROR" && options.requireQualityGate === true) {
            throw new Error("SonarQube Quality Gate failed (status: ERROR).");
          }
        }

        if (notes.length > 0) {
          state.verificationNotes = notes.join("\n");
        }

        return {
          changedFilesCount: changedFiles.length,
          qualityGateStatus: state.qualityGateStatus ?? null,
          skipped: false,
        };
      }),

    publish: async (ctx: ShiftStepContext): Promise<JsonObject> =>
      wrapFailure<JsonObject>(async (): Promise<JsonObject> => {
        const state = ctx.stepState as ShiftStepState;
        if (state.skipReason === "no_changes") {
          return { skipped: true, reason: "no_changes" };
        }

        const branchName = state.branchName ?? buildBranchName(ctx.workItem);
        const baseBranch = state.baseBranch ?? (await git.getDefaultBranch());
        const shortId = ctx.workItem.id.slice(0, 8);
        const commitMessage = `fix(${ctx.workItem.source}): ${ctx.workItem.ruleId ?? ctx.workItem.type} (${shortId})`;

        // 1. Idempotent git.commit
        const commitKey = buildIdempotencyKey({
          runId: ctx.runId,
          workItemId: ctx.workItem.id,
          step: "git.commit",
        });
        const commitOutcome = await ctx.ledger.runOnce<CommitLedgerSnapshot>(
          commitKey,
          "git.commit",
          async () => {
            const changed = await git.getChangedFiles();
            if (changed.length === 0) {
              const existing = await git.hasCommitMatching(branchName, shortId);
              if (existing.found && existing.sha !== undefined) {
                return { sha: existing.sha, committedFiles: [] };
              }
            }
            return git.stageFilesAndCommit({ message: commitMessage });
          },
          {
            workItemId: ctx.workItem.id,
            reconcile: async () => {
              const existing = await git.hasCommitMatching(branchName, shortId);
              if (existing.found && existing.sha !== undefined) {
                return { found: true, result: { sha: existing.sha, committedFiles: [] } };
              }
              return { found: false };
            },
          },
        );
        state.commitSha = commitOutcome.result.sha;

        // 2. Idempotent git.push (unless --no-push)
        const noPush = options.noPush ?? false;
        const noPr = options.noPr ?? false;
        if (!noPush) {
          const pushKey = buildIdempotencyKey({
            runId: ctx.runId,
            workItemId: ctx.workItem.id,
            step: "git.push",
          });
          await ctx.ledger.runOnce<{ pushed: boolean; branchName: string }>(
            pushKey,
            "git.push",
            async () => {
              await git.pushBranch(branchName);
              return { pushed: true, branchName };
            },
            {
              workItemId: ctx.workItem.id,
              reconcile: async () => {
                if (await git.hasRemoteBranch(branchName)) {
                  return { found: true, result: { pushed: true, branchName } };
                }
                return { found: false };
              },
            },
          );
          state.pushed = true;
        } else {
          state.pushed = false;
        }

        // 3. Idempotent gh.create_pr (draft PR unless --no-push or --no-pr)
        if (!noPush && !noPr) {
          const prKey = buildIdempotencyKey({
            runId: ctx.runId,
            workItemId: ctx.workItem.id,
            step: "gh.create_pr",
          });
          const prOutcome = await ctx.ledger.runOnce<PullRequestResult>(
            prKey,
            "gh.create_pr",
            async () =>
              prAdapter.createPullRequest({
                title: buildPrTitle(ctx.workItem),
                body: buildPrBody({
                  workItem: ctx.workItem,
                  summary: state.workerSummary ?? `Automated fix for ${ctx.workItem.title}.`,
                  verificationNotes: state.verificationNotes,
                  branchName,
                }),
                head: branchName,
                base: baseBranch,
                draft: true,
              }),
            {
              workItemId: ctx.workItem.id,
              reconcile: prAdapter.createPrReconciler(branchName, baseBranch),
            },
          );
          state.prUrl = prOutcome.result.url;
          state.prNumber = prOutcome.result.number;
        }

        return {
          branchName,
          baseBranch,
          commitSha: state.commitSha ?? null,
          pushed: state.pushed ?? false,
          prUrl: state.prUrl ?? null,
        };
      }),
  };
}

function buildQueueMetadata(state: ShiftStepState, extra?: Record<string, unknown>): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...extra };
  if (state.branchName !== undefined) metadata.branchName = state.branchName;
  if (state.baseBranch !== undefined) metadata.baseBranch = state.baseBranch;
  if (state.commitSha !== undefined) metadata.commitSha = state.commitSha;
  if (state.prUrl !== undefined) metadata.prUrl = state.prUrl;
  if (state.prNumber !== undefined) metadata.prNumber = state.prNumber;
  if (state.qualityGateStatus !== undefined) metadata.qualityGateStatus = state.qualityGateStatus;
  if (state.workerCostUsd !== undefined) metadata.workerCostUsd = state.workerCostUsd;
  if (state.workerSessionId !== undefined) metadata.workerSessionId = state.workerSessionId;
  if (state.skipReason !== undefined) metadata.skipReason = state.skipReason;
  return metadata;
}

export async function runOneShiftItem(options: ShiftRunnerOptions): Promise<ShiftRunOneResult> {
  const repoPath = path.resolve(options.repoPath);
  const runsDir = path.resolve(options.runsDir);

  if (!(await checkRepoDirectoryExists(repoPath))) {
    return {
      status: SHIFT_RUN_STATUSES.failed,
      errorCode: "missing_repo",
      error: `Target repository path does not exist or is not a directory: "${repoPath}".`,
    };
  }

  const { workQueue, ledger, checkpointSaver } = await ensureQueueAndLedger(options);
  const git = options.git ?? new GitAdapter({ repoPath });
  const prAdapter = options.prAdapter ?? new GitHubPrAdapter({ repoPath });
  const worker = options.worker ?? createDefaultWorker(options);

  let threadId: string;
  let workItem: WorkItem;
  let isResume = false;

  if (options.resumeThreadId !== undefined) {
    const stored = await checkpointSaver.load(options.resumeThreadId);
    if (stored === null) {
      throw new CheckpointError(
        `No saved checkpoint found for thread "${options.resumeThreadId}".`,
        "NOT_FOUND",
      );
    }
    const storedMeta = stored.metadata as { workItem?: WorkItem } | undefined;
    if (storedMeta?.workItem === undefined) {
      throw new CheckpointError(
        `Checkpoint "${options.resumeThreadId}" is missing workItem metadata.`,
        "CORRUPT_STATE",
      );
    }
    threadId = stored.threadId;
    workItem = workQueue.getById(storedMeta.workItem.id) ?? storedMeta.workItem;
    isResume = true;
  } else {
    const pendingItems = workQueue.list({ status: WORK_ITEM_STATUSES.pending });
    if (pendingItems.length === 0) {
      return { status: SHIFT_RUN_STATUSES.empty };
    }

    if (!(await git.isRepo())) {
      return {
        status: SHIFT_RUN_STATUSES.failed,
        errorCode: GIT_ERROR_CODES.NOT_A_REPO,
        error: `Target path "${repoPath}" is not a Git repository.`,
      };
    }

    const currentBranch = await git.getCurrentBranch();
    const onPendingWorkBranch = pendingItems.some(
      (candidate) => buildBranchName(candidate) === currentBranch,
    );
    if (!onPendingWorkBranch && !(await git.isClean())) {
      return {
        status: SHIFT_RUN_STATUSES.failed,
        errorCode: GIT_ERROR_CODES.DIRTY_WORKTREE,
        error: `Working tree at "${repoPath}" has uncommitted changes on branch "${currentBranch}". Commit or stash changes before running ThirdShift.`,
      };
    }

    const claimed = await workQueue.claimNext();
    if (claimed === null) {
      return { status: SHIFT_RUN_STATUSES.empty };
    }
    workItem = claimed;
    threadId = options.threadId ?? `shift-${workItem.id.slice(0, 12)}-${Date.now()}`;
  }

  let lastErrorCode: string | undefined;
  let lastErrorMessage: string | undefined;

  const hooks = createShiftHooks({
    options,
    repoPath,
    runsDir,
    git,
    prAdapter,
    worker,
    captureFailure: (code, message) => {
      lastErrorCode = code;
      lastErrorMessage = message;
    },
  });

  const engineOptions = {
    stateDir: options.stateDir,
    runsDir,
    workQueue,
    ledger,
    checkpointSaver,
    hooks,
    verifyMaxAttempts: options.verifyMaxAttempts ?? 1,
    manageLedgerInHooks: true,
    syncQueue: false,
  };

  const workflowResult = isResume
    ? await resumeShiftWorkflow(threadId, engineOptions)
    : await runShiftWorkflow({ threadId, workItem }, engineOptions);

  const stepState = workflowResult.stepState as ShiftStepState;
  const runRecordPath = path.join(runsDir, "shift-items", `${sanitizeThreadId(threadId)}.json`);

  let finalStatus: ShiftRunStatus;
  if (workflowResult.status === "succeeded" && stepState.skipReason === "no_changes") {
    finalStatus = SHIFT_RUN_STATUSES.skipped;
    if (workQueue.getById(workItem.id)?.status === WORK_ITEM_STATUSES.in_progress) {
      await workQueue.transition(workItem.id, WORK_ITEM_STATUSES.skipped, {
        metadata: buildQueueMetadata(stepState),
      });
    }
  } else if (workflowResult.status === "succeeded") {
    finalStatus = SHIFT_RUN_STATUSES.done;
    if (workQueue.getById(workItem.id)?.status === WORK_ITEM_STATUSES.in_progress) {
      await workQueue.transition(workItem.id, WORK_ITEM_STATUSES.done, {
        metadata: buildQueueMetadata(stepState),
      });
    }
  } else {
    finalStatus = SHIFT_RUN_STATUSES.failed;
    const errorText = redactSensitiveText(
      lastErrorMessage ?? workflowResult.error ?? "Shift workflow failed.",
      [],
      process.env,
    );
    if (workQueue.getById(workItem.id)?.status === WORK_ITEM_STATUSES.in_progress) {
      await workQueue.transition(workItem.id, WORK_ITEM_STATUSES.failed, {
        error: errorText,
        metadata: buildQueueMetadata(
          stepState,
          lastErrorCode !== undefined ? { errorCode: lastErrorCode } : undefined,
        ),
      });
    }
  }

  const runSummary: ShiftRunOneResult = {
    status: finalStatus,
    source: workItem.source,
    threadId,
    workItemId: workItem.id,
    resumed: isResume,
    branchName: stepState.branchName,
    baseBranch: stepState.baseBranch,
    commitSha: stepState.commitSha,
    pushed: stepState.pushed,
    prUrl: stepState.prUrl,
    prNumber: stepState.prNumber,
    skipReason: stepState.skipReason,
    qualityGateStatus: stepState.qualityGateStatus,
    workerStatus: stepState.workerStatus,
    workerCostUsd: stepState.workerCostUsd,
    workerDurationMs: stepState.workerDurationMs,
    workerSessionId: stepState.workerSessionId,
    transcriptPath: stepState.transcriptPath,
    runRecordPath,
  };

  if (finalStatus === SHIFT_RUN_STATUSES.failed) {
    runSummary.error = redactSensitiveText(
      lastErrorMessage ?? workflowResult.error ?? "Shift workflow failed.",
      [],
      process.env,
    );
    if (lastErrorCode !== undefined) {
      runSummary.errorCode = lastErrorCode;
    }
  }

  await atomicWriteJson(runRecordPath, {
    recordedAt: new Date().toISOString(),
    workItem: {
      id: workItem.id,
      source: workItem.source,
      type: workItem.type,
      severity: workItem.severity,
      ruleId: workItem.ruleId,
      filePath: workItem.filePath,
      line: workItem.line,
      title: workItem.title,
    },
    result: runSummary,
  });

  return runSummary;
}
