import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  IdempotencyLedger,
  LEDGER_STATUSES,
  LedgerError,
  buildIdempotencyKey,
} from "../src/state/ledger.ts";

describe("buildIdempotencyKey", () => {
  it("produces deterministic, collision-safe keys when segments contain colons", () => {
    const keyA = buildIdempotencyKey({ runId: "run:1", workItemId: "item", step: "pr" });
    const keyB = buildIdempotencyKey({ runId: "run", workItemId: "1:item", step: "pr" });
    const keyA2 = buildIdempotencyKey({ runId: " run:1 ", workItemId: "item", step: "pr" });

    assert.equal(keyA, keyA2);
    assert.notEqual(keyA, keyB);
  });

  it("rejects empty or whitespace-only segments with INVALID_KEY", () => {
    assert.throws(
      () => buildIdempotencyKey({ runId: "   ", workItemId: "w1", step: "branch" }),
      (error: unknown) => error instanceof LedgerError && error.code === "INVALID_KEY",
    );
    assert.throws(
      () => buildIdempotencyKey({ runId: "r1", workItemId: "", step: "branch" }),
      (error: unknown) => error instanceof LedgerError && error.code === "INVALID_KEY",
    );
    assert.throws(
      () => buildIdempotencyKey({ runId: "r1", workItemId: "w1", step: "" }),
      (error: unknown) => error instanceof LedgerError && error.code === "INVALID_KEY",
    );
  });
});

describe("IdempotencyLedger", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-ledger-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("throws NOT_LOADED if accessed before load()", async () => {
    const ledger = new IdempotencyLedger(path.join(tempRoot, "not-loaded"));
    assert.throws(
      () => ledger.getStats(),
      (error: unknown) => error instanceof LedgerError && error.code === "NOT_LOADED",
    );
    await assert.rejects(
      () => ledger.runOnce("k1", "git.create_branch", async () => "ok"),
      (error: unknown) => error instanceof LedgerError && error.code === "NOT_LOADED",
    );
  });

  it("executes once on happy path, persists started -> completed, and deduplicates across restart (including null/void results)", async () => {
    const stateDir = path.join(tempRoot, "happy-restart");
    const ledger1 = new IdempotencyLedger(stateDir);
    await ledger1.load();

    const prKey = buildIdempotencyKey({ runId: "run-1", workItemId: "item-1", step: "gh.create_pr" });
    const nullKey = buildIdempotencyKey({ runId: "run-1", workItemId: "item-1", step: "null.step" });
    const voidKey = buildIdempotencyKey({ runId: "run-1", workItemId: "item-1", step: "void.step" });

    let prCalls = 0;
    const prOutcome = await ledger1.runOnce(
      prKey,
      "gh.create_pr",
      async () => {
        prCalls += 1;
        return { prUrl: "https://github.com/org/repo/pull/42" };
      },
      { workItemId: "item-1" },
    );

    assert.equal(prCalls, 1);
    assert.equal(prOutcome.executed, true);
    assert.equal(prOutcome.reconciled, false);
    assert.deepEqual(prOutcome.result, { prUrl: "https://github.com/org/repo/pull/42" });
    assert.equal(prOutcome.entry.status, LEDGER_STATUSES.completed);
    assert.equal(prOutcome.entry.attempts, 1);
    assert.equal(ledger1.hasCompleted(prKey), true);

    await ledger1.runOnce<null>(nullKey, "null.op", async () => null, { workItemId: "item-1" });
    await ledger1.runOnce<void>(voidKey, "void.op", async () => undefined, { workItemId: "item-1" });

    // Simulate process restart with a fresh ledger instance
    const ledger2 = new IdempotencyLedger(stateDir);
    await ledger2.load();

    const replayPr = await ledger2.runOnce(prKey, "gh.create_pr", async () => {
      prCalls += 1;
      return { prUrl: "should-not-run" };
    });
    assert.equal(prCalls, 1);
    assert.equal(replayPr.executed, false);
    assert.equal(replayPr.reconciled, false);
    assert.deepEqual(replayPr.result, { prUrl: "https://github.com/org/repo/pull/42" });

    let nullReplayedCalls = 0;
    const replayNull = await ledger2.runOnce<null>(nullKey, "null.op", async () => {
      nullReplayedCalls += 1;
      return null;
    });
    assert.equal(nullReplayedCalls, 0);
    assert.equal(replayNull.executed, false);
    assert.equal(replayNull.result, null);

    let voidReplayedCalls = 0;
    const replayVoid = await ledger2.runOnce<void>(voidKey, "void.op", async () => {
      voidReplayedCalls += 1;
    });
    assert.equal(voidReplayedCalls, 0);
    assert.equal(replayVoid.executed, false);
    assert.equal(replayVoid.result, undefined);
  });

  it("handles crash recovery for a started entry left on disk", async () => {
    const stateDir = path.join(tempRoot, "crash-recovery");
    const ledgerBeforeCrash = new IdempotencyLedger(stateDir);
    await ledgerBeforeCrash.load();

    const keyFound = buildIdempotencyKey({ runId: "run-2", workItemId: "w-1", step: "pr" });
    const keyMissing = buildIdempotencyKey({ runId: "run-2", workItemId: "w-2", step: "pr" });
    await ledgerBeforeCrash.recordStarted(keyFound, "gh.create_pr", "w-1");
    await ledgerBeforeCrash.recordStarted(keyMissing, "gh.create_pr", "w-2");

    // Restart after simulated SIGKILL mid-side-effect
    const ledgerAfterCrash = new IdempotencyLedger(stateDir);
    await ledgerAfterCrash.load();

    // 1) Without reconcile callback -> throws IN_FLIGHT_CRASH
    await assert.rejects(
      () => ledgerAfterCrash.runOnce(keyFound, "gh.create_pr", async () => ({ prNumber: 99 })),
      (error: unknown) => error instanceof LedgerError && error.code === "IN_FLIGHT_CRASH",
    );

    // 2) With reconcile returning { found: true, result } -> promotes to completed without calling fn
    let fnCalledOnFound = false;
    const reconciled = await ledgerAfterCrash.runOnce(
      keyFound,
      "gh.create_pr",
      async () => {
        fnCalledOnFound = true;
        return { prNumber: 99 };
      },
      {
        reconcile: async () => ({ found: true, result: { prNumber: 17 } }),
      },
    );
    assert.equal(fnCalledOnFound, false);
    assert.equal(reconciled.executed, false);
    assert.equal(reconciled.reconciled, true);
    assert.deepEqual(reconciled.result, { prNumber: 17 });
    assert.equal(reconciled.entry.status, LEDGER_STATUSES.completed);

    // 3) With reconcile returning { found: false } -> executes fn and completes
    let fnCalledOnMissing = false;
    const recovered = await ledgerAfterCrash.runOnce(
      keyMissing,
      "gh.create_pr",
      async () => {
        fnCalledOnMissing = true;
        return { prNumber: 18 };
      },
      {
        workItemId: "w-2",
        reconcile: async () => ({ found: false }),
      },
    );
    assert.equal(fnCalledOnMissing, true);
    assert.equal(recovered.executed, true);
    assert.equal(recovered.reconciled, false);
    assert.deepEqual(recovered.result, { prNumber: 18 });
    assert.equal(recovered.entry.status, LEDGER_STATUSES.completed);
    assert.equal(recovered.entry.attempts, 2);
  });

  it("handles failure persistence, original error propagation, and retry toggle", async () => {
    const stateDir = path.join(tempRoot, "failure-retry");
    const ledger = new IdempotencyLedger(stateDir);
    await ledger.load();

    const key = buildIdempotencyKey({ runId: "run-3", workItemId: "w-3", step: "push" });
    const boom = new TypeError("Network reset by peer");

    await assert.rejects(
      () =>
        ledger.runOnce(
          key,
          "git.push",
          async () => {
            throw boom;
          },
          { workItemId: "w-3" },
        ),
      (error: unknown) => error === boom,
    );

    const failedEntry = ledger.get(key);
    assert.equal(failedEntry?.status, LEDGER_STATUSES.failed);
    assert.equal(failedEntry?.error, "Network reset by peer");
    assert.equal(failedEntry?.attempts, 1);

    // Retry disabled -> throws RETRY_DISABLED
    await assert.rejects(
      () =>
        ledger.runOnce(key, "git.push", async () => "ok", {
          allowRetryAfterFailure: false,
        }),
      (error: unknown) => error instanceof LedgerError && error.code === "RETRY_DISABLED",
    );

    // Default (allowRetryAfterFailure: true) -> retries and clears error on completion
    const retried = await ledger.runOnce(key, "git.push", async () => "pushed");
    assert.equal(retried.executed, true);
    assert.equal(retried.result, "pushed");
    assert.equal(retried.entry.status, LEDGER_STATUSES.completed);
    assert.equal(retried.entry.attempts, 2);
    assert.equal(retried.entry.error, undefined);
  });

  it("serializes concurrent runOnce calls on identical keys and preserves all distinct-key writes", async () => {
    const stateDir = path.join(tempRoot, "concurrency");
    const ledger = new IdempotencyLedger(stateDir);
    await ledger.load();

    const sharedKey = buildIdempotencyKey({ runId: "run-4", workItemId: "w-shared", step: "branch" });
    let sharedExecutions = 0;

    const sameKeyResults = await Promise.all(
      Array.from({ length: 6 }, () =>
        ledger.runOnce(sharedKey, "git.create_branch", async () => {
          sharedExecutions += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return "thirdshift/w-shared";
        }),
      ),
    );

    assert.equal(sharedExecutions, 1);
    const executedCount = sameKeyResults.filter((outcome) => outcome.executed).length;
    assert.equal(executedCount, 1);
    for (const outcome of sameKeyResults) {
      assert.equal(outcome.result, "thirdshift/w-shared");
    }

    // Distinct keys executing concurrently
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) => {
        const key = buildIdempotencyKey({
          runId: "run-4",
          workItemId: `w-${idx}`,
          step: "branch",
        });
        return ledger.runOnce(
          key,
          "git.create_branch",
          async () => {
            await new Promise((resolve) => setTimeout(resolve, (idx % 3) * 5));
            return `branch-${idx}`;
          },
          { workItemId: `w-${idx}` },
        );
      }),
    );

    // Verify all 11 entries survived on disk
    const reloaded = new IdempotencyLedger(stateDir);
    await reloaded.load();
    assert.equal(reloaded.getStats().completed, 11);
    assert.equal(reloaded.getStats().total, 11);
  });

  it("supports list() filters and getStats() counts accurately", async () => {
    const stateDir = path.join(tempRoot, "filters-stats");
    const ledger = new IdempotencyLedger(stateDir);
    await ledger.load();

    await ledger.recordStarted("k-started", "act.1", "item-a");
    await ledger.recordStarted("k-completed", "act.2", "item-a");
    await ledger.recordCompleted("k-completed", { ok: true });
    await ledger.recordStarted("k-failed", "act.3", "item-b");
    await ledger.recordFailed("k-failed", "boom");

    assert.equal(ledger.list({ workItemId: "item-a" }).length, 2);
    assert.equal(ledger.list({ status: LEDGER_STATUSES.failed }).length, 1);
    assert.equal(
      ledger.list({ status: LEDGER_STATUSES.completed, workItemId: "item-a" }).length,
      1,
    );

    assert.deepEqual(ledger.getStats(), {
      started: 1,
      completed: 1,
      failed: 1,
      total: 3,
    });
  });

  it("throws LedgerError on corrupt JSON or unsupported schema version", async () => {
    const corruptDir = path.join(tempRoot, "corrupt-ledger");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(path.join(corruptDir, "ledger.json"), "{ invalid json", "utf8");

    const corruptLedger = new IdempotencyLedger(corruptDir);
    await assert.rejects(
      () => corruptLedger.load(),
      (error: unknown) => error instanceof LedgerError && error.code === "CORRUPT_STATE",
    );

    const badVersionDir = path.join(tempRoot, "bad-version-ledger");
    await mkdir(badVersionDir, { recursive: true });
    await writeFile(
      path.join(badVersionDir, "ledger.json"),
      JSON.stringify({ version: 2, updatedAt: new Date().toISOString(), entries: {} }),
      "utf8",
    );

    const badVersionLedger = new IdempotencyLedger(badVersionDir);
    await assert.rejects(
      () => badVersionLedger.load(),
      (error: unknown) => error instanceof LedgerError && error.code === "UNSUPPORTED_VERSION",
    );
  });
});
