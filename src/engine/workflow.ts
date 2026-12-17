import path from "node:path";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type OmegaWorkflow,
} from "@future-agi/omega-core";
import {
  IdempotencyLedger,
  buildIdempotencyKey,
} from "../state/ledger.ts";
import {
  WORK_ITEM_STATUSES,
  type WorkItem,
} from "../state/work-item.ts";
import type { WorkQueue } from "../state/work-queue.ts";
import { atomicWriteJson } from "../utils/atomic-fs.ts";
import {
  CheckpointError,
  CheckpointSaver,
  type StoredCheckpointRecord,
} from "./checkpoint-saver.ts";

export const SHIFT_WORKFLOW_ID = "thirdshift-maintenance";
export const SHIFT_STEP_IDS = {
  prepare: "prepare",
  apply: "apply",
  verify: "verify",
  publish: "publish",
} as const;

export type ShiftStepId = (typeof SHIFT_STEP_IDS)[keyof typeof SHIFT_STEP_IDS];

export interface ShiftStepContext {
  threadId: string;
  runId: string;
  workItem: WorkItem;
  ledger: IdempotencyLedger;
  attempt: number;
  stepState: Record<string, unknown>;
}

export interface ShiftStepHooks {
  prepare?: (ctx: ShiftStepContext) => Promise<JsonObject> | JsonObject;
  apply?: (ctx: ShiftStepContext) => Promise<JsonObject> | JsonObject;
  verify?: (ctx: ShiftStepContext) => Promise<JsonObject> | JsonObject;
  publish?: (ctx: ShiftStepContext) => Promise<JsonObject> | JsonObject;
  onStepCompleted?: (stepId: string, output: unknown) => Promise<void> | void;
  onCheckpointSaved?: (record: StoredCheckpointRecord<AgentWorkflowCheckpoint>) => Promise<void> | void;
}

export interface ShiftItemInput {
  threadId: string;
  workItem: WorkItem;
  runId?: string;
}

export interface ShiftEngineOptions {
  stateDir: string;
  runsDir?: string;
  workQueue?: WorkQueue;
  ledger?: IdempotencyLedger;
  checkpointSaver?: CheckpointSaver;
  hooks?: ShiftStepHooks;
  verifyMaxAttempts?: number;
  verifyRetryBackoffMs?: number;
  manageLedgerInHooks?: boolean;
  syncQueue?: boolean;
}

export interface ShiftItemResult {
  threadId: string;
  runId: string;
  workflowRunId: string;
  status: AgentWorkflowRunOutput["status"];
  workItemId: string;
  completedSteps: string[];
  checkpointPath: string;
  resumed: boolean;
  output: AgentWorkflowRunOutput["output"];
  stepState: Record<string, unknown>;
  error?: string;
}

interface CheckpointMetadata {
  idempotencyRunId: string;
  workItem: WorkItem;
  stepState?: Record<string, unknown>;
}

const DEFAULT_VERIFY_MAX_ATTEMPTS = 3;
const DEFAULT_VERIFY_BACKOFF_MS = 10;

const PERMISSIVE_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {},
  additionalProperties: true,
};

async function ensureLedgerReady(options: ShiftEngineOptions): Promise<IdempotencyLedger> {
  if (options.ledger !== undefined) {
    return options.ledger;
  }
  const ledger = new IdempotencyLedger(options.stateDir);
  await ledger.load();
  return ledger;
}

function buildShiftWorkflow(
  threadId: string,
  idempotencyRunId: string,
  workItem: WorkItem,
  ledger: IdempotencyLedger,
  stepState: Record<string, unknown>,
  options: ShiftEngineOptions,
): OmegaWorkflow {
  const hooks = options.hooks ?? {};
  const manageLedgerInHooks = options.manageLedgerInHooks ?? false;
  const verifyAttempts = { count: 0 };

  const makeContext = (attempt: number): ShiftStepContext => ({
    threadId,
    runId: idempotencyRunId,
    workItem,
    ledger,
    attempt,
    stepState,
  });

  const prepareTool = tool({
    name: "thirdshift_prepare",
    description: "Read-only analysis and context preparation for a maintenance work item.",
    inputSchema: PERMISSIVE_INPUT_SCHEMA,
    execute: async () => {
      if (hooks.prepare !== undefined) {
        return hooks.prepare(makeContext(1));
      }
      return {
        step: SHIFT_STEP_IDS.prepare,
        workItemId: workItem.id,
        branchName: `thirdshift/${workItem.id}`,
        analyzed: true,
      };
    },
  });

  const applyTool = tool({
    name: "thirdshift_apply",
    description: "Applies a ledger-guarded fix for the work item.",
    inputSchema: PERMISSIVE_INPUT_SCHEMA,
    execute: async () => {
      if (manageLedgerInHooks && hooks.apply !== undefined) {
        return hooks.apply(makeContext(1));
      }

      const key = buildIdempotencyKey({
        runId: idempotencyRunId,
        workItemId: workItem.id,
        step: SHIFT_STEP_IDS.apply,
      });

      const outcome = await ledger.runOnce<JsonObject>(
        key,
        "shift.apply",
        async () => {
          if (hooks.apply !== undefined) {
            return hooks.apply(makeContext(1));
          }
          return {
            step: SHIFT_STEP_IDS.apply,
            workItemId: workItem.id,
            patchedFile: workItem.filePath ?? "README.md",
            applied: true,
          };
        },
        { workItemId: workItem.id },
      );

      return {
        ...outcome.result,
        ledgerExecuted: outcome.executed,
        ledgerReconciled: outcome.reconciled,
      };
    },
  });

  const verifyTool = tool({
    name: "thirdshift_verify",
    description: "Runs verification tests and quality gate checks.",
    inputSchema: PERMISSIVE_INPUT_SCHEMA,
    execute: async () => {
      verifyAttempts.count += 1;
      if (hooks.verify !== undefined) {
        return hooks.verify(makeContext(verifyAttempts.count));
      }
      return {
        step: SHIFT_STEP_IDS.verify,
        workItemId: workItem.id,
        attempt: verifyAttempts.count,
        qualityGate: "OK",
      };
    },
  });

  const publishTool = tool({
    name: "thirdshift_publish",
    description: "Publishes the verified branch and pull request behind the idempotency ledger.",
    inputSchema: PERMISSIVE_INPUT_SCHEMA,
    execute: async () => {
      if (manageLedgerInHooks && hooks.publish !== undefined) {
        return hooks.publish(makeContext(1));
      }

      const key = buildIdempotencyKey({
        runId: idempotencyRunId,
        workItemId: workItem.id,
        step: SHIFT_STEP_IDS.publish,
      });

      const outcome = await ledger.runOnce<JsonObject>(
        key,
        "shift.publish",
        async () => {
          if (hooks.publish !== undefined) {
            return hooks.publish(makeContext(1));
          }
          return {
            step: SHIFT_STEP_IDS.publish,
            workItemId: workItem.id,
            branchName: `thirdshift/${workItem.id}`,
            prUrl: `https://example.invalid/thirdshift/pull/${workItem.id}`,
          };
        },
        { workItemId: workItem.id },
      );

      return {
        ...outcome.result,
        ledgerExecuted: outcome.executed,
        ledgerReconciled: outcome.reconciled,
      };
    },
  });

  const verifyMaxAttempts = options.verifyMaxAttempts ?? DEFAULT_VERIFY_MAX_ATTEMPTS;
  const verifyBackoffMs = options.verifyRetryBackoffMs ?? DEFAULT_VERIFY_BACKOFF_MS;

  return defineWorkflow({
    id: SHIFT_WORKFLOW_ID,
    name: "ThirdShift Maintenance Workflow",
    steps: [
      toolStep(SHIFT_STEP_IDS.prepare, prepareTool),
      toolStep(SHIFT_STEP_IDS.apply, applyTool),
      toolStep(SHIFT_STEP_IDS.verify, verifyTool, {
        retry: {
          maxAttempts: verifyMaxAttempts,
          backoffMs: verifyBackoffMs,
        },
      }),
      toolStep(SHIFT_STEP_IDS.publish, publishTool),
    ],
  });
}

function createRunner(
  omegaWorkflow: OmegaWorkflow,
  threadId: string,
  checkpointMeta: CheckpointMetadata,
  saver: CheckpointSaver,
  hooks: ShiftStepHooks,
  completedSteps: string[],
): AgentWorkflowRunner {
  const registry = new ToolRegistry({ validateInput: true });
  for (const toolDef of omegaWorkflow.tools) {
    registry.register(toolDef);
  }
  const runtime = new OmegaRuntime({ tools: registry });

  const handleEvent = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    if (event.kind === "workflow.step.finished" && event.nodeId !== undefined) {
      if (event.nodeKind === "tool") {
        completedSteps.push(event.nodeId);
        if (hooks.onStepCompleted !== undefined) {
          await hooks.onStepCompleted(event.nodeId, event.output);
        }
      }
      return;
    }

    if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
      const saved = await saver.save(
        threadId,
        event.workflowRunId,
        event.checkpoint,
        checkpointMeta as unknown as Record<string, unknown>,
      );
      if (hooks.onCheckpointSaved !== undefined) {
        await hooks.onCheckpointSaved(saved);
      }
    }
  };

  return new AgentWorkflowRunner({
    runtime,
    journal: false,
    subgraphs: false,
    onEvent: handleEvent,
  });
}

async function syncQueueOnStart(workQueue: WorkQueue | undefined, workItem: WorkItem): Promise<void> {
  if (workQueue === undefined) {
    return;
  }

  const existing = workQueue.getById(workItem.id);
  if (existing === undefined) {
    await workQueue.enqueue({
      id: workItem.id,
      fingerprint: workItem.fingerprint,
      source: workItem.source,
      type: workItem.type,
      severity: workItem.severity,
      title: workItem.title,
      description: workItem.description,
      filePath: workItem.filePath,
      line: workItem.line,
      ruleId: workItem.ruleId,
      metadata: workItem.metadata,
      maxAttempts: workItem.maxAttempts,
    });
  }

  const current = workQueue.getById(workItem.id);
  if (current !== undefined && current.status === WORK_ITEM_STATUSES.pending) {
    await workQueue.transition(workItem.id, WORK_ITEM_STATUSES.in_progress);
  }
}

async function syncQueueOnFinish(
  workQueue: WorkQueue | undefined,
  workItemId: string,
  runOutput: AgentWorkflowRunOutput,
): Promise<void> {
  if (workQueue === undefined) {
    return;
  }

  const current = workQueue.getById(workItemId);
  if (current === undefined || current.status !== WORK_ITEM_STATUSES.in_progress) {
    return;
  }

  if (runOutput.status === "succeeded") {
    await workQueue.transition(workItemId, WORK_ITEM_STATUSES.done);
    return;
  }

  if (runOutput.status === "failed") {
    const failedStep = runOutput.steps.find((step) => step.status === "failed");
    const errorMessage = failedStep?.error ?? runOutput.statusReason ?? "Workflow execution failed.";
    await workQueue.transition(workItemId, WORK_ITEM_STATUSES.failed, { error: errorMessage });
  }
}

function isStoreKeyUnavailableError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code === "OMEGA_STORE_KEY_UNAVAILABLE";
  }
  return false;
}

async function recordRunStoreIfConfigured(
  runsDir: string | undefined,
  omegaWorkflow: OmegaWorkflow,
  runInput: AgentWorkflowRunInput,
  runOutput: AgentWorkflowRunOutput,
  threadId: string,
  workItemId: string,
): Promise<void> {
  if (runsDir === undefined) {
    return;
  }
  const resolvedRunsDir = path.resolve(runsDir);
  const storePath = path.join(resolvedRunsDir, "workflow-runs.json");
  const store = new FileWorkflowRunStore(storePath);

  try {
    await store.save({
      workflow: omegaWorkflow.workflow,
      input: runInput,
      run: runOutput,
      metadata: { threadId, workItemId },
    });
  } catch (error: unknown) {
    if (!isStoreKeyUnavailableError(error)) {
      throw error;
    }
    // Fallback when omega-core's encrypted FileWorkflowRunStore cannot create its linkSync keyfile on Windows.
    const fallbackPath = path.join(resolvedRunsDir, "workflow-runs", `${runOutput.id}.json`);
    await atomicWriteJson(fallbackPath, {
      id: runOutput.id,
      workflowId: runOutput.workflowId,
      threadId,
      workItemId,
      status: runOutput.status,
      startedAt: runOutput.startedAt,
      endedAt: runOutput.endedAt,
      supersteps: runOutput.supersteps,
      output: runOutput.output,
    });
  }
}

function extractCheckpointMetadata(
  record: StoredCheckpointRecord<AgentWorkflowCheckpoint>,
): CheckpointMetadata {
  const meta = record.metadata as Partial<CheckpointMetadata> | undefined;
  if (
    meta === undefined ||
    typeof meta.idempotencyRunId !== "string" ||
    meta.workItem === undefined
  ) {
    throw new CheckpointError(
      `Checkpoint for thread "${record.threadId}" is missing required shift metadata.`,
      "CORRUPT_STATE",
    );
  }
  const restoredStepState =
    typeof meta.stepState === "object" && meta.stepState !== null && !Array.isArray(meta.stepState)
      ? structuredClone(meta.stepState)
      : {};
  return {
    idempotencyRunId: meta.idempotencyRunId,
    workItem: meta.workItem,
    stepState: restoredStepState,
  };
}

function extractFailureMessage(runOutput: AgentWorkflowRunOutput): string | undefined {
  if (runOutput.status !== "failed") {
    return undefined;
  }
  const failedStep = runOutput.steps.find((step) => step.status === "failed");
  return failedStep?.error ?? runOutput.statusReason ?? "Workflow execution failed.";
}

export async function runShiftWorkflow(
  input: ShiftItemInput,
  options: ShiftEngineOptions,
): Promise<ShiftItemResult> {
  const saver = options.checkpointSaver ?? new CheckpointSaver(options.stateDir);
  const ledger = await ensureLedgerReady(options);
  const idempotencyRunId = input.runId ?? input.threadId;
  const stepState: Record<string, unknown> = {};
  const checkpointMeta: CheckpointMetadata = {
    idempotencyRunId,
    workItem: input.workItem,
    stepState,
  };
  const shouldSyncQueue = options.syncQueue ?? true;

  if (shouldSyncQueue) {
    await syncQueueOnStart(options.workQueue, input.workItem);
  }

  const omegaWorkflow = buildShiftWorkflow(
    input.threadId,
    idempotencyRunId,
    input.workItem,
    ledger,
    stepState,
    options,
  );
  const completedSteps: string[] = [];
  const runner = createRunner(
    omegaWorkflow,
    input.threadId,
    checkpointMeta,
    saver,
    options.hooks ?? {},
    completedSteps,
  );

  const runInput: AgentWorkflowRunInput = {
    input: {
      threadId: input.threadId,
      workItemId: input.workItem.id,
      title: input.workItem.title,
    },
    metadata: {
      threadId: input.threadId,
      workItemId: input.workItem.id,
    },
  };

  const runOutput = await runner.run(omegaWorkflow.workflow, runInput);
  if (shouldSyncQueue) {
    await syncQueueOnFinish(options.workQueue, input.workItem.id, runOutput);
  }
  await recordRunStoreIfConfigured(
    options.runsDir,
    omegaWorkflow,
    runInput,
    runOutput,
    input.threadId,
    input.workItem.id,
  );

  const error = extractFailureMessage(runOutput);
  const result: ShiftItemResult = {
    threadId: input.threadId,
    runId: idempotencyRunId,
    workflowRunId: runOutput.id,
    status: runOutput.status,
    workItemId: input.workItem.id,
    completedSteps,
    checkpointPath: saver.getFilePath(input.threadId),
    resumed: false,
    output: runOutput.output,
    stepState: structuredClone(stepState),
  };
  if (error !== undefined) {
    result.error = error;
  }
  return result;
}

export async function resumeShiftWorkflow(
  threadId: string,
  options: ShiftEngineOptions,
): Promise<ShiftItemResult> {
  const saver = options.checkpointSaver ?? new CheckpointSaver(options.stateDir);
  const stored = await saver.load(threadId);
  if (stored === null) {
    throw new CheckpointError(
      `No saved checkpoint found for thread "${threadId}".`,
      "NOT_FOUND",
    );
  }

  const checkpointMeta = extractCheckpointMetadata(stored);
  const stepState = checkpointMeta.stepState ?? {};
  checkpointMeta.stepState = stepState;

  const ledger = await ensureLedgerReady(options);
  const omegaWorkflow = buildShiftWorkflow(
    stored.threadId,
    checkpointMeta.idempotencyRunId,
    checkpointMeta.workItem,
    ledger,
    stepState,
    options,
  );

  const completedSteps: string[] = [];
  const runner = createRunner(
    omegaWorkflow,
    stored.threadId,
    checkpointMeta,
    saver,
    options.hooks ?? {},
    completedSteps,
  );

  const runInput: AgentWorkflowRunInput = {
    input: {
      threadId: stored.threadId,
      workItemId: checkpointMeta.workItem.id,
      title: checkpointMeta.workItem.title,
    },
    metadata: {
      threadId: stored.threadId,
      workItemId: checkpointMeta.workItem.id,
      resumedFromRunId: stored.runId,
    },
  };

  const runOutput = await runner.resume(omegaWorkflow.workflow, runInput, {
    checkpoint: stored.checkpoint,
    runId: stored.runId,
  });

  const shouldSyncQueue = options.syncQueue ?? true;
  if (shouldSyncQueue) {
    await syncQueueOnFinish(options.workQueue, checkpointMeta.workItem.id, runOutput);
  }
  await recordRunStoreIfConfigured(
    options.runsDir,
    omegaWorkflow,
    runInput,
    runOutput,
    stored.threadId,
    checkpointMeta.workItem.id,
  );

  const error = extractFailureMessage(runOutput);
  const result: ShiftItemResult = {
    threadId: stored.threadId,
    runId: checkpointMeta.idempotencyRunId,
    workflowRunId: runOutput.id,
    status: runOutput.status,
    workItemId: checkpointMeta.workItem.id,
    completedSteps,
    checkpointPath: saver.getFilePath(stored.threadId),
    resumed: true,
    output: runOutput.output,
    stepState: structuredClone(stepState),
  };
  if (error !== undefined) {
    result.error = error;
  }
  return result;
}
