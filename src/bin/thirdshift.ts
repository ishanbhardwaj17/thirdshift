#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { GitHubPrAdapter } from "../adapters/github-pr.ts";
import { SonarApiError, SonarClient } from "../adapters/sonar-client.ts";
import {
  INIT_SCOUT_CHOICES,
  runInitWizard,
  type InitScoutChoice,
} from "../cli/init-wizard.ts";
import { ConfigError, loadConfig, type ConfigOverrides } from "../config/load-config.ts";
import { CheckpointError, CheckpointSaver, sanitizeThreadId } from "../engine/checkpoint-saver.ts";
import { LockError } from "../engine/process-lock.ts";
import {
  SHIFT_STOP_REASONS,
  parseDurationMs,
  runShift,
  type ShiftDaemonOptions,
} from "../engine/shift-daemon.ts";
import {
  SHIFT_RUN_STATUSES,
  runOneShiftItem,
  type ShiftRunnerOptions,
} from "../engine/shift-runner.ts";
import { resumeShiftWorkflow, runShiftWorkflow } from "../engine/workflow.ts";
import {
  listShiftSummaries,
  loadShiftSummary,
  renderMorningReportHtml,
  renderMorningReportMarkdown,
  writeMorningReport,
} from "../reporting/morning-report.ts";
import {
  CompositeScout,
  type CompositeScoutEntry,
  type CompositeScoutReport,
} from "../scouts/composite-scout.ts";
import { DocsDriftScout } from "../scouts/docs-drift-scout.ts";
import {
  FLAKY_PRESETS,
  FlakyTestScout,
  type FlakyPreset,
} from "../scouts/flaky-test-scout.ts";
import {
  CHECK_PRESETS,
  LocalCheckScout,
  type CheckPreset,
} from "../scouts/local-check-scout.ts";
import type { Scout } from "../scouts/scout.ts";
import { SonarScout } from "../scouts/sonar-scout.ts";
import { IdempotencyLedger } from "../state/ledger.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  createWorkItem,
  type NewWorkItemInput,
} from "../state/work-item.ts";
import { WorkQueue } from "../state/work-queue.ts";
import { atomicWriteFile } from "../utils/atomic-fs.ts";

function loadCliVersion(): string {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    return "0.2.0";
  }
  return "0.2.0";
}

const CLI_VERSION = loadCliVersion();
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;

const HELP_TEXT = `thirdshift v${CLI_VERSION} — Autonomous overnight repository maintenance crew

Usage:
  thirdshift <command> [options]

Commands:
  init              Initialize thirdshift.config.json and .env.example in a workspace
  doctor            Validate Node.js version, configuration, and writable state directory
  dry-run           Run the stubbed crash-safe workflow end-to-end without API credentials
  resume <id>       Resume a saved workflow checkpoint by thread ID
  scan              Scan SonarQube Cloud, local checks, flaky tests, or docs drift (read-only by default)
  status            Inspect queue stats, ledger stats, saved checkpoints, and in-progress items
  run-one           Claim and execute one queued maintenance item end-to-end
  shift             Run the autonomous multi-item overnight shift daemon with PID locking & budgets
  report [<id>]     Generate a Morning Handover Report (HTML/Markdown) from a saved shift

Options:
  --dir <path>                      Target directory for init (default: current working directory)
  --yes                             Non-interactive mode for init (use flags + auto-detected defaults)
  --force                           Overwrite existing config/.env.example files during init
  --no-env-example                  Skip creating .env.example during init
  --dry-run                         Allow missing API credentials during doctor validation
  --thread-id <id>                  Thread ID for dry-run (default: demo-<timestamp>)
  --repo <path>                     Target repository path for scan / run-one / shift
  --project-key <key>               SonarQube project key (defaults to TARGET_SONAR_PROJECT_KEY)
  --base <branch>                   Base branch override for init / run-one / shift
  --branch <name>                   Optional branch name for scan
  --scout <spec>                    Scout spec for init/scan/shift: sonar, local-check, flaky, docs, all, or comma list (default: sonar)
  --check-preset <preset>           Local check preset: auto, tsc, pytest, custom (default: auto)
  --check-cmd <bin>                 Executable for local-check custom preset or override
  --check-arg <arg>                 Argument for local-check command (repeatable)
  --flaky-runs <n>                  Repeated test runs for flaky scout (2-50, default: 5)
  --flaky-preset <preset>           Flaky scout preset: auto, node-test, pytest, custom (default: auto)
  --flaky-cmd <bin>                 Executable for flaky scout custom preset or override
  --flaky-arg <arg>                 Argument for flaky scout command (repeatable)
  --docs-path <path>                Explicit doc file/directory for docs drift scout (repeatable)
  --docs-help-cmd <bin>             Optional command to capture --help output for CLI flag drift
  --docs-help-arg <arg>             Argument for --docs-help-cmd (repeatable)
  --docs-cli-name <name>            CLI binary name to match in docs when --docs-help-cmd is set
  --verify-runs <n>                 Consecutive post-fix stability runs for run-one / shift (0-50)
  --enqueue                         Persist discovered scan issues into the local work queue
  --scan                            Run initial discovery scan before starting a shift
  --duration <dur>                  Shift time budget (e.g., 90s, 30m, 2h, 1h30m, 8h)
  --max-items <n>                   Maximum work items to process during a shift
  --max-cost-usd <usd>              Maximum cumulative worker spend in USD during a shift
  --max-consecutive-failures <n>    Circuit breaker for consecutive item failures (default: 3)
  --worker-timeout-ms <ms>          Worker timeout in milliseconds for run-one / shift
  --provider-profile <profile>      Tirion Build provider profile override
  --effort <level>                  Tirion reasoning effort override for init / run-one / shift
  --model <name>                    Tirion base model override for init / run-one / shift
  --no-push                         Commit locally on the work branch without pushing or creating a PR
  --no-pr                           Push branch without creating a pull request
  --no-report                       Skip automatic morning report generation after a shift
  --latest                          Target the most recent shift when running report
  --out-dir <dir>                   Output directory override for generated reports
  --format <html|md|both>           Report format for thirdshift report (default: both)
  --require-quality-gate            Fail verification if SonarQube Quality Gate status is ERROR
  --resume <thread-id>              Resume an interrupted run-one checkpoint
  --state-dir <dir>                 Override state directory path
  --runs-dir <dir>                  Override runs directory path
  -v, --version                     Print CLI version
  -h, --help                        Show this help message
`;

function isNodeVersionSupported(versionString: string): boolean {
  const parts = versionString.split(".").map((part) => Number.parseInt(part, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;

  if (major > MIN_NODE_MAJOR) {
    return true;
  }
  return major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR;
}

function getFlagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1 || index + 1 >= argv.length) {
    return undefined;
  }
  const value = argv[index + 1];
  return value.startsWith("--") ? undefined : value;
}

function getRepeatedFlagValues(argv: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === flag) {
      values.push(argv[i + 1]);
      i += 1;
    }
  }
  return values;
}

type SingleScoutKind = "sonar" | "local-check" | "flaky" | "docs";

interface ParsedScoutFlags {
  rawSpec: string;
  isAll: boolean;
  scoutKinds: SingleScoutKind[];
  checkPreset: CheckPreset;
  checkCmd?: string;
  checkArgs?: string[];
  flakyPreset: FlakyPreset;
  flakyRuns: number;
  flakyCmd?: string;
  flakyArgs?: string[];
  docsPaths?: string[];
  docsHelpCmd?: string;
  docsHelpArgs?: string[];
  docsCliName?: string;
}

const VALID_SINGLE_SCOUTS = new Set<string>(["sonar", "local-check", "flaky", "docs"]);
const VALID_INIT_SCOUTS = new Set<string>(INIT_SCOUT_CHOICES);
const VALID_CHECK_PRESETS = new Set<string>(Object.values(CHECK_PRESETS));
const VALID_FLAKY_PRESETS = new Set<string>(Object.values(FLAKY_PRESETS));
const PASSTHROUGH_ARG_FLAGS = new Set<string>([
  "--check-arg",
  "--flaky-arg",
  "--docs-help-arg",
]);

function hasTopLevelFlag(argv: string[], targets: readonly string[]): boolean {
  const targetSet = new Set<string>(targets);
  for (let i = 0; i < argv.length; i += 1) {
    if (PASSTHROUGH_ARG_FLAGS.has(argv[i])) {
      i += 1;
      continue;
    }
    if (targetSet.has(argv[i])) {
      return true;
    }
  }
  return false;
}

function parseOptionalBoundedIntFlag(
  argv: string[],
  flag: string,
  min: number,
  max: number,
): number | undefined {
  const raw = getFlagValue(argv, flag);
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (trimmed.length === 0 || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ConfigError(`Invalid integer for ${flag}: "${raw}". Expected ${min}-${max}.`, flag);
  }
  return parsed;
}

function parseScoutSpec(rawSpec: string): { isAll: boolean; scoutKinds: SingleScoutKind[] } {
  const normalized = rawSpec.trim().toLowerCase();
  if (normalized === "all") {
    return {
      isAll: true,
      scoutKinds: ["sonar", "local-check", "flaky", "docs"],
    };
  }

  const parts = normalized.split(",");
  const kinds: SingleScoutKind[] = [];
  const seen = new Set<string>();

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part.length === 0 || !VALID_SINGLE_SCOUTS.has(part)) {
      throw new ConfigError(
        `Invalid --scout value "${rawSpec}". Expected "sonar", "local-check", "flaky", "docs", "all", or a comma-separated list.`,
        "--scout",
      );
    }
    if (seen.has(part)) {
      throw new ConfigError(
        `Duplicate scout "${part}" in --scout "${rawSpec}".`,
        "--scout",
      );
    }
    seen.add(part);
    kinds.push(part as SingleScoutKind);
  }

  return { isAll: false, scoutKinds: kinds };
}

function parseScoutFlags(argv: string[]): ParsedScoutFlags {
  const rawScout = (getFlagValue(argv, "--scout") ?? "sonar").trim().toLowerCase();
  const { isAll, scoutKinds } = parseScoutSpec(rawScout);

  const rawPreset = (getFlagValue(argv, "--check-preset") ?? CHECK_PRESETS.auto)
    .trim()
    .toLowerCase();
  if (!VALID_CHECK_PRESETS.has(rawPreset)) {
    throw new ConfigError(
      `Invalid --check-preset value "${rawPreset}". Expected one of: auto, tsc, pytest, custom.`,
      "--check-preset",
    );
  }

  const checkPreset = rawPreset as CheckPreset;
  const checkCmd = getFlagValue(argv, "--check-cmd");
  const repeatedArgs = getRepeatedFlagValues(argv, "--check-arg");

  if (checkPreset === CHECK_PRESETS.custom && (checkCmd === undefined || checkCmd.trim().length === 0)) {
    throw new ConfigError(
      'Option --check-preset custom requires --check-cmd <bin>.',
      "--check-cmd",
    );
  }

  const rawFlakyPreset = (getFlagValue(argv, "--flaky-preset") ?? FLAKY_PRESETS.auto)
    .trim()
    .toLowerCase();
  if (!VALID_FLAKY_PRESETS.has(rawFlakyPreset)) {
    throw new ConfigError(
      `Invalid --flaky-preset value "${rawFlakyPreset}". Expected one of: auto, node-test, pytest, custom.`,
      "--flaky-preset",
    );
  }

  const flakyPreset = rawFlakyPreset as FlakyPreset;
  const flakyRuns = parseOptionalBoundedIntFlag(argv, "--flaky-runs", 2, 50) ?? 5;
  const flakyCmd = getFlagValue(argv, "--flaky-cmd");
  const repeatedFlakyArgs = getRepeatedFlagValues(argv, "--flaky-arg");

  if (flakyPreset === FLAKY_PRESETS.custom && (flakyCmd === undefined || flakyCmd.trim().length === 0)) {
    throw new ConfigError(
      'Option --flaky-preset custom requires --flaky-cmd <bin>.',
      "--flaky-cmd",
    );
  }

  const docsPaths = getRepeatedFlagValues(argv, "--docs-path");
  const docsHelpCmd = getFlagValue(argv, "--docs-help-cmd");
  const docsHelpArgs = getRepeatedFlagValues(argv, "--docs-help-arg");
  const docsCliName = getFlagValue(argv, "--docs-cli-name");

  if (
    docsHelpCmd !== undefined &&
    docsHelpCmd.trim().length > 0 &&
    (docsCliName === undefined || docsCliName.trim().length === 0)
  ) {
    throw new ConfigError(
      "Option --docs-help-cmd requires --docs-cli-name <name>.",
      "--docs-cli-name",
    );
  }

  return {
    rawSpec: rawScout,
    isAll,
    scoutKinds,
    checkPreset,
    checkCmd,
    checkArgs: repeatedArgs.length > 0 ? repeatedArgs : undefined,
    flakyPreset,
    flakyRuns,
    flakyCmd,
    flakyArgs: repeatedFlakyArgs.length > 0 ? repeatedFlakyArgs : undefined,
    docsPaths: docsPaths.length > 0 ? docsPaths : undefined,
    docsHelpCmd,
    docsHelpArgs: docsHelpArgs.length > 0 ? docsHelpArgs : undefined,
    docsCliName,
  };
}

function buildLocalCheckScout(scoutFlags: ParsedScoutFlags): LocalCheckScout {
  return new LocalCheckScout({
    preset: scoutFlags.checkPreset,
    command: scoutFlags.checkCmd,
    args: scoutFlags.checkArgs,
  });
}

function buildFlakyScout(scoutFlags: ParsedScoutFlags): FlakyTestScout {
  return new FlakyTestScout({
    preset: scoutFlags.flakyPreset,
    command: scoutFlags.flakyCmd,
    args: scoutFlags.flakyArgs,
    runs: scoutFlags.flakyRuns,
  });
}

function buildDocsScout(scoutFlags: ParsedScoutFlags): DocsDriftScout {
  return new DocsDriftScout({
    paths: scoutFlags.docsPaths,
    helpCommand: scoutFlags.docsHelpCmd,
    helpArgs: scoutFlags.docsHelpArgs,
    cliName: scoutFlags.docsCliName,
  });
}

function buildCompositeScoutFromFlags(params: {
  scoutFlags: ParsedScoutFlags;
  sonarClient?: SonarClient;
  projectKey: string;
  branch?: string;
}): CompositeScout {
  const { scoutFlags, sonarClient, projectKey, branch } = params;
  const entries: CompositeScoutEntry[] = [];
  const preSkipped: CompositeScoutReport[] = [];

  for (const kind of scoutFlags.scoutKinds) {
    if (kind === "sonar") {
      if (sonarClient !== undefined && projectKey.length > 0) {
        entries.push({
          name: "sonar",
          scout: new SonarScout(sonarClient, { projectKey, branch }),
          optional: scoutFlags.isAll,
        });
      } else if (scoutFlags.isAll) {
        preSkipped.push({
          scoutName: "sonar",
          discovered: 0,
          skippedReason: "SONAR_TOKEN or project key not configured",
        });
      } else {
        throw new ConfigError(
          "Scout \"sonar\" requires SONAR_TOKEN and a project key (--project-key or TARGET_SONAR_PROJECT_KEY).",
          "--scout",
        );
      }
    } else if (kind === "local-check") {
      entries.push({
        name: "local-check",
        scout: buildLocalCheckScout(scoutFlags),
        optional: scoutFlags.isAll,
      });
    } else if (kind === "flaky") {
      entries.push({
        name: "flaky",
        scout: buildFlakyScout(scoutFlags),
        optional: scoutFlags.isAll,
      });
    } else {
      entries.push({
        name: "docs",
        scout: buildDocsScout(scoutFlags),
        optional: false,
      });
    }
  }

  return new CompositeScout(entries, preSkipped);
}

function printScoutBreakdown(reports: readonly CompositeScoutReport[]): void {
  if (reports.length === 0) {
    return;
  }
  console.log("  Scout Breakdown:");
  for (const report of reports) {
    if (report.skippedReason !== undefined) {
      console.log(`    - ${report.scoutName}: skipped (${report.skippedReason})`);
    } else if (report.error !== undefined) {
      console.log(`    - ${report.scoutName}: error (${report.error})`);
    } else {
      console.log(`    - ${report.scoutName}: ${report.discovered} finding(s)`);
    }
  }
}

async function verifyWritableDirectory(dirPath: string): Promise<void> {
  const probePath = path.join(dirPath, `.thirdshift-doctor-probe-${process.pid}.tmp`);
  await atomicWriteFile(probePath, "ok\n");
  await rm(probePath, { force: true });
}

async function runDoctor(argv: string[]): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const runsDirFlag = getFlagValue(argv, "--runs-dir");
  const nodeVersion = process.versions.node;
  const nodeOk = isNodeVersionSupported(nodeVersion);

  console.log(`ThirdShift Doctor (v${CLI_VERSION})`);
  console.log(
    `  [${nodeOk ? "OK" : "FAIL"}] Node.js v${nodeVersion} (requires >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0)`,
  );

  if (!nodeOk) {
    console.error("Node.js version is below the minimum supported version.");
    return 1;
  }

  const overrides: ConfigOverrides = {};
  if (dryRun) {
    overrides.dryRun = true;
  }
  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }
  if (runsDirFlag !== undefined) {
    overrides.runsDir = runsDirFlag;
  }

  let config;
  try {
    config = await loadConfig({ cliOverrides: overrides });
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`  [FAIL] Configuration (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  console.log(`  [OK] Configuration loaded (mode: ${config.dryRun ? "dry-run" : "live"})`);
  console.log(`       targetRepoPath: ${config.targetRepoPath}`);
  console.log(`       stateDir:       ${config.stateDir}`);
  console.log(`       runsDir:        ${config.runsDir}`);
  console.log(`       SONAR_TOKEN:    ${config.sonarToken ? "[set]" : "[not set]"}`);
  console.log(`       GROQ_API_KEY:   ${config.groqApiKey ? "[set]" : "[not set]"}`);

  try {
    await verifyWritableDirectory(config.stateDir);
    console.log(`  [OK] State directory is writable: ${config.stateDir}`);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`  [FAIL] State directory is not writable (${config.stateDir}): ${reason}`);
    return 1;
  }

  console.log("All doctor checks passed.");
  return 0;
}

async function loadDryRunDirectories(argv: string[]): Promise<{ stateDir: string; runsDir: string }> {
  const overrides: ConfigOverrides = { dryRun: true };
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const runsDirFlag = getFlagValue(argv, "--runs-dir");

  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }
  if (runsDirFlag !== undefined) {
    overrides.runsDir = runsDirFlag;
  }

  const config = await loadConfig({ cliOverrides: overrides });
  return { stateDir: config.stateDir, runsDir: config.runsDir };
}

async function runDryRunCommand(argv: string[]): Promise<number> {
  let dirs: { stateDir: string; runsDir: string };
  try {
    dirs = await loadDryRunDirectories(argv);
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  const threadId = getFlagValue(argv, "--thread-id") ?? `demo-${Date.now()}`;
  const workQueue = new WorkQueue(dirs.stateDir);
  await workQueue.load();
  const ledger = new IdempotencyLedger(dirs.stateDir);
  await ledger.load();

  const demoItem = createWorkItem({
    id: `demo-${threadId}`,
    fingerprint: `manual:demo:${threadId}`,
    source: WORK_ITEM_SOURCES.manual,
    type: WORK_ITEM_TYPES.maintainability,
    severity: WORK_ITEM_SEVERITIES.medium,
    title: "Demo crash-safe maintenance item",
    description: "Offline deterministic dry-run workflow verification.",
    filePath: "src/demo.ts",
    line: 1,
  });

  console.log(`ThirdShift Dry-Run (thread: ${threadId})`);
  const result = await runShiftWorkflow(
    { threadId, workItem: demoItem },
    {
      stateDir: dirs.stateDir,
      runsDir: dirs.runsDir,
      workQueue,
      ledger,
      hooks: {
        onStepCompleted: (stepId) => {
          console.log(`  [STEP] completed: ${stepId}`);
        },
      },
    },
  );

  console.log(`  status:     ${result.status}`);
  console.log(`  checkpoint: ${result.checkpointPath}`);
  console.log(`  ledger:     ${JSON.stringify(ledger.getStats())}`);
  console.log(`  queue:      ${JSON.stringify(workQueue.getStats())}`);
  return result.status === "succeeded" ? 0 : 1;
}

async function runResumeCommand(argv: string[]): Promise<number> {
  const threadId = argv[1];
  if (threadId === undefined || threadId.startsWith("--")) {
    console.error("Missing required <thread-id>. Usage: thirdshift resume <thread-id> [--state-dir <dir>] [--runs-dir <dir>]");
    return 1;
  }

  let dirs: { stateDir: string; runsDir: string };
  try {
    dirs = await loadDryRunDirectories(argv);
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  const workQueue = new WorkQueue(dirs.stateDir);
  await workQueue.load();
  const ledger = new IdempotencyLedger(dirs.stateDir);
  await ledger.load();

  console.log(`ThirdShift Resume (thread: ${threadId})`);
  try {
    const result = await resumeShiftWorkflow(threadId, {
      stateDir: dirs.stateDir,
      runsDir: dirs.runsDir,
      workQueue,
      ledger,
      hooks: {
        onStepCompleted: (stepId) => {
          console.log(`  [STEP] completed: ${stepId}`);
        },
      },
    });

    console.log(`  status:     ${result.status}`);
    console.log(`  checkpoint: ${result.checkpointPath}`);
    console.log(`  ledger:     ${JSON.stringify(ledger.getStats())}`);
    console.log(`  queue:      ${JSON.stringify(workQueue.getStats())}`);
    return result.status === "succeeded" ? 0 : 1;
  } catch (error: unknown) {
    if (error instanceof CheckpointError) {
      console.error(`Resume failed (${error.code}): ${error.message}`);
      return 1;
    }
    throw error;
  }
}

function summarizeDiscoveredItems(items: readonly NewWorkItemInput[]): {
  bySeverity: Record<string, number>;
  byType: Record<string, number>;
} {
  const bySeverity: Record<string, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  const byType: Record<string, number> = {
    security: 0,
    reliability: 0,
    maintainability: 0,
  };

  for (const item of items) {
    bySeverity[item.severity] = (bySeverity[item.severity] ?? 0) + 1;
    byType[item.type] = (byType[item.type] ?? 0) + 1;
  }

  return { bySeverity, byType };
}

async function printDiscoveredAndMaybeEnqueue(
  items: readonly NewWorkItemInput[],
  shouldEnqueue: boolean,
  stateDir: string,
): Promise<void> {
  const summary = summarizeDiscoveredItems(items);
  console.log(`  Open Issues:  ${items.length}`);
  console.log(`  By Severity:  ${JSON.stringify(summary.bySeverity)}`);
  console.log(`  By Type:      ${JSON.stringify(summary.byType)}`);

  const topItems = items.slice(0, 10);
  if (topItems.length > 0) {
    console.log(`  Top Findings (showing ${topItems.length} of ${items.length}):`);
    for (const item of topItems) {
      const location =
        item.line !== undefined ? `${item.filePath ?? ""}:${item.line}` : (item.filePath ?? "");
      console.log(`    [${item.severity.toUpperCase()}][${item.type}] ${location} — ${item.title}`);
    }
  }

  if (shouldEnqueue) {
    const queue = new WorkQueue(stateDir);
    await queue.load();
    const batch = await queue.enqueueMany([...items]);
    console.log(
      `  Queue Update: added=${batch.added.length}, deduplicated=${batch.skipped.length}, total=${queue.getStats().total}`,
    );
  } else {
    console.log("  Queue Update: read-only mode (pass --enqueue to persist findings)");
  }
}

async function runScanCommand(argv: string[]): Promise<number> {
  const repoFlag = getFlagValue(argv, "--repo");
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const projectKeyFlag = getFlagValue(argv, "--project-key");
  const branchFlag = getFlagValue(argv, "--branch");
  const shouldEnqueue = argv.includes("--enqueue");

  const overrides: ConfigOverrides = { dryRun: true };
  if (repoFlag !== undefined) {
    overrides.targetRepoPath = repoFlag;
  }
  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }

  let config;
  let scoutFlags: ParsedScoutFlags;
  try {
    config = await loadConfig({ cliOverrides: overrides });
    scoutFlags = parseScoutFlags(argv);
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  const projectKey = (projectKeyFlag ?? config.targetSonarProjectKey).trim();
  const sonarClient =
    config.sonarToken !== null && projectKey.length > 0
      ? new SonarClient({ token: config.sonarToken })
      : undefined;

  if (scoutFlags.isAll || scoutFlags.scoutKinds.length > 1) {
    let composite: CompositeScout;
    try {
      composite = buildCompositeScoutFromFlags({
        scoutFlags,
        sonarClient,
        projectKey,
        branch: branchFlag,
      });
    } catch (error: unknown) {
      if (error instanceof ConfigError) {
        console.error(`Configuration error (${error.field}): ${error.message}`);
        return 1;
      }
      throw error;
    }

    console.log(
      `ThirdShift Multi-Scout Scan (repo: ${config.targetRepoPath}, scouts: ${scoutFlags.rawSpec})`,
    );
    try {
      const items = await composite.discover({
        repoPath: config.targetRepoPath,
        projectKey: projectKey.length > 0 ? projectKey : undefined,
        branch: branchFlag,
      });
      printScoutBreakdown(composite.getLastRunReports());
      await printDiscoveredAndMaybeEnqueue(items, shouldEnqueue, config.stateDir);
      return 0;
    } catch (error: unknown) {
      printScoutBreakdown(composite.getLastRunReports());
      console.error(
        `Multi-scout scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  }

  const singleKind = scoutFlags.scoutKinds[0];

  if (singleKind === "local-check") {
    const localScout = buildLocalCheckScout(scoutFlags);
    console.log(
      `ThirdShift Local Check Scan (repo: ${config.targetRepoPath}, preset: ${scoutFlags.checkPreset})`,
    );
    try {
      const items = await localScout.discover({ repoPath: config.targetRepoPath });
      await printDiscoveredAndMaybeEnqueue(items, shouldEnqueue, config.stateDir);
      return 0;
    } catch (error: unknown) {
      console.error(
        `Local check scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  }

  if (singleKind === "flaky") {
    const flakyScout = buildFlakyScout(scoutFlags);
    console.log(
      `ThirdShift Flaky Test Scan (repo: ${config.targetRepoPath}, preset: ${scoutFlags.flakyPreset}, runs: ${scoutFlags.flakyRuns})`,
    );
    try {
      const items = await flakyScout.discover({ repoPath: config.targetRepoPath });
      await printDiscoveredAndMaybeEnqueue(items, shouldEnqueue, config.stateDir);
      return 0;
    } catch (error: unknown) {
      console.error(
        `Flaky test scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  }

  if (singleKind === "docs") {
    const docsScout = buildDocsScout(scoutFlags);
    console.log(
      `ThirdShift Docs Drift Scan (repo: ${config.targetRepoPath}${scoutFlags.docsCliName ? `, cli: ${scoutFlags.docsCliName}` : ""})`,
    );
    try {
      const items = await docsScout.discover({ repoPath: config.targetRepoPath });
      await printDiscoveredAndMaybeEnqueue(items, shouldEnqueue, config.stateDir);
      return 0;
    } catch (error: unknown) {
      console.error(
        `Docs drift scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  }

  if (config.sonarToken === null) {
    console.error("Missing required SONAR_TOKEN. Set SONAR_TOKEN in your environment or .env file.");
    return 1;
  }

  if (projectKey.length === 0) {
    console.error(
      "Missing SonarQube project key. Pass --project-key <key> or set TARGET_SONAR_PROJECT_KEY.",
    );
    return 1;
  }

  const client = new SonarClient({ token: config.sonarToken });
  const scout = new SonarScout(client, { projectKey, branch: branchFlag });

  console.log(
    `ThirdShift Sonar Scan (project: ${projectKey}${branchFlag ? `, branch: ${branchFlag}` : ""})`,
  );

  try {
    const [items, qualityGate] = await Promise.all([
      scout.discover({
        repoPath: config.targetRepoPath,
        projectKey,
        branch: branchFlag,
      }),
      client.getQualityGateStatus({
        projectKey,
        branch: branchFlag,
      }),
    ]);

    console.log(`  Quality Gate: ${qualityGate.status}`);
    const failingConditions = qualityGate.conditions.filter((cond) => cond.status !== "OK");
    for (const cond of failingConditions) {
      console.log(
        `    - ${cond.metricKey}: ${cond.status} (actual=${cond.actualValue ?? "n/a"}, threshold=${cond.errorThreshold ?? "n/a"})`,
      );
    }

    await printDiscoveredAndMaybeEnqueue(items, shouldEnqueue, config.stateDir);
    return 0;
  } catch (error: unknown) {
    if (error instanceof SonarApiError) {
      console.error(`SonarQube scan failed (${error.code}): ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function runStatusCommand(argv: string[]): Promise<number> {
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const overrides: ConfigOverrides = { dryRun: true };
  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }

  let config;
  try {
    config = await loadConfig({ cliOverrides: overrides });
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  const queue = new WorkQueue(config.stateDir);
  await queue.load();
  const ledger = new IdempotencyLedger(config.stateDir);
  await ledger.load();
  const saver = new CheckpointSaver(config.stateDir);
  const checkpoints = await saver.list();
  const inProgress = queue.getInProgress();

  console.log(`ThirdShift Status (stateDir: ${config.stateDir})`);
  console.log(`  Queue:       ${JSON.stringify(queue.getStats())}`);
  console.log(`  Ledger:      ${JSON.stringify(ledger.getStats())}`);
  console.log(`  Checkpoints: ${checkpoints.length}`);
  for (const cp of checkpoints) {
    console.log(`    - ${cp.threadId} (runId=${cp.runId}, updatedAt=${cp.updatedAt})`);
  }

  if (inProgress.length > 0) {
    console.log(`  In-Progress Items (${inProgress.length}):`);
    for (const item of inProgress) {
      console.log(`    - [${item.severity.toUpperCase()}] ${item.id}: ${item.title}`);
    }
  } else {
    console.log("  In-Progress Items: 0");
  }

  return 0;
}

function parseOptionalPositiveIntFlag(argv: string[], flag: string): number | undefined {
  const raw = getFlagValue(argv, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new ConfigError(`Invalid positive integer for ${flag}: "${raw}".`, flag);
  }
  return parsed;
}

function parseOptionalPositiveNumberFlag(argv: string[], flag: string): number | undefined {
  const raw = getFlagValue(argv, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConfigError(`Invalid positive number for ${flag}: "${raw}".`, flag);
  }
  return parsed;
}

function formatHeartbeatElapsed(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1000);
  return `${seconds}s`;
}

async function runOneCommand(argv: string[]): Promise<number> {
  const overrides: ConfigOverrides = { dryRun: true };
  const repoFlag = getFlagValue(argv, "--repo");
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const runsDirFlag = getFlagValue(argv, "--runs-dir");
  const projectKeyFlag = getFlagValue(argv, "--project-key");
  const baseFlag = getFlagValue(argv, "--base");
  const providerProfileFlag = getFlagValue(argv, "--provider-profile");
  const effortFlag = getFlagValue(argv, "--effort");
  const modelFlag = getFlagValue(argv, "--model");
  const resumeFlag = getFlagValue(argv, "--resume");
  const noPush = argv.includes("--no-push");
  const noPr = argv.includes("--no-pr");
  const requireQualityGate = argv.includes("--require-quality-gate");

  if (repoFlag !== undefined) {
    overrides.targetRepoPath = repoFlag;
  }
  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }
  if (runsDirFlag !== undefined) {
    overrides.runsDir = runsDirFlag;
  }

  let config;
  let workerTimeoutMs: number | undefined;
  let verifyRuns: number | undefined;
  try {
    config = await loadConfig({ cliOverrides: overrides });
    workerTimeoutMs = parseOptionalPositiveIntFlag(argv, "--worker-timeout-ms");
    verifyRuns = parseOptionalBoundedIntFlag(argv, "--verify-runs", 0, 50);
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  if (!noPush && !noPr) {
    const prAuth = await new GitHubPrAdapter({ repoPath: config.targetRepoPath }).checkAuth();
    if (!prAuth.authenticated) {
      console.error(`GitHub CLI is not authenticated: ${prAuth.message}`);
      console.error("Run 'gh auth login' or pass --no-push / --no-pr.");
      return 1;
    }
  }

  const projectKey = (projectKeyFlag ?? config.targetSonarProjectKey).trim();
  const sonarClient =
    config.sonarToken !== null && projectKey.length > 0
      ? new SonarClient({ token: config.sonarToken })
      : undefined;

  const runnerOptions: ShiftRunnerOptions = {
    repoPath: config.targetRepoPath,
    stateDir: config.stateDir,
    runsDir: config.runsDir,
    projectKey: projectKey.length > 0 ? projectKey : undefined,
    baseBranch: baseFlag,
    workerTimeoutMs: workerTimeoutMs ?? config.tirionTimeoutSeconds * 1000,
    providerProfile: providerProfileFlag,
    inProcess: true,
    effort: effortFlag,
    model: modelFlag,
    noPush,
    noPr,
    requireQualityGate,
    verifyRuns,
    resumeThreadId: resumeFlag,
    sonarClient,
    onHeartbeat: (elapsedMs) => {
      console.log(`  [HEARTBEAT] worker still running (${formatHeartbeatElapsed(elapsedMs)} elapsed)...`);
    },
    onStepCompleted: (stepId) => {
      console.log(`  [STEP] completed: ${stepId}`);
    },
  };

  console.log(
    `ThirdShift Run-One (repo: ${config.targetRepoPath}${noPush ? ", mode: local-only" : ""})`,
  );

  try {
    const result = await runOneShiftItem(runnerOptions);
    if (result.status === SHIFT_RUN_STATUSES.empty) {
      console.log("  Queue is empty — no pending work items to process.");
      return 0;
    }

    console.log(`  Status:       ${result.status}${result.skipReason ? ` (${result.skipReason})` : ""}`);
    if (result.workItemId) console.log(`  Work Item:    ${result.workItemId}`);
    if (result.threadId) console.log(`  Thread:       ${result.threadId}`);
    if (result.branchName) console.log(`  Branch:       ${result.branchName}`);
    if (result.commitSha) console.log(`  Commit:       ${result.commitSha}`);
    if (result.prUrl) {
      console.log(`  Draft PR:     ${result.prUrl}`);
    } else if (noPush) {
      console.log("  Publish:      local-only (--no-push enabled; push and PR skipped)");
    } else if (noPr) {
      console.log("  Publish:      branch pushed (--no-pr enabled; PR creation skipped)");
    }
    if (result.qualityGateStatus) {
      console.log(`  Quality Gate: ${result.qualityGateStatus}`);
    }
    if (result.workerDurationMs !== undefined) {
      const costText =
        result.workerCostUsd !== undefined ? `, cost=$${result.workerCostUsd.toFixed(4)}` : "";
      console.log(`  Worker:       ${result.workerDurationMs}ms${costText}`);
    }
    if (result.transcriptPath) console.log(`  Transcript:   ${result.transcriptPath}`);
    if (result.runRecordPath) console.log(`  Run Record:   ${result.runRecordPath}`);
    if (result.error) {
      console.error(`  Error:        ${result.error}`);
    }

    return result.status === SHIFT_RUN_STATUSES.failed ? 1 : 0;
  } catch (error: unknown) {
    if (error instanceof CheckpointError) {
      console.error(`Run-one resume failed (${error.code}): ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function runShiftCommand(argv: string[]): Promise<number> {
  const overrides: ConfigOverrides = { dryRun: true };
  const repoFlag = getFlagValue(argv, "--repo");
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const runsDirFlag = getFlagValue(argv, "--runs-dir");
  const projectKeyFlag = getFlagValue(argv, "--project-key");
  const baseFlag = getFlagValue(argv, "--base");
  const durationFlag = getFlagValue(argv, "--duration");
  const providerProfileFlag = getFlagValue(argv, "--provider-profile");
  const effortFlag = getFlagValue(argv, "--effort");
  const modelFlag = getFlagValue(argv, "--model");
  const scanBeforeShift = argv.includes("--scan");
  const noPush = argv.includes("--no-push");
  const noPr = argv.includes("--no-pr");
  const noReport = argv.includes("--no-report");
  const requireQualityGate = argv.includes("--require-quality-gate");

  if (repoFlag !== undefined) {
    overrides.targetRepoPath = repoFlag;
  }
  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }
  if (runsDirFlag !== undefined) {
    overrides.runsDir = runsDirFlag;
  }

  let config;
  let scoutFlags: ParsedScoutFlags;
  let durationMs: number | undefined;
  let maxItems: number | undefined;
  let maxCostUsd: number | undefined;
  let maxConsecutiveFailures: number | undefined;
  let workerTimeoutMs: number | undefined;
  let verifyRuns: number | undefined;

  try {
    config = await loadConfig({ cliOverrides: overrides });
    scoutFlags = parseScoutFlags(argv);
    if (durationFlag !== undefined) {
      durationMs = parseDurationMs(durationFlag);
    }
    maxItems = parseOptionalPositiveIntFlag(argv, "--max-items");
    maxCostUsd = parseOptionalPositiveNumberFlag(argv, "--max-cost-usd");
    maxConsecutiveFailures = parseOptionalPositiveIntFlag(argv, "--max-consecutive-failures");
    workerTimeoutMs = parseOptionalPositiveIntFlag(argv, "--worker-timeout-ms");
    verifyRuns = parseOptionalBoundedIntFlag(argv, "--verify-runs", 0, 50);
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    if (error instanceof Error) {
      console.error(`Invalid shift option: ${error.message}`);
      return 1;
    }
    throw error;
  }

  if (!noPush && !noPr) {
    const prAuth = await new GitHubPrAdapter({ repoPath: config.targetRepoPath }).checkAuth();
    if (!prAuth.authenticated) {
      console.error(`GitHub CLI is not authenticated: ${prAuth.message}`);
      console.error("Run 'gh auth login' or pass --no-push / --no-pr.");
      return 1;
    }
  }

  const projectKey = (projectKeyFlag ?? config.targetSonarProjectKey).trim();
  const sonarClient =
    config.sonarToken !== null && projectKey.length > 0
      ? new SonarClient({ token: config.sonarToken })
      : undefined;

  let scout: Scout | undefined;
  if (scanBeforeShift) {
    if (scoutFlags.isAll || scoutFlags.scoutKinds.length > 1) {
      try {
        scout = buildCompositeScoutFromFlags({
          scoutFlags,
          sonarClient,
          projectKey,
        });
      } catch (error: unknown) {
        if (error instanceof ConfigError) {
          console.error(`Configuration error (${error.field}): ${error.message}`);
          return 1;
        }
        throw error;
      }
    } else {
      const singleKind = scoutFlags.scoutKinds[0];
      if (singleKind === "local-check") {
        scout = buildLocalCheckScout(scoutFlags);
      } else if (singleKind === "flaky") {
        scout = buildFlakyScout(scoutFlags);
      } else if (singleKind === "docs") {
        scout = buildDocsScout(scoutFlags);
      } else if (sonarClient !== undefined) {
        scout = new SonarScout(sonarClient, { projectKey });
      } else {
        console.error(
          "Cannot run --scan with --scout sonar without SONAR_TOKEN and a project key (--project-key or TARGET_SONAR_PROJECT_KEY).",
        );
        return 1;
      }
    }
  }

  const controller = new AbortController();
  let signalCount = 0;
  const handleShutdownSignal = (sigName: NodeJS.Signals) => {
    signalCount += 1;
    if (signalCount === 1) {
      console.error(
        `\nReceived ${sigName} — finishing active step cleanup and releasing lock (send again to force exit)...`,
      );
      controller.abort();
      return;
    }
    console.error(`\nReceived second ${sigName} — forcing immediate exit.`);
    process.exit(130);
  };

  process.on("SIGINT", handleShutdownSignal);
  process.on("SIGTERM", handleShutdownSignal);

  const daemonOptions: ShiftDaemonOptions = {
    repoPath: config.targetRepoPath,
    stateDir: config.stateDir,
    runsDir: config.runsDir,
    projectKey: projectKey.length > 0 ? projectKey : undefined,
    baseBranch: baseFlag,
    durationMs: durationMs ?? config.shiftDurationMinutes * 60_000,
    maxItems,
    maxCostUsd: maxCostUsd ?? config.maxRunUsd,
    maxConsecutiveFailures,
    scanBeforeShift,
    autoReport: !noReport,
    noPush,
    noPr,
    requireQualityGate,
    verifyRuns,
    workerTimeoutMs: workerTimeoutMs ?? config.tirionTimeoutSeconds * 1000,
    providerProfile: providerProfileFlag,
    inProcess: true,
    model: modelFlag,
    effort: effortFlag,
    signal: controller.signal,
    sonarClient,
    scout,
    onProgress: (message) => {
      console.log(`  [SHIFT] ${message}`);
    },
    onHeartbeat: (elapsedMs) => {
      console.log(`  [HEARTBEAT] worker still running (${formatHeartbeatElapsed(elapsedMs)} elapsed)...`);
    },
  };

  console.log(`ThirdShift Overnight Shift (repo: ${config.targetRepoPath})`);

  try {
    const summary = await runShift(daemonOptions);
    console.log("Shift Summary:");
    console.log(`  Shift ID:       ${summary.shiftId}`);
    console.log(`  Stop Reason:    ${summary.stopReason}`);
    console.log(`  Mode:           ${summary.mode} (base: ${summary.baseBranch})`);
    console.log(`  Duration:       ${summary.durationMs}ms`);
    console.log(
      `  Items:          attempted=${summary.itemsAttempted}, succeeded=${summary.succeeded}, skipped=${summary.skipped}, failed=${summary.failed}, resumed=${summary.resumed}`,
    );
    console.log(
      `  Spend:          $${summary.totalCostUsd.toFixed(4)} (unknown-cost items: ${summary.unknownCostItems})`,
    );
    if (summary.scanStats !== undefined) {
      console.log(
        `  Discovery Scan: discovered=${summary.scanStats.discovered}, added=${summary.scanStats.added}, deduplicated=${summary.scanStats.deduplicated}`,
      );
    }
    if (summary.summaryPath !== undefined) {
      console.log(`  Summary JSON:   ${summary.summaryPath}`);
    }
    if (summary.eventLogPath !== undefined) {
      console.log(`  Event Log:      ${summary.eventLogPath}`);
    }
    if (summary.reportHtmlPath !== undefined) {
      console.log(`  Report (HTML):  ${summary.reportHtmlPath}`);
    }
    if (summary.reportMarkdownPath !== undefined) {
      console.log(`  Report (MD):    ${summary.reportMarkdownPath}`);
    }

    const fatalReasons = new Set<string>([
      SHIFT_STOP_REASONS.missing_repo,
      SHIFT_STOP_REASONS.dirty_worktree,
      SHIFT_STOP_REASONS.error,
    ]);
    return fatalReasons.has(summary.stopReason) ? 1 : 0;
  } catch (error: unknown) {
    if (error instanceof LockError) {
      console.error(`Shift lock error (${error.code}): ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    process.off("SIGINT", handleShutdownSignal);
    process.off("SIGTERM", handleShutdownSignal);
  }
}

async function runReportCommand(argv: string[]): Promise<number> {
  const runsDirFlag = getFlagValue(argv, "--runs-dir");
  const outDirFlag = getFlagValue(argv, "--out-dir");
  const formatFlag = (getFlagValue(argv, "--format") ?? "both").trim().toLowerCase();
  const positionalArg = argv[1];
  const targetShift =
    positionalArg !== undefined && !positionalArg.startsWith("--") ? positionalArg : "latest";

  if (formatFlag !== "html" && formatFlag !== "md" && formatFlag !== "both") {
    console.error(`Invalid --format "${formatFlag}". Expected one of: html, md, both.`);
    return 1;
  }

  const overrides: ConfigOverrides = { dryRun: true };
  if (runsDirFlag !== undefined) {
    overrides.runsDir = runsDirFlag;
  }

  let config;
  try {
    config = await loadConfig({ cliOverrides: overrides });
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  if (targetShift === "latest") {
    const available = await listShiftSummaries(config.runsDir);
    if (available.length === 0) {
      console.error(
        `No shift summaries found under "${path.join(config.runsDir, "shifts")}". Run 'thirdshift shift' first or specify --runs-dir.`,
      );
      return 1;
    }
  }

  let loaded;
  try {
    loaded = await loadShiftSummary(config.runsDir, targetShift);
  } catch (error: unknown) {
    console.error(
      `Unable to load shift summary: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }

  const resolvedOutDir = path.resolve(outDirFlag ?? path.join(config.runsDir, "reports"));
  const safeId = sanitizeThreadId(loaded.summary.shiftId);

  console.log(`ThirdShift Morning Report (shift: ${loaded.summary.shiftId})`);
  if (formatFlag === "both") {
    const paths = await writeMorningReport({
      runsDir: config.runsDir,
      summary: loaded.summary,
      events: loaded.events,
      outDir: resolvedOutDir,
    });
    console.log(`  Report (HTML): ${paths.htmlPath}`);
    console.log(`  Report (MD):   ${paths.markdownPath}`);
  } else if (formatFlag === "html") {
    const htmlPath = path.join(resolvedOutDir, `${safeId}.html`);
    await atomicWriteFile(
      htmlPath,
      renderMorningReportHtml({ summary: loaded.summary, events: loaded.events }),
    );
    console.log(`  Report (HTML): ${htmlPath}`);
  } else {
    const mdPath = path.join(resolvedOutDir, `${safeId}.md`);
    await atomicWriteFile(
      mdPath,
      renderMorningReportMarkdown({ summary: loaded.summary, events: loaded.events }),
    );
    console.log(`  Report (MD):   ${mdPath}`);
  }

  return 0;
}

async function runInitCommand(argv: string[]): Promise<number> {
  const targetDir = getFlagValue(argv, "--dir") ?? process.cwd();
  const projectKey = getFlagValue(argv, "--project-key");
  const baseBranch = getFlagValue(argv, "--base");
  const stateDir = getFlagValue(argv, "--state-dir");
  const runsDir = getFlagValue(argv, "--runs-dir");
  const providerProfile = getFlagValue(argv, "--provider-profile");
  const model = getFlagValue(argv, "--model");
  const effort = getFlagValue(argv, "--effort");
  const nonInteractive = argv.includes("--yes");
  const force = argv.includes("--force");
  const createEnvExample = !argv.includes("--no-env-example");

  const rawScout = getFlagValue(argv, "--scout")?.trim().toLowerCase();
  if (rawScout !== undefined && !VALID_INIT_SCOUTS.has(rawScout)) {
    console.error(
      `Invalid --scout value "${rawScout}". Expected one of: ${INIT_SCOUT_CHOICES.join(", ")}.`,
    );
    return 1;
  }

  const rawPreset = getFlagValue(argv, "--check-preset")?.trim().toLowerCase();
  if (rawPreset !== undefined && !VALID_CHECK_PRESETS.has(rawPreset)) {
    console.error(
      `Invalid --check-preset value "${rawPreset}". Expected one of: auto, tsc, pytest, custom.`,
    );
    return 1;
  }

  const result = await runInitWizard({
    targetDir,
    projectKey,
    scout: rawScout as InitScoutChoice | undefined,
    checkPreset: rawPreset as CheckPreset | undefined,
    baseBranch,
    stateDir,
    runsDir,
    providerProfile,
    model,
    effort,
    nonInteractive,
    force,
    createEnvExample,
  });

  console.log(`ThirdShift Init (dir: ${path.resolve(targetDir)})`);
  if (result.detectedPreset !== null) {
    console.log(`  Detected local check preset: ${result.detectedPreset}`);
  }
  console.log(result.summary);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  if (hasTopLevelFlag(argv, ["--version", "-v"])) {
    console.log(CLI_VERSION);
    return 0;
  }

  if (argv.length === 0 || hasTopLevelFlag(argv, ["--help", "-h"])) {
    console.log(HELP_TEXT);
    return 0;
  }

  const command = argv[0];
  if (command === "init") {
    return runInitCommand(argv);
  }
  if (command === "doctor") {
    return runDoctor(argv);
  }
  if (command === "dry-run") {
    return runDryRunCommand(argv);
  }
  if (command === "resume") {
    return runResumeCommand(argv);
  }
  if (command === "scan") {
    return runScanCommand(argv);
  }
  if (command === "status") {
    return runStatusCommand(argv);
  }
  if (command === "run-one") {
    return runOneCommand(argv);
  }
  if (command === "shift") {
    return runShiftCommand(argv);
  }
  if (command === "report") {
    return runReportCommand(argv);
  }

  console.error(`Unknown command: ${command}`);
  console.error("Run 'thirdshift --help' for usage.");
  return 1;
}

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;
