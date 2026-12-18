import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  LOCK_ERROR_CODES,
  LockError,
  ProcessLock,
  withProcessLock,
} from "../src/engine/process-lock.ts";

describe("ProcessLock & withProcessLock", () => {
  it("acquires exclusively, rejects a second holder when PID is live, and releases cleanly", async (t) => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-lock-live-"));
    t.after(async () => {
      await rm(stateDir, { recursive: true, force: true });
    });

    const lockA = new ProcessLock(stateDir, { pid: process.pid });
    const info = await lockA.acquire("shift");
    assert.equal(info.pid, process.pid);
    assert.equal(info.command, "shift");

    const readBack = await lockA.read();
    assert.equal(readBack?.pid, process.pid);

    const lockB = new ProcessLock(stateDir, { pid: process.pid + 1 });
    await assert.rejects(
      () => lockB.acquire("shift"),
      (error: unknown) =>
        error instanceof LockError &&
        error.code === LOCK_ERROR_CODES.LOCKED &&
        error.message.includes(String(process.pid)),
    );

    assert.equal(await lockA.release(), true);
    assert.equal(await lockA.read(), null);
  });

  it("reclaims stale lock left by an exited child process and corrupt lockfiles", async (t) => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-lock-stale-"));
    t.after(async () => {
      await rm(stateDir, { recursive: true, force: true });
    });

    // Spawn and wait for a real short-lived child process so its PID is guaranteed dead
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", reject);
      child.once("exit", () => {
        resolve(child.pid ?? 999_999);
      });
    });

    await mkdir(stateDir, { recursive: true });
    await writeFile(
      path.join(stateDir, ".lock"),
      JSON.stringify({
        pid: deadPid,
        acquiredAt: "2026-12-17T00:00:00.000Z",
        command: "old-shift",
        hostname: "test-host",
      }),
      "utf8",
    );

    const lock = new ProcessLock(stateDir, { pid: process.pid });
    const acquired = await lock.acquire("new-shift");
    assert.equal(acquired.pid, process.pid);
    assert.equal(acquired.command, "new-shift");
    await lock.release();

    // Corrupt lockfile is also reclaimed safely
    await writeFile(path.join(stateDir, ".lock"), "{ corrupt json", "utf8");
    const recovered = await lock.acquire("recovered-shift");
    assert.equal(recovered.pid, process.pid);
    await lock.release();
  });

  it("treats EPERM-owned PID as alive via isPidAliveImpl and refuses releasing another PID's lock", async (t) => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-lock-owner-"));
    t.after(async () => {
      await rm(stateDir, { recursive: true, force: true });
    });

    const ownerA = new ProcessLock(stateDir, {
      pid: 41001,
      isPidAliveImpl: (pid) => pid === 41001,
    });
    await ownerA.acquire("owner-a");

    const ownerB = new ProcessLock(stateDir, {
      pid: 41002,
      isPidAliveImpl: (pid) => pid === 41001,
    });

    await assert.rejects(
      () => ownerB.acquire("owner-b"),
      (error: unknown) => error instanceof LockError && error.code === LOCK_ERROR_CODES.LOCKED,
    );

    // Owner B cannot delete Owner A's lock
    assert.equal(await ownerB.release(), false);
    assert.equal((await ownerA.read())?.pid, 41001);

    // Owner A releases its own lock cleanly
    assert.equal(await ownerA.release(), true);
    assert.equal(await ownerA.read(), null);
  });

  it("withProcessLock releases lock even when the wrapped function throws", async (t) => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-lock-with-"));
    t.after(async () => {
      await rm(stateDir, { recursive: true, force: true });
    });

    await assert.rejects(
      () =>
        withProcessLock(stateDir, "boom-shift", async () => {
          throw new Error("boom");
        }),
      /boom/,
    );

    const check = new ProcessLock(stateDir);
    assert.equal(await check.read(), null);
  });
});
