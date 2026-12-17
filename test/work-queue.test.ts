import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_STATUSES,
  WORK_ITEM_TYPES,
  WorkItemValidationError,
  createWorkItem,
  isValidStatusTransition,
  type NewWorkItemInput,
  type WorkItemSeverity,
  type WorkItemSource,
  type WorkItemType,
} from "../src/state/work-item.ts";
import { QueueStateError, WorkQueue } from "../src/state/work-queue.ts";

function makeInput(overrides: Partial<NewWorkItemInput> = {}): NewWorkItemInput {
  return {
    fingerprint: "sonar:typescript:S5852:src/parser.ts:42",
    source: WORK_ITEM_SOURCES.sonar,
    type: WORK_ITEM_TYPES.security,
    severity: WORK_ITEM_SEVERITIES.high,
    title: "Fix ReDoS regex",
    description: "Ensure regex cannot cause catastrophic backtracking.",
    filePath: "src/parser.ts",
    line: 42,
    ruleId: "typescript:S5852",
    ...overrides,
  };
}

describe("work-item validation & transitions", () => {
  it("creates a valid work item with generated UUID and defaults", () => {
    const item = createWorkItem(makeInput());
    assert.match(item.id, /^[0-9a-f-]{36}$/i);
    assert.equal(item.status, WORK_ITEM_STATUSES.pending);
    assert.equal(item.attempts, 0);
    assert.equal(item.maxAttempts, 3);
    assert.equal(item.createdAt, item.updatedAt);
  });

  it("rejects empty titles/fingerprints, invalid union values, and invalid line or maxAttempts", () => {
    assert.throws(
      () => createWorkItem(makeInput({ title: "   " })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "title",
    );

    assert.throws(
      () => createWorkItem(makeInput({ fingerprint: "" })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "fingerprint",
    );

    assert.throws(
      () => createWorkItem(makeInput({ severity: "urgent" as WorkItemSeverity })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "severity",
    );

    assert.throws(
      () => createWorkItem(makeInput({ source: "jira" as WorkItemSource })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "source",
    );

    assert.throws(
      () => createWorkItem(makeInput({ type: "perf" as WorkItemType })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "type",
    );

    assert.throws(
      () => createWorkItem(makeInput({ line: 0 })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "line",
    );

    assert.throws(
      () => createWorkItem(makeInput({ line: 12.5 })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "line",
    );

    assert.throws(
      () => createWorkItem(makeInput({ maxAttempts: 0 })),
      (error: unknown) => error instanceof WorkItemValidationError && error.field === "maxAttempts",
    );
  });

  it("enforces allowed and terminal status transitions", () => {
    assert.equal(isValidStatusTransition("pending", "in_progress"), true);
    assert.equal(isValidStatusTransition("pending", "skipped"), true);
    assert.equal(isValidStatusTransition("pending", "done"), false);
    assert.equal(isValidStatusTransition("in_progress", "done"), true);
    assert.equal(isValidStatusTransition("in_progress", "failed"), true);
    assert.equal(isValidStatusTransition("in_progress", "skipped"), true);
    assert.equal(isValidStatusTransition("in_progress", "pending"), true);
    assert.equal(isValidStatusTransition("failed", "pending"), true);
    assert.equal(isValidStatusTransition("failed", "skipped"), true);
    assert.equal(isValidStatusTransition("failed", "done"), false);
    assert.equal(isValidStatusTransition("done", "pending"), false);
    assert.equal(isValidStatusTransition("skipped", "pending"), false);
  });
});

describe("WorkQueue", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-work-queue-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("deduplicates single and batch enqueues by both id and fingerprint", async () => {
    const stateDir = path.join(tempRoot, "dedup");
    const queue = new WorkQueue(stateDir);
    await queue.load();

    const first = await queue.enqueue(
      makeInput({ id: "item-1", fingerprint: "fp-1", title: "First item" }),
    );
    assert.equal(first.enqueued, true);
    assert.equal(first.reason, undefined);

    const dupById = await queue.enqueue(
      makeInput({ id: "item-1", fingerprint: "fp-other", title: "Duplicate id" }),
    );
    assert.equal(dupById.enqueued, false);
    assert.equal(dupById.reason, "duplicate_id");
    assert.equal(dupById.item.id, "item-1");

    const dupByFp = await queue.enqueue(
      makeInput({ id: "item-2", fingerprint: "fp-1", title: "Duplicate fingerprint" }),
    );
    assert.equal(dupByFp.enqueued, false);
    assert.equal(dupByFp.reason, "duplicate_fingerprint");
    assert.equal(dupByFp.item.id, "item-1");

    const batch = await queue.enqueueMany([
      makeInput({ id: "item-1", fingerprint: "fp-new-1", title: "Existing id" }),
      makeInput({ id: "item-3", fingerprint: "fp-1", title: "Existing fp" }),
      makeInput({ id: "item-4", fingerprint: "fp-4", title: "Fresh 4" }),
      makeInput({ id: "item-4", fingerprint: "fp-4-dup", title: "Intra-batch dup id" }),
      makeInput({ id: "item-5", fingerprint: "fp-4", title: "Intra-batch dup fp" }),
      makeInput({ id: "item-6", fingerprint: "fp-6", title: "Fresh 6" }),
    ]);

    assert.deepEqual(
      batch.added.map((item) => item.id),
      ["item-4", "item-6"],
    );
    assert.deepEqual(
      batch.skipped.map((entry) => entry.reason),
      ["duplicate_id", "duplicate_fingerprint", "duplicate_id", "duplicate_fingerprint"],
    );
    assert.equal(queue.getStats().total, 3);
  });

  it("claims pending items by severity priority with FIFO tie-breaking", async () => {
    const stateDir = path.join(tempRoot, "priority");
    let tick = Date.parse("2026-12-18T00:00:00.000Z");
    const queue = new WorkQueue(stateDir, {
      clock: () => {
        tick += 1000;
        return new Date(tick);
      },
    });
    await queue.load();

    await queue.enqueueMany([
      makeInput({ id: "low-1", fingerprint: "fp-low-1", severity: "low" }),
      makeInput({ id: "high-1", fingerprint: "fp-high-1", severity: "high" }),
      makeInput({ id: "med-1", fingerprint: "fp-med-1", severity: "medium" }),
      makeInput({ id: "crit-1", fingerprint: "fp-crit-1", severity: "critical" }),
      makeInput({ id: "high-2", fingerprint: "fp-high-2", severity: "high" }),
      makeInput({ id: "crit-2", fingerprint: "fp-crit-2", severity: "critical" }),
    ]);

    const claimedOrder: string[] = [];
    while (true) {
      const next = await queue.claimNext();
      if (next === null) {
        break;
      }
      assert.equal(next.status, WORK_ITEM_STATUSES.in_progress);
      assert.equal(next.attempts, 1);
      claimedOrder.push(next.id);
    }

    assert.deepEqual(claimedOrder, ["crit-1", "crit-2", "high-1", "high-2", "med-1", "low-1"]);
    assert.equal(await queue.claimNext(), null);
  });

  it("validates transitions and blocks retries once attempts reach maxAttempts", async () => {
    const stateDir = path.join(tempRoot, "transitions");
    const queue = new WorkQueue(stateDir);
    await queue.load();

    await queue.enqueue(
      makeInput({ id: "retry-item", fingerprint: "fp-retry", maxAttempts: 2 }),
    );

    // Invalid direct pending -> done transition
    await assert.rejects(
      () => queue.transition("retry-item", "done"),
      (error: unknown) => error instanceof QueueStateError && error.code === "INVALID_TRANSITION",
    );

    // Attempt 1: claim -> fail -> requeue (allowed since 1 < 2)
    const attempt1 = await queue.claimNext();
    assert.equal(attempt1?.attempts, 1);

    const failed1 = await queue.transition("retry-item", "failed", {
      error: "Test suite timed out",
      metadata: { exitCode: 124 },
    });
    assert.equal(failed1.status, "failed");
    assert.equal(failed1.lastError, "Test suite timed out");
    assert.deepEqual(failed1.metadata, { exitCode: 124 });

    const requeued = await queue.transition("retry-item", "pending");
    assert.equal(requeued.status, "pending");

    // Attempt 2: claim -> fail -> retry blocked since attempts (2) >= maxAttempts (2)
    const attempt2 = await queue.claimNext();
    assert.equal(attempt2?.attempts, 2);

    await queue.transition("retry-item", "failed", { error: "Still failing" });

    await assert.rejects(
      () => queue.transition("retry-item", "pending"),
      (error: unknown) => error instanceof QueueStateError && error.code === "MAX_ATTEMPTS_REACHED",
    );

    // Transitioning failed -> skipped is still allowed, and skipped is terminal
    const skipped = await queue.transition("retry-item", "skipped");
    assert.equal(skipped.status, "skipped");

    await assert.rejects(
      () => queue.transition("retry-item", "pending"),
      (error: unknown) => error instanceof QueueStateError && error.code === "INVALID_TRANSITION",
    );
  });

  it("persists state across fresh WorkQueue instances and exposes getInProgress for crash recovery", async () => {
    const stateDir = path.join(tempRoot, "restart");
    const queue1 = new WorkQueue(stateDir);
    await queue1.load();

    await queue1.enqueueMany([
      makeInput({
        id: "sonar-1",
        fingerprint: "fp-sonar-1",
        source: "sonar",
        severity: "critical",
      }),
      makeInput({
        id: "flake-1",
        fingerprint: "fp-flake-1",
        source: "flake",
        type: "flake",
        severity: "high",
      }),
      makeInput({
        id: "docs-1",
        fingerprint: "fp-docs-1",
        source: "docs",
        type: "docs",
        severity: "low",
      }),
    ]);

    const claimed = await queue1.claimNext();
    assert.equal(claimed?.id, "sonar-1");
    await queue1.transition("docs-1", "skipped");

    // Simulate process restart with a brand new WorkQueue instance
    const queue2 = new WorkQueue(stateDir);
    await queue2.load();

    const inProgress = queue2.getInProgress();
    assert.deepEqual(
      inProgress.map((item) => item.id),
      ["sonar-1"],
    );
    assert.equal(inProgress[0].attempts, 1);

    assert.equal(queue2.getById("flake-1")?.status, "pending");
    assert.equal(queue2.list({ source: "flake" }).length, 1);
    assert.deepEqual(queue2.getStats(), {
      pending: 1,
      in_progress: 1,
      done: 0,
      failed: 0,
      skipped: 1,
      total: 3,
    });
  });

  it("throws QueueStateError on corrupt JSON or unsupported schema version", async () => {
    const corruptDir = path.join(tempRoot, "corrupt");
    await mkdir(path.join(corruptDir, "queue"), { recursive: true });
    await writeFile(path.join(corruptDir, "queue", "queue.json"), "{ broken", "utf8");

    const corruptQueue = new WorkQueue(corruptDir);
    await assert.rejects(
      () => corruptQueue.load(),
      (error: unknown) => error instanceof QueueStateError && error.code === "CORRUPT_QUEUE_FILE",
    );

    const versionDir = path.join(tempRoot, "unsupported-version");
    await mkdir(path.join(versionDir, "queue"), { recursive: true });
    await writeFile(
      path.join(versionDir, "queue", "queue.json"),
      JSON.stringify({ version: 99, updatedAt: new Date().toISOString(), items: [] }),
      "utf8",
    );

    const versionQueue = new WorkQueue(versionDir);
    await assert.rejects(
      () => versionQueue.load(),
      (error: unknown) => error instanceof QueueStateError && error.code === "UNSUPPORTED_VERSION",
    );
  });
});
