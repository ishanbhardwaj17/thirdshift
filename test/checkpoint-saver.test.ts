import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import {
  CheckpointError,
  CheckpointSaver,
  sanitizeThreadId,
} from "../src/engine/checkpoint-saver.ts";

function makeCheckpoint(superstep: number, completedNodeIds: string[]): AgentWorkflowCheckpoint {
  return {
    id: `cp-${superstep}`,
    phase: "after_superstep",
    superstep,
    createdAt: "2026-12-18T00:00:00.000Z",
    completedNodeIds,
    scheduledNodeIds: ["prepare"],
    matchedEdgeIds: [],
    nextNodeIds: ["apply"],
    state: { input: { demo: true } },
  };
}

describe("sanitizeThreadId", () => {
  it("produces Windows-safe and collision-safe filenames", () => {
    const slashId = sanitizeThreadId("org/repo:item*1");
    const underscoreId = sanitizeThreadId("org_repo_item_1");
    const reservedId = sanitizeThreadId("CON");

    assert.notEqual(slashId, underscoreId);
    assert.doesNotMatch(slashId, /[<>:"/\\|?*]/);
    assert.doesNotMatch(reservedId, /^con--/i);
    assert.match(reservedId, /^t_CON--[0-9a-f]{16}$/);
  });

  it("rejects empty strings and path traversal attempts", () => {
    for (const invalid of ["", "   ", ".", "..", "../escape", "a/../b", "a\\..\\b"]) {
      assert.throws(
        () => sanitizeThreadId(invalid),
        (error: unknown) => error instanceof CheckpointError && error.code === "INVALID_THREAD_ID",
      );
    }
  });
});

describe("CheckpointSaver", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-checkpoint-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("saves, loads, overwrites, lists, and removes checkpoints atomically", async () => {
    const stateDir = path.join(tempRoot, "crud");
    let tick = Date.parse("2026-12-18T00:00:00.000Z");
    const saver = new CheckpointSaver(stateDir, {
      clock: () => {
        tick += 1000;
        return new Date(tick);
      },
    });

    assert.equal(await saver.load("missing-thread"), null);
    assert.deepEqual(await saver.list(), []);

    await saver.save("thread-a", "run-1", makeCheckpoint(0, ["prepare"]), { step: 1 });
    const loaded1 = await saver.load("thread-a");
    assert.equal(loaded1?.version, 1);
    assert.equal(loaded1?.threadId, "thread-a");
    assert.equal(loaded1?.runId, "run-1");
    assert.equal(loaded1?.checkpoint.superstep, 0);

    // Overwrite thread-a and add thread-b
    await saver.save("thread-a", "run-1", makeCheckpoint(1, ["prepare", "apply"]), { step: 2 });
    await saver.save("thread-b", "run-2", makeCheckpoint(0, ["prepare"]));

    const loaded2 = await saver.load("thread-a");
    assert.equal(loaded2?.checkpoint.superstep, 1);
    assert.deepEqual(loaded2?.metadata, { step: 2 });

    const listed = await saver.list();
    assert.equal(listed.length, 2);
    assert.equal(listed[0].threadId, "thread-b");
    assert.equal(listed[1].threadId, "thread-a");

    assert.equal(await saver.remove("thread-a"), true);
    assert.equal(await saver.remove("thread-a"), false);
    assert.equal(await saver.load("thread-a"), null);
  });

  it("throws CheckpointError on corrupt JSON or unsupported version", async () => {
    const stateDir = path.join(tempRoot, "errors");
    const saver = new CheckpointSaver(stateDir);
    await mkdir(saver.checkpointsDir, { recursive: true });

    const corruptPath = saver.getFilePath("corrupt-thread");
    await writeFile(corruptPath, "{ invalid", "utf8");
    await assert.rejects(
      () => saver.load("corrupt-thread"),
      (error: unknown) => error instanceof CheckpointError && error.code === "CORRUPT_STATE",
    );

    const badVerPath = saver.getFilePath("bad-ver-thread");
    await writeFile(
      badVerPath,
      JSON.stringify({
        version: 99,
        threadId: "bad-ver-thread",
        runId: "run-1",
        updatedAt: new Date().toISOString(),
        checkpoint: makeCheckpoint(0, []),
      }),
      "utf8",
    );
    await assert.rejects(
      () => saver.load("bad-ver-thread"),
      (error: unknown) => error instanceof CheckpointError && error.code === "UNSUPPORTED_VERSION",
    );
  });

  it("handles concurrent saves cleanly without corruption", async () => {
    const stateDir = path.join(tempRoot, "concurrent");
    const saver = new CheckpointSaver(stateDir);

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        saver.save("shared-thread", `run-${idx}`, makeCheckpoint(idx, ["prepare"]), { idx }),
      ),
    );

    const finalRecord = await saver.load("shared-thread");
    assert.ok(finalRecord !== null);
    assert.equal(typeof finalRecord.checkpoint.superstep, "number");
  });
});
