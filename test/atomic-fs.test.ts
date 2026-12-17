import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { atomicWriteFile, atomicWriteJson, readJsonSafe } from "../src/utils/atomic-fs.ts";

describe("atomic-fs", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-atomic-fs-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("creates parent directories and writes files atomically without leftover temp files", async () => {
    const nestedFile = path.join(tempRoot, "nested", "dir", "checkpoint.txt");
    await atomicWriteFile(nestedFile, "hello-thirdshift\n");

    const content = await readFile(nestedFile, "utf8");
    assert.equal(content, "hello-thirdshift\n");

    const entries = await readdir(path.dirname(nestedFile));
    assert.deepEqual(entries, ["checkpoint.txt"]);
  });

  it("overwrites existing files cleanly and preserves full JSON integrity", async () => {
    const target = path.join(tempRoot, "state.json");
    await atomicWriteJson(target, { step: "PREPARE_BRANCH", attempt: 1 });
    await atomicWriteJson(target, { step: "VERIFY_QUALITY", attempt: 2, ok: true });

    const parsed = await readJsonSafe<{ step: string; attempt: number; ok: boolean }>(target);
    assert.deepEqual(parsed, { step: "VERIFY_QUALITY", attempt: 2, ok: true });

    const entries = await readdir(tempRoot);
    const leftoverTemps = entries.filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftoverTemps, []);
  });

  it("distinguishes missing files (ENOENT) from corrupt JSON", async () => {
    const missingPath = path.join(tempRoot, "does-not-exist.json");
    const defaultResult = await readJsonSafe(missingPath);
    assert.equal(defaultResult, null);

    const customFallback = await readJsonSafe(missingPath, { empty: true });
    assert.deepEqual(customFallback, { empty: true });

    const corruptPath = path.join(tempRoot, "corrupt.json");
    await writeFile(corruptPath, "{ not valid json", "utf8");

    await assert.rejects(
      () => readJsonSafe(corruptPath),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Corrupt JSON/);
        return true;
      },
    );
  });

  it("handles concurrent writes to the same file without corruption", async () => {
    const concurrentPath = path.join(tempRoot, "concurrent", "queue.json");
    const payloads = Array.from({ length: 12 }, (_, index) => ({
      writer: index,
      items: Array.from({ length: 20 }, (__, itemIdx) => `item-${index}-${itemIdx}`),
    }));

    await Promise.all(payloads.map((payload) => atomicWriteJson(concurrentPath, payload)));

    const finalData = await readJsonSafe<{ writer: number; items: string[] }>(concurrentPath);
    assert.ok(finalData !== null);
    assert.equal(typeof finalData.writer, "number");
    assert.equal(finalData.items.length, 20);
    assert.equal(finalData.items[0], `item-${finalData.writer}-0`);

    const entries = await readdir(path.dirname(concurrentPath));
    assert.deepEqual(entries, ["queue.json"]);
  });
});
