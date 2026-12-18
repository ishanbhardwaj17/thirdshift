import { stat } from "node:fs/promises";
import path from "node:path";
import { GIT_ERROR_CODES, GitAdapter } from "../adapters/git-adapter.ts";
import type { GitHubPrAdapter } from "../adapters/github-pr.ts";
import type { SonarClient } from "../adapters/sonar-client.ts";
import {
  SHIFT_EVENT_TYPES,
  ShiftEventLog,
} from "../reporting/event-log.ts";
import { writeMorningReport } from "../reporting/morning-report.ts";
import type { Scout } from "../scouts/scout.ts";
import { IdempotencyLedger } from "../state/ledger.ts";
import { WORK_ITEM_STATUSES } from "../state/work-item.ts";
import { WorkQueue } from "../state/work-queue.ts";
import { atomicWriteJson } from "../utils/atomic-fs.ts";
import { WORKER_STATUSES, type AgentWorker } from "../workers/agent-worker.ts";
import { CheckpointSaver, sanitizeThreadId } from "./checkpoint-saver.ts";
import { withProcessLock, type ProcessLockOptions } from "./process-lock.ts";
import {
  SHIFT_RUN_STATUSES,
  runOneShiftItem,
  type ShiftRunOneResult,
  type ShiftRunnerOptions,
  type ShiftVerifyCommand,
} from "./shift-runner.ts";

export const SHIFT_STOP_REASONS = {
  completed_queue: "completed_queue",
  duration_budget: "duration_budget",
  max_items: "max_items",
  max_cost_budget: "max_cost_budget",
  max_consecutive_failures: "max_consecutive_failures",
  quota_exceeded: "quota_exceeded",
  dirty_worktree: "dirty_worktree",
  missing_repo: "missing_repo",
  signal_aborted: "signal_aborted",
  error: "error",
} as const;

export type ShiftStopReason =
  (typeof SHIFT_STOP_REASONS)[keyof typeof SHIFT_STOP_REASONS];

export type ShiftMode = "local-only" | "push-only" | "draft-pr";

export interface ShiftScanStats {
  discovered: number;
  added: number;
  deduplicated: number;
}

export interface ShiftSummary {
  shiftId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  repoPath: string;
  baseBranch: string;
  mode: ShiftMode;
  stopReason: ShiftStopReason;
  itemsAttempted: number;
  succeeded: number;
  skipped: number;
  failed: number;
  resumed: number;
  totalCostUsd: number;
  unknownCostItems: number;
  items: ShiftRunOneResult[];
  scanStats?: ShiftScanStats;
  summaryPath?: string;
  eventLogPath?: string;
  reportHtmlPath?: string;
  reportMarkdownPath?: string;
}

export interface ShiftDaemonOptions {
  repoPath: string;
  stateDir: string;
  runsDir: string;
  shiftId?: string;
  projectKey?: string;
  baseBranch?: string;
  durationMs?: number;
  maxItems?: number;
  maxCostUsd?: number;
  maxConsecutiveFailures?: number;
  scanBeforeShift?: boolean;
  autoReport?: boolean;
  noPush?: boolean;
  noPr?: boolean;
  requireQualityGate?: boolean;
  workerTimeoutMs?: number;
  verifyRuns?: number;
  verifyCommand?: ShiftVerifyCommand | string;
  verifyArgs?: readonly string[];
  providerProfile?: string;
  inProcess?: boolean;
  model?: string;
  effort?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  onHeartbeat?: (elapsedMs: number) => void;
  heartbeatIntervalMs?: number;
  nowImpl?: () => number;
  runOneImpl?: (options: ShiftRunnerOptions) => Promise<ShiftRunOneResult>;
  workQueue?: WorkQueue;
  ledger?: IdempotencyLedger;
  checkpointSaver?: CheckpointSaver;
  git?: GitAdapter;
  prAdapter?: GitHubPrAdapter;
  worker?: AgentWorker;
  sonarClient?: SonarClient;
  scout?: Scout;
  eventLog?: ShiftEventLog;
  lockOptions?: ProcessLockOptions;
}

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

const UNIT_MULTIPLIERS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

function isAsciiDigit(charCode: number): boolean {
  return charCode >= 48 && charCode <= 57;
}

function readDurationNumber(text: string, start: number): { value: number; nextIndex: number } | null {
  let cursor = start;
  while (cursor < text.length && isAsciiDigit(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor === start) {
    return null;
  }

  if (cursor < text.length && text[cursor] === ".") {
    const fracStart = cursor + 1;
    let fracEnd = fracStart;
    while (fracEnd < text.length && isAsciiDigit(text.charCodeAt(fracEnd))) {
      fracEnd += 1;
    }
    if (fracEnd === fracStart) {
      return null;
    }
    cursor = fracEnd;
  }

  const value = Number(text.slice(start, cursor));
  if (!Number.isFinite(value) || value < 0) {
    return null;
  }
  return { value, nextIndex: cursor };
}

function readDurationUnit(text: string, start: number): { multiplier: number; nextIndex: number } | null {
  const twoChars = text.slice(start, start + 2).toLowerCase();
  if (twoChars === "ms") {
    return { multiplier: UNIT_MULTIPLIERS.ms, nextIndex: start + 2 };
  }
  const oneChar = text.slice(start, start + 1).toLowerCase();
  const multiplier = UNIT_MULTIPLIERS[oneChar];
  if (multiplier !== undefined) {
    return { multiplier, nextIndex: start + 1 };
  }
  return null;
}

export function parseDurationMs(input: string): number {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new Error(
      `Invalid duration "${input}". Expected positive tokens like "90s", "30m", "2h", or "1h30m".`,
    );
  }

  let totalMs = 0;
  let cursor = 0;
  while (cursor < trimmed.length) {
    const parsedNum = readDurationNumber(trimmed, cursor);
    if (parsedNum === null) {
      throw new Error(
        `Invalid duration "${input}". Expected positive tokens like "90s", "30m", "2h", or "1h30m".`,
      );
    }

    const parsedUnit = readDurationUnit(trimmed, parsedNum.nextIndex);
    if (parsedUnit === null) {
      throw new Error(
        `Invalid duration "${input}". Expected positive tokens like "90s", "30m", "2h", or "1h30m".`,
      );
    }

    totalMs += parsedNum.value * parsedUnit.multiplier;
    cursor = parsedUnit.nextIndex;
  }

  const rounded = Math.round(totalMs);
  if (!Number.isFinite(rounded) || rounded <= 0) {
    throw new Error(`Duration "${input}" must be greater than zero.`);
  }

  return rounded;
}

function resolveShiftMode(noPush: boolean, noPr: boolean): ShiftMode {
  if (noPush) {
    return "local-only";
  }
  if (noPr) {
    return "push-only";
  }
  return "draft-pr";
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function findResumableThreads(
  workQueue: WorkQueue,
  checkpointSaver: CheckpointSaver,
): Promise<string[]> {
  const inProgress = workQueue.getInProgress();
  if (inProgress.length === 0) {
    return [];
  }

  const inProgressIds = new Set(inProgress.map((item) => item.id));
  const matchedItemIds = new Set<string>();
  const threadIds: string[] = [];
  const checkpoints = await checkpointSaver.list();

  for (const summary of checkpoints) {
    const record = await checkpointSaver.load(summary.threadId);
    const meta = record?.metadata as { workItem?: { id?: string } } | undefined;
    const itemId = meta?.workItem?.id;
    if (
      typeof itemId === "string" &&
      inProgressIds.has(itemId) &&
      !matchedItemIds.has(itemId)
    ) {
      matchedItemIds.add(itemId);
      threadIds.push(summary.threadId);
    }
  }

  return threadIds;
}

function mapImmediateStopCode(
  result: ShiftRunOneResult,
  signal?: AbortSignal,
): ShiftStopReason | null {
  if (result.errorCode === WORKER_STATUSES.quota_exceeded) {
    return SHIFT_STOP_REASONS.quota_exceeded;
  }
  if (
    result.errorCode === GIT_ERROR_CODES.DIRTY_WORKTREE ||
    result.errorCode === SHIFT_STOP_REASONS.dirty_worktree
  ) {
    return SHIFT_STOP_REASONS.dirty_worktree;
  }
  if (result.errorCode === SHIFT_STOP_REASONS.missing_repo) {
    return SHIFT_STOP_REASONS.missing_repo;
  }
  if (result.errorCode === WORKER_STATUSES.cancelled && signal?.aborted) {
    return SHIFT_STOP_REASONS.signal_aborted;
  }
  return null;
}

function checkBudgetsBeforeNextItem(params: {
  options: ShiftDaemonOptions;
  startedMs: number;
  nowImpl: () => number;
  itemsAttempted: number;
  totalCostUsd: number;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
}): ShiftStopReason | null {
  const {
    options,
    startedMs,
    nowImpl,
    itemsAttempted,
    totalCostUsd,
    consecutiveFailures,
    maxConsecutiveFailures,
  } = params;

  if (options.signal?.aborted) {
    return SHIFT_STOP_REASONS.signal_aborted;
  }
  if (options.durationMs !== undefined && nowImpl() - startedMs >= options.durationMs) {
    return SHIFT_STOP_REASONS.duration_budget;
  }
  if (options.maxItems !== undefined && itemsAttempted >= options.maxItems) {
    return SHIFT_STOP_REASONS.max_items;
  }
  if (options.maxCostUsd !== undefined && totalCostUsd >= options.maxCostUsd) {
    return SHIFT_STOP_REASONS.max_cost_budget;
  }
  if (consecutiveFailures >= maxConsecutiveFailures) {
    return SHIFT_STOP_REASONS.max_consecutive_failures;
  }
  return null;
}

export async function runShift(options: ShiftDaemonOptions): Promise<ShiftSummary> {
  const repoPath = path.resolve(options.repoPath);
  const runsDir = path.resolve(options.runsDir);
  const nowImpl = options.nowImpl ?? Date.now;
  const noPush = options.noPush ?? false;
  const noPr = options.noPr ?? false;
  const mode = resolveShiftMode(noPush, noPr);
  const maxConsecutiveFailures = Math.max(
    1,
    options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES,
  );
  const logProgress = options.onProgress ?? (() => undefined);

  return withProcessLock(
    options.stateDir,
    "shift",
    async () => {
      const startedMs = nowImpl();
      const shiftId = options.shiftId ?? `shift-${startedMs}`;
      const startedAt = new Date(startedMs).toISOString();
      const summaryPath = path.join(runsDir, "shifts", `${sanitizeThreadId(shiftId)}.json`);
      const eventLog =
        options.eventLog ??
        new ShiftEventLog({
          runsDir,
          shiftId,
          clock: () => new Date(nowImpl()),
        });

      await eventLog.append({
        type: SHIFT_EVENT_TYPES.shiftStarted,
        message: `Shift started in ${mode} mode for ${repoPath}.`,
        data: { mode, repoPath },
      });

      let baseBranch = options.baseBranch?.trim() ?? "";
      let scanStats: ShiftScanStats | undefined;
      const items: ShiftRunOneResult[] = [];
      let succeeded = 0;
      let skipped = 0;
      let failed = 0;
      let resumed = 0;
      let totalCostUsd = 0;
      let unknownCostItems = 0;
      let consecutiveFailures = 0;
      let stopReason: ShiftStopReason = SHIFT_STOP_REASONS.completed_queue;

      const persistAndReturn = async (reason: ShiftStopReason): Promise<ShiftSummary> => {
        if (reason !== SHIFT_STOP_REASONS.completed_queue) {
          await eventLog.append({
            type: SHIFT_EVENT_TYPES.shiftStopped,
            message: `Shift stopped early: ${reason}.`,
            data: { stopReason: reason },
          });
        }

        const endedMs = nowImpl();
        const durationMs = Math.max(0, endedMs - startedMs);
        await eventLog.append({
          type: SHIFT_EVENT_TYPES.shiftFinished,
          message: `Shift finished (${reason}): ${succeeded} succeeded, ${skipped} skipped, ${failed} failed.`,
          data: {
            stopReason: reason,
            itemsAttempted: items.length,
            succeeded,
            skipped,
            failed,
            resumed,
            totalCostUsd,
            unknownCostItems,
            durationMs,
          },
        });

        const summary: ShiftSummary = {
          shiftId,
          startedAt,
          endedAt: new Date(endedMs).toISOString(),
          durationMs,
          repoPath,
          baseBranch: baseBranch || "unknown",
          mode,
          stopReason: reason,
          itemsAttempted: items.length,
          succeeded,
          skipped,
          failed,
          resumed,
          totalCostUsd,
          unknownCostItems,
          items,
          summaryPath,
          eventLogPath: eventLog.filePath,
        };
        if (scanStats !== undefined) {
          summary.scanStats = scanStats;
        }

        if (options.autoReport !== false) {
          const events = await eventLog.readAll();
          const reportPaths = await writeMorningReport({
            runsDir,
            summary,
            events,
          });
          summary.reportHtmlPath = reportPaths.htmlPath;
          summary.reportMarkdownPath = reportPaths.markdownPath;
        }

        await atomicWriteJson(summaryPath, summary);
        return summary;
      };

      if (!(await isDirectory(repoPath))) {
        return persistAndReturn(SHIFT_STOP_REASONS.missing_repo);
      }

      const git = options.git ?? new GitAdapter({ repoPath });
      if (!(await git.isRepo())) {
        return persistAndReturn(SHIFT_STOP_REASONS.missing_repo);
      }

      if (baseBranch.length === 0) {
        baseBranch = await git.getDefaultBranch();
      }

      const workQueue = options.workQueue ?? new WorkQueue(options.stateDir);
      if (options.workQueue === undefined) {
        await workQueue.load();
      }
      const ledger = options.ledger ?? new IdempotencyLedger(options.stateDir);
      if (options.ledger === undefined) {
        await ledger.load();
      }
      const checkpointSaver = options.checkpointSaver ?? new CheckpointSaver(options.stateDir);

      if (options.scanBeforeShift && options.scout !== undefined) {
        logProgress(`Running initial discovery scan (${options.scout.name})...`);
        const discovered = await options.scout.discover({
          repoPath,
          projectKey: options.projectKey,
          branch: baseBranch,
          signal: options.signal,
        });
        const batch = await workQueue.enqueueMany(discovered);
        scanStats = {
          discovered: discovered.length,
          added: batch.added.length,
          deduplicated: batch.skipped.length,
        };
        logProgress(
          `Scan complete: discovered=${scanStats.discovered}, added=${scanStats.added}, deduplicated=${scanStats.deduplicated}`,
        );
        await eventLog.append({
          type: SHIFT_EVENT_TYPES.scanCompleted,
          message: `Discovery scan (${options.scout.name}) found ${scanStats.discovered} issue(s); added ${scanStats.added}, deduplicated ${scanStats.deduplicated}.`,
          data: { scout: options.scout.name, ...scanStats },
        });
      }

      const pendingResumes = await findResumableThreads(workQueue, checkpointSaver);
      if (pendingResumes.length > 0) {
        logProgress(`Found ${pendingResumes.length} interrupted thread(s) to auto-resume.`);
      }

      const runOne = options.runOneImpl ?? runOneShiftItem;

      try {
        while (true) {
          const budgetStop = checkBudgetsBeforeNextItem({
            options,
            startedMs,
            nowImpl,
            itemsAttempted: items.length,
            totalCostUsd,
            consecutiveFailures,
            maxConsecutiveFailures,
          });
          if (budgetStop !== null) {
            stopReason = budgetStop;
            break;
          }

          const nextResumeThreadId = pendingResumes.shift();
          if (nextResumeThreadId === undefined) {
            const hasPending =
              workQueue.list({ status: WORK_ITEM_STATUSES.pending }).length > 0;
            if (options.runOneImpl === undefined && !hasPending) {
              stopReason = SHIFT_STOP_REASONS.completed_queue;
              break;
            }

            if (!(await git.isClean())) {
              stopReason = SHIFT_STOP_REASONS.dirty_worktree;
              break;
            }

            const currentBranch = await git.getCurrentBranch();
            if (currentBranch !== baseBranch) {
              await git.checkoutBranch(baseBranch);
            }
          }

          logProgress(
            nextResumeThreadId !== undefined
              ? `Resuming interrupted thread ${nextResumeThreadId}...`
              : `Starting next queued work item (#${items.length + 1})...`,
          );

          const result = await runOne({
            repoPath,
            stateDir: options.stateDir,
            runsDir,
            projectKey: options.projectKey,
            baseBranch,
            workerTimeoutMs: options.workerTimeoutMs,
            verifyRuns: options.verifyRuns,
            verifyCommand: options.verifyCommand,
            verifyArgs: options.verifyArgs,
            providerProfile: options.providerProfile,
            inProcess: options.inProcess,
            model: options.model,
            effort: options.effort,
            noPush,
            noPr,
            requireQualityGate: options.requireQualityGate,
            resumeThreadId: nextResumeThreadId,
            signal: options.signal,
            onHeartbeat: options.onHeartbeat,
            heartbeatIntervalMs: options.heartbeatIntervalMs,
            workQueue,
            ledger,
            checkpointSaver,
            git,
            prAdapter: options.prAdapter,
            worker: options.worker,
            sonarClient: options.sonarClient,
          });

          if (result.status === SHIFT_RUN_STATUSES.empty) {
            stopReason = SHIFT_STOP_REASONS.completed_queue;
            break;
          }

          items.push(result);
          if (result.resumed) {
            resumed += 1;
            await eventLog.append({
              type: SHIFT_EVENT_TYPES.itemResumed,
              workItemId: result.workItemId,
              threadId: result.threadId,
              message: `Resumed interrupted work item ${result.workItemId ?? "unknown"}.`,
              data: { branchName: result.branchName },
            });
          }

          if (typeof result.workerCostUsd === "number" && Number.isFinite(result.workerCostUsd)) {
            totalCostUsd += result.workerCostUsd;
          } else {
            unknownCostItems += 1;
          }

          if (result.status === SHIFT_RUN_STATUSES.done) {
            succeeded += 1;
            consecutiveFailures = 0;
            await eventLog.append({
              type: SHIFT_EVENT_TYPES.itemSucceeded,
              workItemId: result.workItemId,
              threadId: result.threadId,
              message: result.prUrl
                ? `Completed work item and opened draft PR ${result.prUrl}.`
                : `Completed work item on branch ${result.branchName ?? "unknown"}.`,
              data: {
                branchName: result.branchName,
                commitSha: result.commitSha,
                prUrl: result.prUrl,
                qualityGateStatus: result.qualityGateStatus,
                workerCostUsd: result.workerCostUsd,
              },
            });
          } else if (result.status === SHIFT_RUN_STATUSES.skipped) {
            skipped += 1;
            consecutiveFailures = 0;
            await eventLog.append({
              type: SHIFT_EVENT_TYPES.itemSkipped,
              workItemId: result.workItemId,
              threadId: result.threadId,
              message: `Skipped work item (${result.skipReason ?? "unspecified"}).`,
              data: { skipReason: result.skipReason, branchName: result.branchName },
            });
          } else {
            failed += 1;
            consecutiveFailures += 1;
            await eventLog.append({
              type: SHIFT_EVENT_TYPES.itemFailed,
              workItemId: result.workItemId,
              threadId: result.threadId,
              message: `Work item failed${result.errorCode ? ` (${result.errorCode})` : ""}: ${result.error ?? "unknown error"}`,
              data: { errorCode: result.errorCode, branchName: result.branchName },
            });
          }

          const immediateStop = mapImmediateStopCode(result, options.signal);
          if (immediateStop !== null) {
            stopReason = immediateStop;
            break;
          }

          const postBudgetStop = checkBudgetsBeforeNextItem({
            options,
            startedMs,
            nowImpl,
            itemsAttempted: items.length,
            totalCostUsd,
            consecutiveFailures,
            maxConsecutiveFailures,
          });
          if (postBudgetStop !== null) {
            stopReason = postBudgetStop;
            break;
          }
        }
      } catch (error: unknown) {
        logProgress(
          `Shift interrupted by unexpected error: ${error instanceof Error ? error.message : String(error)}`,
        );
        return persistAndReturn(SHIFT_STOP_REASONS.error);
      }

      return persistAndReturn(stopReason);
    },
    options.lockOptions,
  );
}
