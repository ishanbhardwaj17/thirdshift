import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { sanitizeThreadId } from "../src/engine/checkpoint-saver.ts";
import { SHIFT_STOP_REASONS, type ShiftSummary } from "../src/engine/shift-daemon.ts";
import { SHIFT_RUN_STATUSES } from "../src/engine/shift-runner.ts";
import { SHIFT_EVENT_TYPES, ShiftEventLog, type ShiftEvent } from "../src/reporting/event-log.ts";
import {
  escapeHtml,
  listShiftSummaries,
  loadShiftSummary,
  renderMorningReportHtml,
  renderMorningReportMarkdown,
  sanitizeHttpUrl,
  writeMorningReport,
} from "../src/reporting/morning-report.ts";
import { atomicWriteJson } from "../src/utils/atomic-fs.ts";

function makeRealisticSummary(overrides: Partial<ShiftSummary> = {}): ShiftSummary {
  return {
    shiftId: "shift-2026-12-18",
    startedAt: "2026-12-18T00:00:00.000Z",
    endedAt: "2026-12-18T01:30:15.000Z",
    durationMs: 5_415_000,
    repoPath: "E:\\repos\\RelayGrid",
    baseBranch: "main",
    mode: "draft-pr",
    stopReason: SHIFT_STOP_REASONS.completed_queue,
    itemsAttempted: 4,
    succeeded: 2,
    skipped: 1,
    failed: 1,
    resumed: 1,
    totalCostUsd: 0.0875,
    unknownCostItems: 1,
    scanStats: { discovered: 12, added: 4, deduplicated: 8 },
    items: [
      {
        status: SHIFT_RUN_STATUSES.done,
        workItemId: "sonar-pr-1",
        resumed: true,
        branchName: "thirdshift/sonar/python-s1244-1",
        baseBranch: "main",
        commitSha: "abcdef1234567890abcdef1234567890abcdef12",
        pushed: true,
        prUrl: "https://github.com/ishanbhardwaj17/RelayGrid/pull/14",
        prNumber: 14,
        qualityGateStatus: "NONE",
        workerCostUsd: 0.0875,
      },
      {
        status: SHIFT_RUN_STATUSES.done,
        workItemId: "sonar-local-2",
        branchName: "thirdshift/sonar/docker-s8544-2",
        baseBranch: "main",
        commitSha: "1234567890abcdef1234567890abcdef12345678",
        pushed: false,
        qualityGateStatus: "OK",
      },
      {
        status: SHIFT_RUN_STATUSES.skipped,
        workItemId: "sonar-skip-3",
        branchName: "thirdshift/sonar/noop-3",
        skipReason: "no_changes",
      },
      {
        status: SHIFT_RUN_STATUSES.failed,
        workItemId: "sonar-fail-4",
        errorCode: "quota_exceeded",
        error: "Provider returned RESOURCE_EXHAUSTED.",
      },
    ],
    ...overrides,
  };
}

const SAMPLE_EVENTS: ShiftEvent[] = [
  {
    ts: "2026-12-18T00:00:00.000Z",
    shiftId: "shift-2026-12-18",
    type: SHIFT_EVENT_TYPES.shiftStarted,
    message: "Shift started in draft-pr mode.",
  },
  {
    ts: "2026-12-18T00:25:00.000Z",
    shiftId: "shift-2026-12-18",
    type: SHIFT_EVENT_TYPES.itemSucceeded,
    workItemId: "sonar-pr-1",
    message: "Opened draft PR #14.",
  },
];

describe("morning-report helpers & rendering", () => {
  it("escapes HTML special characters and sanitizes URLs strictly to http/https", () => {
    assert.equal(
      escapeHtml(`<script>"a" & 'b'</script>`),
      "&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;",
    );

    assert.equal(
      sanitizeHttpUrl("https://github.com/org/repo/pull/1"),
      "https://github.com/org/repo/pull/1",
    );
    assert.equal(sanitizeHttpUrl("http://localhost:3000/pr/1"), "http://localhost:3000/pr/1");
    assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(sanitizeHttpUrl("not a url"), null);
    assert.equal(sanitizeHttpUrl(undefined), null);
  });

  it("renders rich Markdown and self-contained dark-mode HTML with zero external assets", () => {
    const summary = makeRealisticSummary();
    const md = renderMorningReportMarkdown({ summary, events: SAMPLE_EVENTS });
    const html = renderMorningReportHtml({ summary, events: SAMPLE_EVENTS });

    // Markdown checks
    assert.match(md, /# ThirdShift Morning Handover/);
    assert.match(md, /PR #14/);
    assert.match(md, /NONE \(unconfigured\)/);
    assert.match(md, /\+1 item with unknown cost/);
    assert.match(md, /no_changes/);
    assert.match(md, /quota_exceeded/);

    // HTML checks
    assert.match(html, /<!DOCTYPE html>/);
    assert.match(html, /https:\/\/github\.com\/ishanbhardwaj17\/RelayGrid\/pull\/14/);
    assert.match(html, /NONE \(unconfigured\)/);
    assert.match(html, /\+1 unknown/);
    assert.match(html, /Local commit only/);
    assert.match(html, /Event Timeline \(2 events\)/);

    // Zero <script> tags and zero external http/https asset URLs (only the allowed PR href!)
    assert.doesNotMatch(html, /<script\b/i);
    assert.doesNotMatch(html, /<link\b/i);
    const allUrls = html.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
    assert.deepEqual(allUrls, ["https://github.com/ishanbhardwaj17/RelayGrid/pull/14"]);
  });

  it("blocks XSS payloads in shift metadata, errors, and unsafe PR URLs", () => {
    const malicious = makeRealisticSummary({
      shiftId: `shift-<script>alert(1)</script>`,
      items: [
        {
          status: SHIFT_RUN_STATUSES.done,
          workItemId: `" onclick="alert(1)`,
          branchName: `<img src=x onerror=alert(1)>`,
          prUrl: "javascript:alert(1)",
          prNumber: 99,
          qualityGateStatus: "OK",
        },
        {
          status: SHIFT_RUN_STATUSES.failed,
          workItemId: "fail-xss",
          errorCode: `"><script>evil()</script>`,
          error: `<script>alert("xss")</script>`,
        },
      ],
    });

    const html = renderMorningReportHtml({ summary: malicious, events: [] });
    assert.doesNotMatch(html, /<script>/i);
    assert.doesNotMatch(html, /<img\s+src=x/i);
    assert.doesNotMatch(html, /href="javascript:/i);
    assert.doesNotMatch(html, /" onclick="alert\(1\)/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it("writes reports atomically, lists summaries newest-first, and loads latest/specific shifts with events", async (t) => {
    const runsDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-report-io-"));
    t.after(async () => {
      await rm(runsDir, { recursive: true, force: true });
    });

    const older = makeRealisticSummary({
      shiftId: "shift-old",
      startedAt: "2026-12-17T22:00:00.000Z",
      endedAt: "2026-12-17T23:00:00.000Z",
    });
    const newer = makeRealisticSummary({
      shiftId: "shift-new",
      startedAt: "2026-12-18T02:00:00.000Z",
      endedAt: "2026-12-18T03:00:00.000Z",
    });

    const eventLog = new ShiftEventLog({ runsDir, shiftId: newer.shiftId });
    await eventLog.append({
      type: SHIFT_EVENT_TYPES.shiftStarted,
      message: "New shift started.",
    });
    newer.eventLogPath = eventLog.filePath;

    await atomicWriteJson(
      path.join(runsDir, "shifts", `${sanitizeThreadId(older.shiftId)}.json`),
      older,
    );
    await atomicWriteJson(
      path.join(runsDir, "shifts", `${sanitizeThreadId(newer.shiftId)}.json`),
      newer,
    );

    const listed = await listShiftSummaries(runsDir);
    assert.deepEqual(
      listed.map((e) => e.shiftId),
      ["shift-new", "shift-old"],
    );

    const loadedLatest = await loadShiftSummary(runsDir, "latest");
    assert.equal(loadedLatest.summary.shiftId, "shift-new");
    assert.equal(loadedLatest.events.length, 1);

    const loadedOld = await loadShiftSummary(runsDir, "shift-old");
    assert.equal(loadedOld.summary.shiftId, "shift-old");
    assert.equal(loadedOld.events.length, 0);

    const paths = await writeMorningReport({
      runsDir,
      summary: loadedLatest.summary,
      events: loadedLatest.events,
    });
    assert.match(await readFile(paths.htmlPath, "utf8"), /shift-new/);
    assert.match(await readFile(paths.markdownPath, "utf8"), /shift-new/);

    await assert.rejects(
      () => loadShiftSummary(runsDir, "does-not-exist"),
      /was not found/,
    );
  });

  it("renders per-source pills and source summary for mixed sonar/check/flaky/docs items safely", () => {
    const mixed = makeRealisticSummary({
      items: [
        {
          status: SHIFT_RUN_STATUSES.done,
          source: "sonar",
          workItemId: "item-sonar",
          branchName: "thirdshift/sonar/s123-1",
          commitSha: "aaaa1111",
          qualityGateStatus: "OK",
        },
        {
          status: SHIFT_RUN_STATUSES.done,
          source: "check",
          workItemId: "item-check",
          branchName: "thirdshift/check/ts2345-2",
          commitSha: "bbbb2222",
        },
        {
          status: SHIFT_RUN_STATUSES.skipped,
          source: "flaky",
          workItemId: "item-flaky",
          branchName: "thirdshift/flaky/flaky-test-3",
          skipReason: "no_changes",
        },
        {
          status: SHIFT_RUN_STATUSES.failed,
          source: "docs",
          workItemId: "item-docs",
          branchName: "thirdshift/docs/docs-broken-link-4",
          error: "Broken link still present",
        },
      ],
    });

    const html = renderMorningReportHtml({ summary: mixed, events: [] });
    const md = renderMorningReportMarkdown({ summary: mixed, events: [] });

    assert.match(html, /pill-source-sonar/);
    assert.match(html, /pill-source-check/);
    assert.match(html, /pill-source-flaky/);
    assert.match(html, /pill-source-docs/);
    assert.match(html, /sonar: 1/);
    assert.match(html, /docs: 1/);
    assert.doesNotMatch(html, /<script/i);

    assert.match(md, /\*\*Sources:\*\* `check`: 1, `docs`: 1, `flaky`: 1, `sonar`: 1/);
    assert.match(md, /\[`sonar`\] \*\*`item-sonar`\*\*/);
    assert.match(md, /\[`docs`\] \*\*`item-docs`\*\*/);
  });
});
