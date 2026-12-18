import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SHIFT_EVENT_TYPES,
  ShiftEventLog,
  readShiftEvents,
} from "../src/reporting/event-log.ts";

describe("ShiftEventLog", () => {
  it("preserves append ordering under concurrent writes and returns [] when file is missing", async (t) => {
    const runsDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-eventlog-"));
    t.after(async () => {
      await rm(runsDir, { recursive: true, force: true });
    });

    const missing = await readShiftEvents(path.join(runsDir, "events", "missing.jsonl"));
    assert.deepEqual(missing, []);

    const log = new ShiftEventLog({ runsDir, shiftId: "shift-order-1" });
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        log.append({
          type: SHIFT_EVENT_TYPES.itemSucceeded,
          workItemId: `item-${idx}`,
          message: `Completed item #${idx}`,
          data: { seq: idx },
        }),
      ),
    );

    const events = await log.readAll();
    assert.equal(events.length, 12);
    assert.deepEqual(
      events.map((e) => e.data?.seq),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    );
  });

  it("redacts secrets in message and nested data before writing JSONL", async (t) => {
    const runsDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-eventlog-redact-"));
    t.after(async () => {
      await rm(runsDir, { recursive: true, force: true });
    });

    const sonarToken = "squ_secret_event_token_999";
    const groqKey = "gsk_secret_groq_key_12345";
    const log = new ShiftEventLog({
      runsDir,
      shiftId: "shift-redact-1",
      env: {
        SONAR_TOKEN: sonarToken,
        GROQ_API_KEY: groqKey,
      },
    });

    await log.append({
      type: SHIFT_EVENT_TYPES.itemFailed,
      workItemId: "item-1",
      message: `Failed auth with ${sonarToken} and Bearer tok_1234567890`,
      data: {
        nested: {
          header: `key=${groqKey}`,
          list: [sonarToken, "safe-value"],
        },
      },
    });

    const rawDisk = await readFile(log.filePath, "utf8");
    assert.ok(!rawDisk.includes(sonarToken));
    assert.ok(!rawDisk.includes(groqKey));
    assert.ok(!rawDisk.includes("tok_1234567890"));
    assert.match(rawDisk, /\[REDACTED\]/);

    const events = await log.readAll();
    assert.equal(events.length, 1);
    const nested = events[0].data?.nested as { header: string; list: string[] };
    assert.equal(nested.header, "key=[REDACTED]");
    assert.deepEqual(nested.list, ["[REDACTED]", "safe-value"]);
  });

  it("throws a clear error on corrupt JSONL lines", async (t) => {
    const runsDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-eventlog-corrupt-"));
    t.after(async () => {
      await rm(runsDir, { recursive: true, force: true });
    });

    const eventsDir = path.join(runsDir, "events");
    await mkdir(eventsDir, { recursive: true });
    const corruptPath = path.join(eventsDir, "corrupt.jsonl");
    await writeFile(
      corruptPath,
      [
        JSON.stringify({
          ts: "2026-12-18T00:00:00.000Z",
          shiftId: "s1",
          type: SHIFT_EVENT_TYPES.shiftStarted,
          message: "ok",
        }),
        "{ broken json line",
      ].join("\n"),
      "utf8",
    );

    await assert.rejects(
      () => readShiftEvents(corruptPath),
      /Corrupt JSONL at line 2/,
    );
  });
});
