import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { sanitizeThreadId } from "../engine/checkpoint-saver.ts";
import type { ShiftSummary } from "../engine/shift-daemon.ts";
import { SHIFT_RUN_STATUSES, type ShiftRunOneResult } from "../engine/shift-runner.ts";
import { atomicWriteFile, readJsonSafe } from "../utils/atomic-fs.ts";
import { readShiftEvents, type ShiftEvent } from "./event-log.ts";

export interface MorningReportInput {
  summary: ShiftSummary;
  events?: ShiftEvent[];
}

export interface GeneratedReportPaths {
  htmlPath: string;
  markdownPath: string;
}

export interface WriteMorningReportOptions {
  runsDir: string;
  summary: ShiftSummary;
  events?: ShiftEvent[];
  outDir?: string;
}

export interface ShiftSummaryListEntry {
  shiftId: string;
  summaryPath: string;
  startedAt: string;
  stopReason: string;
}

export interface LoadedShiftSummary {
  summary: ShiftSummary;
  summaryPath: string;
  events: ShiftEvent[];
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeHttpUrl(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function formatDurationHuman(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1000) {
    return `${safeMs}ms`;
  }
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function formatQualityGate(status: string | undefined): string {
  if (status === undefined) {
    return "not checked";
  }
  if (status === "NONE") {
    return "NONE (unconfigured)";
  }
  return status;
}

function formatCostLabel(totalCostUsd: number, unknownCostItems: number): string {
  const base = `$${totalCostUsd.toFixed(4)}`;
  if (unknownCostItems > 0) {
    return `${base} (+${unknownCostItems} item${unknownCostItems === 1 ? "" : "s"} with unknown cost)`;
  }
  return base;
}

const KNOWN_BRANCH_SOURCES = new Set<string>([
  "sonar",
  "check",
  "flaky",
  "flake",
  "docs",
  "manual",
]);

function resolveItemSource(item: ShiftRunOneResult): string | undefined {
  if (typeof item.source === "string" && item.source.trim().length > 0) {
    return item.source.trim();
  }
  if (typeof item.branchName === "string" && item.branchName.startsWith("thirdshift/")) {
    const rest = item.branchName.slice("thirdshift/".length);
    const slashIdx = rest.indexOf("/");
    const candidate = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).trim().toLowerCase();
    if (KNOWN_BRANCH_SOURCES.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function summarizeItemSources(items: readonly ShiftRunOneResult[]): Array<{ source: string; count: number }> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const source = resolveItemSource(item);
    if (source !== undefined) {
      counts.set(source, (counts.get(source) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => a.source.localeCompare(b.source));
}

function getSourcePillClass(source: string): string {
  const normalized = source.toLowerCase();
  if (normalized === "sonar") return "pill pill-source-sonar";
  if (normalized === "check") return "pill pill-source-check";
  if (normalized === "flaky" || normalized === "flake") return "pill pill-source-flaky";
  if (normalized === "docs") return "pill pill-source-docs";
  return "pill pill-neutral";
}

function renderSourceBadgeHtml(item: ShiftRunOneResult): string {
  const source = resolveItemSource(item);
  if (source === undefined) {
    return "";
  }
  return `<span class="${getSourcePillClass(source)}">${escapeHtml(source)}</span>`;
}

function groupItems(items: readonly ShiftRunOneResult[]): {
  shipped: ShiftRunOneResult[];
  skipped: ShiftRunOneResult[];
  failed: ShiftRunOneResult[];
} {
  const shipped: ShiftRunOneResult[] = [];
  const skipped: ShiftRunOneResult[] = [];
  const failed: ShiftRunOneResult[] = [];

  for (const item of items) {
    if (item.status === SHIFT_RUN_STATUSES.done) {
      shipped.push(item);
    } else if (item.status === SHIFT_RUN_STATUSES.skipped) {
      skipped.push(item);
    } else if (item.status === SHIFT_RUN_STATUSES.failed) {
      failed.push(item);
    }
  }

  return { shipped, skipped, failed };
}

export function renderMorningReportMarkdown(input: MorningReportInput): string {
  const { summary, events = [] } = input;
  const { shipped, skipped, failed } = groupItems(summary.items);
  const sourceCounts = summarizeItemSources(summary.items);

  const lines: string[] = [
    `# ThirdShift Morning Handover — \`${summary.shiftId}\``,
    "",
    "## Overview",
    `- **Stop Reason:** \`${summary.stopReason}\``,
    `- **Repository:** \`${summary.repoPath}\` (base: \`${summary.baseBranch}\`, mode: \`${summary.mode}\`)`,
    `- **Window:** ${summary.startedAt} -> ${summary.endedAt} (${formatDurationHuman(summary.durationMs)})`,
    `- **Outcomes:** ${summary.succeeded} succeeded, ${summary.skipped} skipped, ${summary.failed} failed (${summary.resumed} resumed, ${summary.itemsAttempted} attempted)`,
    `- **Spend:** ${formatCostLabel(summary.totalCostUsd, summary.unknownCostItems)}`,
  ];

  if (sourceCounts.length > 0) {
    lines.push(
      `- **Sources:** ${sourceCounts.map((entry) => `\`${entry.source}\`: ${entry.count}`).join(", ")}`,
    );
  }

  if (summary.scanStats !== undefined) {
    lines.push(
      `- **Discovery Scan:** discovered ${summary.scanStats.discovered}, added ${summary.scanStats.added}, deduplicated ${summary.scanStats.deduplicated}`,
    );
  }

  lines.push("", "## Opened PRs & Local Commits");
  if (shipped.length === 0) {
    lines.push("_No items shipped during this shift._");
  } else {
    for (const item of shipped) {
      const safeUrl = sanitizeHttpUrl(item.prUrl);
      const source = resolveItemSource(item);
      const sourceTag = source ? `[\`${source}\`] ` : "";
      const delivery =
        safeUrl !== null
          ? `[PR #${item.prNumber ?? ""}](${safeUrl})`
          : `local branch \`${item.branchName ?? "unknown"}\`${item.commitSha ? ` @ \`${item.commitSha.slice(0, 8)}\`` : ""}`;
      const costText =
        item.workerCostUsd !== undefined ? `$${item.workerCostUsd.toFixed(4)}` : "unknown cost";
      lines.push(
        `- ${sourceTag}**\`${item.workItemId ?? "unknown"}\`** — ${delivery} · QG: \`${formatQualityGate(item.qualityGateStatus)}\` · ${costText}`,
      );
    }
  }

  lines.push("", "## Skipped Items");
  if (skipped.length === 0) {
    lines.push("_No items skipped._");
  } else {
    for (const item of skipped) {
      const source = resolveItemSource(item);
      const sourceTag = source ? `[\`${source}\`] ` : "";
      lines.push(
        `- ${sourceTag}**\`${item.workItemId ?? "unknown"}\`** — reason: \`${item.skipReason ?? "unspecified"}\` (branch: \`${item.branchName ?? "n/a"}\`)`,
      );
    }
  }

  lines.push("", "## Failed Items");
  if (failed.length === 0) {
    lines.push("_No failed items._");
  } else {
    for (const item of failed) {
      const source = resolveItemSource(item);
      const sourceTag = source ? `[\`${source}\`] ` : "";
      const codePart = item.errorCode ? `[\`${item.errorCode}\`] ` : "";
      const errorLine = (item.error ?? "Unknown error").replace(/\r?\n/g, " ").slice(0, 240);
      lines.push(`- ${sourceTag}**\`${item.workItemId ?? "unknown"}\`** — ${codePart}${errorLine}`);
    }
  }

  lines.push("", "## Event Timeline");
  if (events.length === 0) {
    lines.push("_No lifecycle events recorded._");
  } else {
    for (const evt of events) {
      const itemRef = evt.workItemId ? ` (\`${evt.workItemId}\`)` : "";
      lines.push(`- \`${evt.ts}\` **\`${evt.type}\`**${itemRef} — ${evt.message}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function renderShippedItemHtml(item: ShiftRunOneResult): string {
  const safeUrl = sanitizeHttpUrl(item.prUrl);
  const prMarkup =
    safeUrl !== null
      ? `<a class="link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">Draft PR #${escapeHtml(String(item.prNumber ?? ""))}</a>`
      : `<span class="muted">Local commit only</span>`;
  const branchText = item.branchName ? `<code>${escapeHtml(item.branchName)}</code>` : `<span class="muted">n/a</span>`;
  const shaText = item.commitSha ? `<code>${escapeHtml(item.commitSha.slice(0, 8))}</code>` : `<span class="muted">n/a</span>`;
  const qgText = formatQualityGate(item.qualityGateStatus);
  const qgClass =
    item.qualityGateStatus === "OK"
      ? "pill pill-ok"
      : item.qualityGateStatus === "ERROR"
        ? "pill pill-fail"
        : "pill pill-neutral";
  const costText =
    item.workerCostUsd !== undefined ? `$${item.workerCostUsd.toFixed(4)}` : "unknown";

  return `<article class="item-card">
  <div class="item-head">
    <span class="mono item-id">${escapeHtml(item.workItemId ?? "unknown")}</span>
    ${renderSourceBadgeHtml(item)}
    <span class="pill pill-ok">done</span>
    ${item.resumed ? '<span class="pill pill-neutral">resumed</span>' : ""}
  </div>
  <div class="item-meta">
    <span>Delivery: ${prMarkup}</span>
    <span>Branch: ${branchText}</span>
    <span>Commit: ${shaText}</span>
    <span>Quality Gate: <span class="${qgClass}">${escapeHtml(qgText)}</span></span>
    <span>Cost: <code>${escapeHtml(costText)}</code></span>
  </div>
</article>`;
}

function renderSkippedItemHtml(item: ShiftRunOneResult): string {
  return `<article class="item-card">
  <div class="item-head">
    <span class="mono item-id">${escapeHtml(item.workItemId ?? "unknown")}</span>
    ${renderSourceBadgeHtml(item)}
    <span class="pill pill-skip">skipped</span>
  </div>
  <div class="item-meta">
    <span>Reason: <code>${escapeHtml(item.skipReason ?? "unspecified")}</code></span>
    ${item.branchName ? `<span>Branch: <code>${escapeHtml(item.branchName)}</code></span>` : ""}
  </div>
</article>`;
}

function renderFailedItemHtml(item: ShiftRunOneResult): string {
  const codeBadge = item.errorCode
    ? `<span class="pill pill-neutral">${escapeHtml(item.errorCode)}</span>`
    : "";
  const errorText = item.error ?? "Unknown error";

  return `<article class="item-card">
  <div class="item-head">
    <span class="mono item-id">${escapeHtml(item.workItemId ?? "unknown")}</span>
    ${renderSourceBadgeHtml(item)}
    <span class="pill pill-fail">failed</span>
    ${codeBadge}
  </div>
  <details class="error-details">
    <summary>Inspect failure details</summary>
    <pre class="error-pre">${escapeHtml(errorText)}</pre>
  </details>
</article>`;
}

function renderEventsHtml(events: readonly ShiftEvent[]): string {
  if (events.length === 0) {
    return `<p class="empty">No lifecycle events recorded.</p>`;
  }

  const rows = events
    .map(
      (evt) => `<tr>
  <td class="mono nowrap">${escapeHtml(evt.ts)}</td>
  <td><code>${escapeHtml(evt.type)}</code></td>
  <td class="mono">${escapeHtml(evt.workItemId ?? "—")}</td>
  <td>${escapeHtml(evt.message)}</td>
</tr>`,
    )
    .join("\n");

  return `<details class="timeline-box" open>
  <summary>Event Timeline (${events.length} event${events.length === 1 ? "" : "s"})</summary>
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Timestamp</th>
          <th>Event</th>
          <th>Work Item</th>
          <th>Message</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
  </div>
</details>`;
}

const REPORT_CSS = `
:root {
  --bg: #0d0f12;
  --surface: #15181e;
  --surface-2: #1c2028;
  --border: #262b36;
  --text: #e6eaf2;
  --muted: #9aa4b2;
  --ok-bg: rgba(34, 197, 94, 0.14);
  --ok-fg: #86efac;
  --skip-bg: rgba(245, 158, 11, 0.14);
  --skip-fg: #fcd34d;
  --fail-bg: rgba(244, 63, 94, 0.14);
  --fail-fg: #fda4af;
  --neutral-bg: rgba(148, 163, 184, 0.14);
  --neutral-fg: #cbd5e1;
  --accent: #7dd3fc;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 2rem 1.25rem 3.5rem;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  line-height: 1.55;
}
main { max-width: 960px; margin: 0 auto; }
header { margin-bottom: 1.5rem; border-bottom: 1px solid var(--border); padding-bottom: 1rem; }
h1 { margin: 0 0 0.4rem; font-size: 1.45rem; font-weight: 600; letter-spacing: -0.01em; }
h2 { margin: 2rem 0 0.75rem; font-size: 1.05rem; font-weight: 600; color: var(--text); }
.subtitle { margin: 0; color: var(--muted); font-size: 0.9rem; }
nav { display: flex; gap: 1rem; flex-wrap: wrap; margin-top: 0.85rem; font-size: 0.85rem; }
nav a, .link { color: var(--accent); text-decoration: none; }
nav a:hover, .link:hover { text-decoration: underline; }
code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.86em; }
code { background: var(--surface-2); padding: 0.12rem 0.35rem; border-radius: 4px; border: 1px solid var(--border); }
.kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(195px, 1fr)); gap: 0.75rem; margin: 1.25rem 0 1.5rem; }
.kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 1rem; }
.kpi-label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin-bottom: 0.35rem; }
.kpi-value { font-size: 1.1rem; font-weight: 600; word-break: break-word; }
.kpi-sub { font-size: 0.8rem; color: var(--muted); margin-top: 0.25rem; }
.item-list { display: flex; flex-direction: column; gap: 0.65rem; }
.item-card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 1rem; }
.item-head { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.45rem; }
.item-id { font-weight: 600; }
.item-meta { display: flex; gap: 0.9rem; flex-wrap: wrap; font-size: 0.86rem; color: var(--muted); }
.pill { display: inline-block; padding: 0.12rem 0.5rem; border-radius: 999px; font-size: 0.74rem; font-weight: 600; }
.pill-ok { background: var(--ok-bg); color: var(--ok-fg); }
.pill-skip { background: var(--skip-bg); color: var(--skip-fg); }
.pill-fail { background: var(--fail-bg); color: var(--fail-fg); }
.pill-neutral { background: var(--neutral-bg); color: var(--neutral-fg); }
.pill-source-sonar { background: rgba(56, 189, 248, 0.14); color: #7dd3fc; }
.pill-source-check { background: rgba(167, 139, 250, 0.15); color: #c4b5fd; }
.pill-source-flaky { background: rgba(251, 191, 36, 0.15); color: #fde68a; }
.pill-source-docs { background: rgba(45, 212, 191, 0.15); color: #5eead4; }
.source-strip { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; margin: -0.5rem 0 1.25rem; font-size: 0.84rem; color: var(--muted); }
.muted, .empty { color: var(--muted); font-size: 0.9rem; }
.error-details, .timeline-box { margin-top: 0.4rem; }
.error-details summary, .timeline-box summary { cursor: pointer; color: var(--muted); font-size: 0.86rem; }
.error-pre { margin: 0.5rem 0 0; padding: 0.75rem; background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; overflow-x: auto; font-size: 0.82rem; color: var(--fail-fg); white-space: pre-wrap; word-break: break-word; }
.table-wrap { overflow-x: auto; margin-top: 0.65rem; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
th, td { text-align: left; padding: 0.55rem 0.75rem; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; background: var(--surface-2); }
tr:last-child td { border-bottom: none; }
.nowrap { white-space: nowrap; }
`;

export function renderMorningReportHtml(input: MorningReportInput): string {
  const { summary, events = [] } = input;
  const { shipped, skipped, failed } = groupItems(summary.items);
  const sourceCounts = summarizeItemSources(summary.items);

  const sourceStripHtml =
    sourceCounts.length > 0
      ? `<div class="source-strip" aria-label="Items by source"><span>Sources:</span>${sourceCounts
          .map(
            (entry) =>
              `<span class="${getSourcePillClass(entry.source)}">${escapeHtml(entry.source)}: ${escapeHtml(String(entry.count))}</span>`,
          )
          .join("")}</div>`
      : "";

  const unknownBadge =
    summary.unknownCostItems > 0
      ? `<span class="pill pill-neutral">+${escapeHtml(String(summary.unknownCostItems))} unknown</span>`
      : "";

  const scanSubtitle =
    summary.scanStats !== undefined
      ? ` · Scan: +${summary.scanStats.added} new / ${summary.scanStats.deduplicated} dup`
      : "";

  const shippedSection =
    shipped.length > 0
      ? `<div class="item-list">${shipped.map(renderShippedItemHtml).join("\n")}</div>`
      : `<p class="empty">No items shipped during this shift.</p>`;

  const skippedSection =
    skipped.length > 0
      ? `<div class="item-list">${skipped.map(renderSkippedItemHtml).join("\n")}</div>`
      : `<p class="empty">No items skipped.</p>`;

  const failedSection =
    failed.length > 0
      ? `<div class="item-list">${failed.map(renderFailedItemHtml).join("\n")}</div>`
      : `<p class="empty">No failed items.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ThirdShift Morning Handover — ${escapeHtml(summary.shiftId)}</title>
  <style>${REPORT_CSS}</style>
</head>
<body>
  <main>
    <header>
      <h1>ThirdShift Morning Handover</h1>
      <p class="subtitle">
        Shift <code>${escapeHtml(summary.shiftId)}</code> · Repo <code>${escapeHtml(summary.repoPath)}</code> · Base <code>${escapeHtml(summary.baseBranch)}</code> · Mode <code>${escapeHtml(summary.mode)}</code>${escapeHtml(scanSubtitle)}
      </p>
      <nav aria-label="Report sections">
        <a href="#shipped">Shipped (${shipped.length})</a>
        <a href="#skipped">Skipped (${skipped.length})</a>
        <a href="#failed">Failed (${failed.length})</a>
        <a href="#timeline">Timeline (${events.length})</a>
      </nav>
    </header>

    <section class="kpi-grid" aria-label="Shift summary metrics">
      <div class="kpi">
        <div class="kpi-label">Stop Reason</div>
        <div class="kpi-value mono">${escapeHtml(summary.stopReason)}</div>
        <div class="kpi-sub">${escapeHtml(summary.startedAt)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Items</div>
        <div class="kpi-value">${summary.succeeded} done · ${summary.skipped} skipped · ${summary.failed} failed</div>
        <div class="kpi-sub">${summary.itemsAttempted} attempted · ${summary.resumed} resumed</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Duration</div>
        <div class="kpi-value">${escapeHtml(formatDurationHuman(summary.durationMs))}</div>
        <div class="kpi-sub">Ended ${escapeHtml(summary.endedAt)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Worker Spend</div>
        <div class="kpi-value">$${escapeHtml(summary.totalCostUsd.toFixed(4))} ${unknownBadge}</div>
        <div class="kpi-sub">${summary.unknownCostItems > 0 ? "Includes items without reported cost" : "All item costs reported"}</div>
      </div>
    </section>
    ${sourceStripHtml}

    <section id="shipped">
      <h2>Opened PRs &amp; Local Commits (${shipped.length})</h2>
      ${shippedSection}
    </section>

    <section id="skipped">
      <h2>Skipped Items (${skipped.length})</h2>
      ${skippedSection}
    </section>

    <section id="failed">
      <h2>Failed Items (${failed.length})</h2>
      ${failedSection}
    </section>

    <section id="timeline">
      <h2>Lifecycle Event Timeline</h2>
      ${renderEventsHtml(events)}
    </section>
  </main>
</body>
</html>
`;
}

export async function writeMorningReport(
  options: WriteMorningReportOptions,
): Promise<GeneratedReportPaths> {
  const outDir = path.resolve(options.outDir ?? path.join(path.resolve(options.runsDir), "reports"));
  const safeId = sanitizeThreadId(options.summary.shiftId);
  const htmlPath = path.join(outDir, `${safeId}.html`);
  const markdownPath = path.join(outDir, `${safeId}.md`);

  const reportInput: MorningReportInput = {
    summary: options.summary,
    events: options.events,
  };

  await Promise.all([
    atomicWriteFile(htmlPath, renderMorningReportHtml(reportInput)),
    atomicWriteFile(markdownPath, renderMorningReportMarkdown(reportInput)),
  ]);

  return { htmlPath, markdownPath };
}

function isShiftSummaryShape(raw: unknown): raw is ShiftSummary {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  const candidate = raw as Partial<ShiftSummary>;
  return (
    typeof candidate.shiftId === "string" &&
    typeof candidate.startedAt === "string" &&
    typeof candidate.endedAt === "string" &&
    typeof candidate.stopReason === "string" &&
    Array.isArray(candidate.items)
  );
}

export async function listShiftSummaries(runsDir: string): Promise<ShiftSummaryListEntry[]> {
  const shiftsDir = path.join(path.resolve(runsDir), "shifts");
  let entries: string[];
  try {
    entries = await readdir(shiftsDir);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }

  const loaded: Array<ShiftSummaryListEntry & { mtimeMs: number }> = [];
  for (const fileName of entries) {
    if (!fileName.endsWith(".json")) {
      continue;
    }
    const fullPath = path.join(shiftsDir, fileName);
    const parsed = await readJsonSafe<unknown>(fullPath, null);
    if (isShiftSummaryShape(parsed)) {
      const info = await stat(fullPath);
      loaded.push({
        shiftId: parsed.shiftId,
        summaryPath: fullPath,
        startedAt: parsed.startedAt,
        stopReason: parsed.stopReason,
        mtimeMs: info.mtimeMs,
      });
    }
  }

  loaded.sort((a, b) => {
    const timeDiff = Date.parse(b.startedAt) - Date.parse(a.startedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    const isoDiff = b.startedAt.localeCompare(a.startedAt);
    if (isoDiff !== 0) {
      return isoDiff;
    }
    return b.mtimeMs - a.mtimeMs;
  });

  return loaded.map(({ shiftId, summaryPath, startedAt, stopReason }) => ({
    shiftId,
    summaryPath,
    startedAt,
    stopReason,
  }));
}

export async function loadShiftSummary(
  runsDir: string,
  shiftIdOrLatest: string,
): Promise<LoadedShiftSummary> {
  const resolvedRunsDir = path.resolve(runsDir);
  const query = shiftIdOrLatest.trim();
  let summaryPath: string | null = null;

  if (query.length === 0 || query === "latest") {
    const list = await listShiftSummaries(resolvedRunsDir);
    if (list.length === 0) {
      throw new Error(`No shift summaries found in "${path.join(resolvedRunsDir, "shifts")}".`);
    }
    summaryPath = list[0].summaryPath;
  } else {
    const directPath = path.join(resolvedRunsDir, "shifts", `${sanitizeThreadId(query)}.json`);
    const directParsed = await readJsonSafe<unknown>(directPath, null);
    if (isShiftSummaryShape(directParsed)) {
      summaryPath = directPath;
    } else {
      const list = await listShiftSummaries(resolvedRunsDir);
      const match = list.find((entry) => entry.shiftId === query);
      if (match !== undefined) {
        summaryPath = match.summaryPath;
      }
    }
  }

  if (summaryPath === null) {
    throw new Error(`Shift summary "${shiftIdOrLatest}" was not found in "${resolvedRunsDir}".`);
  }

  const raw = await readJsonSafe<unknown>(summaryPath, null);
  if (!isShiftSummaryShape(raw)) {
    throw new Error(`Invalid shift summary schema in "${summaryPath}".`);
  }

  const eventLogPath =
    raw.eventLogPath ??
    path.join(resolvedRunsDir, "events", `${sanitizeThreadId(raw.shiftId)}.jsonl`);
  const events = await readShiftEvents(eventLogPath);

  return {
    summary: raw,
    summaryPath,
    events,
  };
}
