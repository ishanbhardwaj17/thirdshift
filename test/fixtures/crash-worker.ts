import { appendFile } from "node:fs/promises";
import { resumeShiftWorkflow, runShiftWorkflow } from "../../src/engine/workflow.ts";
import { IdempotencyLedger } from "../../src/state/ledger.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  createWorkItem,
} from "../../src/state/work-item.ts";
import { WorkQueue } from "../../src/state/work-queue.ts";

const [mode, stateDir, runsDir, logFile, threadId, workItemId] = process.argv.slice(2);

if (!mode || !stateDir || !runsDir || !logFile || !threadId || !workItemId) {
  console.error("Usage: crash-worker.ts <run|resume> <stateDir> <runsDir> <logFile> <threadId> <workItemId>");
  process.exit(1);
}

const workQueue = new WorkQueue(stateDir);
await workQueue.load();
const ledger = new IdempotencyLedger(stateDir);
await ledger.load();

const hooks = {
  prepare: async () => {
    await appendFile(logFile, "prepare\n", "utf8");
    return { step: "prepare", ok: true };
  },
  apply: async () => {
    await appendFile(logFile, "apply\n", "utf8");
    return { step: "apply", applied: true };
  },
  verify: async () => {
    await appendFile(logFile, "verify\n", "utf8");
    return { step: "verify", passed: true };
  },
  publish: async () => {
    await appendFile(logFile, "publish\n", "utf8");
    return { step: "publish", prUrl: `https://example.invalid/pull/${workItemId}` };
  },
  onCheckpointSaved: async (record: { checkpoint: { completedNodeIds: readonly string[] } }) => {
    if (mode === "run" && record.checkpoint.completedNodeIds.includes("prepare")) {
      process.stdout.write("READY_TO_KILL\n");
      // Hold execution deterministically so the parent process can pull the plug cleanly.
      await new Promise<void>(() => undefined);
    }
  },
};

if (mode === "run") {
  const workItem = createWorkItem({
    id: workItemId,
    fingerprint: `sonar:rule:file.ts:1:${workItemId}`,
    source: WORK_ITEM_SOURCES.sonar,
    type: WORK_ITEM_TYPES.reliability,
    severity: WORK_ITEM_SEVERITIES.high,
    title: "Pull-the-plug crash recovery item",
    description: "Verifies durable checkpointing across SIGKILL.",
    filePath: "src/sample.ts",
    line: 10,
  });

  await runShiftWorkflow(
    { threadId, workItem },
    { stateDir, runsDir, workQueue, ledger, hooks },
  );
} else if (mode === "resume") {
  const result = await resumeShiftWorkflow(threadId, {
    stateDir,
    runsDir,
    workQueue,
    ledger,
    hooks,
  });
  process.stdout.write(`RESUMED_STATUS=${result.status}\n`);
} else {
  console.error(`Unknown mode: ${mode}`);
  process.exit(1);
}
