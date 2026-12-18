import { spawn } from "node:child_process";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { buildWorkerEnv } from "../engine/shift-runner.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  type NewWorkItemInput,
} from "../state/work-item.ts";
import { terminateChildProcessTree } from "../utils/process-tree.ts";
import { redactSensitiveText } from "../workers/tirion-worker.ts";
import type { Scout, ScoutContext } from "./scout.ts";

export const FLAKY_PRESETS = {
  auto: "auto",
  nodeTest: "node-test",
  pytest: "pytest",
  custom: "custom",
} as const;

export type FlakyPreset = (typeof FLAKY_PRESETS)[keyof typeof FLAKY_PRESETS];
export type ResolvedFlakyPreset = Exclude<FlakyPreset, "auto">;

export interface TestCaseOutcome {
  id: string;
  name: string;
  filePath?: string;
  passed: boolean;
  errorSnippet?: string;
}

export interface FlakyTestFinding {
  testId: string;
  testName: string;
  filePath: string;
  totalRuns: number;
  passedRuns: number;
  failedRuns: number;
  flakeRate: number;
  sampleError: string;
  command: string;
  args: string[];
  preset: ResolvedFlakyPreset;
}

export interface DetectedFlakyPreset {
  preset: "node-test" | "pytest";
  command: string;
  args: string[];
}

export interface FlakyTestScoutOptions {
  preset?: FlakyPreset;
  command?: string;
  args?: readonly string[];
  runs?: number;
  includeDeterministic?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  spawnImpl?: typeof spawn;
  env?: NodeJS.ProcessEnv;
}

export interface AggregateFlakyMeta {
  preset: ResolvedFlakyPreset;
  command: string;
  args: string[];
  includeDeterministic?: boolean;
}

const DEFAULT_RUNS = 5;
const MIN_RUNS = 2;
const MAX_RUNS = 50;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;

function isAsciiDigit(charCode: number): boolean {
  return charCode >= 48 && charCode <= 57;
}

function isAsciiLetter(charCode: number): boolean {
  return (charCode >= 65 && charCode <= 90) || (charCode >= 97 && charCode <= 122);
}

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function normalizeRelativeFilePath(rawFilePath: string, repoPath: string): string {
  const cleaned = stripSurroundingQuotes(rawFilePath).replace(/\\\\/g, "\\");
  const resolvedRepo = path.resolve(repoPath);

  let normalized = cleaned;
  const hasWindowsDrive =
    cleaned.length >= 3 &&
    isAsciiLetter(cleaned.charCodeAt(0)) &&
    cleaned[1] === ":" &&
    (cleaned[2] === "\\" || cleaned[2] === "/");

  if (path.isAbsolute(cleaned) || hasWindowsDrive) {
    const rel = path.relative(resolvedRepo, path.resolve(cleaned));
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      normalized = rel;
    }
  }

  let posixPath = normalized.replace(/\\/g, "/");
  if (posixPath.startsWith("./")) {
    posixPath = posixPath.slice(2);
  }
  return posixPath;
}

function stripLocationLineCol(rawLocation: string): string {
  const cleaned = stripSurroundingQuotes(rawLocation);
  let end = cleaned.length;

  // Strip up to two trailing ":<digits>" segments (":line:col" or ":line")
  for (let pass = 0; pass < 2; pass += 1) {
    const colonIdx = cleaned.lastIndexOf(":", end - 1);
    if (colonIdx <= 1) {
      break;
    }
    const suffix = cleaned.slice(colonIdx + 1, end);
    if (suffix.length === 0) {
      break;
    }
    let allDigits = true;
    for (let i = 0; i < suffix.length; i += 1) {
      if (!isAsciiDigit(suffix.charCodeAt(i))) {
        allDigits = false;
        break;
      }
    }
    if (!allDigits) {
      break;
    }
    end = colonIdx;
  }

  return cleaned.slice(0, end);
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") {
    count += 1;
  }
  return count;
}

interface ParsedTapHeader {
  passed: boolean;
  name: string;
}

function parseTapTestLine(trimmed: string): ParsedTapHeader | null {
  let passed: boolean;
  let cursor: number;

  if (trimmed.startsWith("ok ")) {
    passed = true;
    cursor = 3;
  } else if (trimmed.startsWith("not ok ")) {
    passed = false;
    cursor = 7;
  } else {
    return null;
  }

  const numStart = cursor;
  while (cursor < trimmed.length && isAsciiDigit(trimmed.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor === numStart) {
    return null;
  }

  while (cursor < trimmed.length && trimmed[cursor] === " ") {
    cursor += 1;
  }
  if (trimmed.slice(cursor, cursor + 2) === "- ") {
    cursor += 2;
  }

  const name = trimmed.slice(cursor).trim();
  if (name.length === 0) {
    return null;
  }

  return { passed, name };
}

interface TapYamlBlock {
  type?: string;
  location?: string;
  error?: string;
  nextLineIndex: number;
}

function readYamlBlockScalar(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
): { text: string; nextIndex: number } {
  const parts: string[] = [];
  let idx = startIndex;

  while (idx < lines.length) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (trimmed === "...") {
      break;
    }
    if (trimmed.length === 0) {
      idx += 1;
      continue;
    }
    const lineIndent = countLeadingSpaces(raw);
    if (lineIndent <= parentIndent) {
      break;
    }
    parts.push(trimmed);
    idx += 1;
  }

  return { text: parts.join(" ").slice(0, 240), nextIndex: idx };
}

function readTapYamlBlock(lines: readonly string[], startIndex: number): TapYamlBlock {
  if (startIndex >= lines.length || lines[startIndex].trim() !== "---") {
    return { nextLineIndex: startIndex };
  }

  let type: string | undefined;
  let location: string | undefined;
  let error: string | undefined;
  let idx = startIndex + 1;

  while (idx < lines.length) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (trimmed === "...") {
      return { type, location, error, nextLineIndex: idx + 1 };
    }
    if (trimmed.startsWith("type:")) {
      type = stripSurroundingQuotes(trimmed.slice(5)).toLowerCase();
    } else if (trimmed.startsWith("location:")) {
      location = stripSurroundingQuotes(trimmed.slice(9));
    } else if (trimmed.startsWith("error:")) {
      const value = stripSurroundingQuotes(trimmed.slice(6));
      if (value === "|-" || value === "|" || value === ">-" || value === ">") {
        const block = readYamlBlockScalar(lines, idx + 1, countLeadingSpaces(rawLine));
        if (block.text.length > 0) {
          error = block.text;
        }
        idx = block.nextIndex;
        continue;
      }
      error = value;
    } else if (error === undefined && trimmed.startsWith("message:")) {
      error = stripSurroundingQuotes(trimmed.slice(8));
    }
    idx += 1;
  }

  return { type, location, error, nextLineIndex: idx };
}

interface RawTapEntry {
  indent: number;
  passed: boolean;
  name: string;
  suitePath: string[];
  isSuite: boolean;
  hasChildren: boolean;
  filePath?: string;
  errorSnippet?: string;
}

export function parseNodeTapOutcomes(output: string, repoPath: string): TestCaseOutcome[] {
  const lines = output.split(/\r?\n/);
  const entries: RawTapEntry[] = [];
  const subtestStack: Array<{ indent: number; name: string; hadChild: boolean }> = [];

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const indent = countLeadingSpaces(rawLine);
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("# Subtest:")) {
      while (subtestStack.length > 0 && subtestStack[subtestStack.length - 1].indent >= indent) {
        subtestStack.pop();
      }
      if (subtestStack.length > 0) {
        subtestStack[subtestStack.length - 1].hadChild = true;
      }
      const subName = trimmed.slice("# Subtest:".length).trim();
      subtestStack.push({ indent, name: subName, hadChild: false });
      i += 1;
      continue;
    }

    const header = parseTapTestLine(trimmed);
    if (header === null) {
      i += 1;
      continue;
    }

    let matchedParentHadChildren = false;
    while (subtestStack.length > 0 && subtestStack[subtestStack.length - 1].indent > indent) {
      subtestStack.pop();
    }
    if (subtestStack.length > 0 && subtestStack[subtestStack.length - 1].indent === indent) {
      const popped = subtestStack.pop()!;
      matchedParentHadChildren = popped.hadChild;
    }

    if (subtestStack.length > 0) {
      subtestStack[subtestStack.length - 1].hadChild = true;
    }

    const yaml = readTapYamlBlock(lines, i + 1);
    i = yaml.nextLineIndex;

    const filePath =
      yaml.location !== undefined
        ? normalizeRelativeFilePath(stripLocationLineCol(yaml.location), repoPath)
        : undefined;

    entries.push({
      indent,
      passed: header.passed,
      name: header.name,
      suitePath: subtestStack.map((frame) => frame.name),
      isSuite: yaml.type === "suite",
      hasChildren: matchedParentHadChildren,
      filePath,
      errorSnippet: yaml.error,
    });
  }

  const outcomes: TestCaseOutcome[] = [];
  for (const entry of entries) {
    if (entry.isSuite || entry.hasChildren) {
      continue;
    }

    const fullTestName =
      entry.suitePath.length > 0 ? `${entry.suitePath.join(" > ")} > ${entry.name}` : entry.name;

    const outcome: TestCaseOutcome = {
      id: fullTestName,
      name: fullTestName,
      passed: entry.passed,
    };
    if (entry.filePath !== undefined) {
      outcome.filePath = entry.filePath;
    }
    if (!entry.passed && entry.errorSnippet !== undefined) {
      outcome.errorSnippet = entry.errorSnippet;
    }
    outcomes.push(outcome);
  }

  return outcomes;
}

function parsePytestSummaryErrors(lines: readonly string[], repoPath: string): Map<string, string> {
  const errorMap = new Map<string, string>();
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("FAILED ")) {
      continue;
    }
    const rest = trimmed.slice("FAILED ".length);
    const dashIndex = rest.indexOf(" - ");
    const nodePart = (dashIndex >= 0 ? rest.slice(0, dashIndex) : rest).trim();
    const errorPart = dashIndex >= 0 ? rest.slice(dashIndex + 3).trim() : "";

    const sep = nodePart.indexOf("::");
    if (sep <= 0) {
      continue;
    }
    const filePath = normalizeRelativeFilePath(nodePart.slice(0, sep), repoPath);
    const testName = nodePart.slice(sep + 2).trim();
    if (testName.length > 0 && errorPart.length > 0) {
      errorMap.set(`${filePath}::${testName}`, errorPart);
    }
  }
  return errorMap;
}

function extractPytestStatus(afterNode: string): boolean | null {
  if (afterNode === "PASSED" || afterNode.startsWith("PASSED ")) {
    return true;
  }
  if (
    afterNode === "FAILED" ||
    afterNode.startsWith("FAILED ") ||
    afterNode === "ERROR" ||
    afterNode.startsWith("ERROR ")
  ) {
    return false;
  }
  return null;
}

export function parsePytestVerboseOutcomes(output: string, repoPath: string): TestCaseOutcome[] {
  const lines = output.split(/\r?\n/);
  const summaryErrors = parsePytestSummaryErrors(lines, repoPath);
  const outcomes: TestCaseOutcome[] = [];
  const seenIds = new Set<string>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("FAILED ") || trimmed.startsWith("PASSED ")) {
      continue;
    }

    const sep = trimmed.indexOf("::");
    if (sep <= 0) {
      continue;
    }

    const spaceAfterNode = trimmed.indexOf(" ", sep + 2);
    if (spaceAfterNode <= sep + 2) {
      continue;
    }

    const afterNode = trimmed.slice(spaceAfterNode + 1).trim();
    const passed = extractPytestStatus(afterNode);
    if (passed === null) {
      continue;
    }

    const rawFile = trimmed.slice(0, sep).trim();
    const testName = trimmed.slice(sep + 2, spaceAfterNode).trim();
    if (rawFile.length === 0 || testName.length === 0) {
      continue;
    }

    const filePath = normalizeRelativeFilePath(rawFile, repoPath);
    const id = `${filePath}::${testName}`;
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);

    const outcome: TestCaseOutcome = {
      id,
      name: testName,
      filePath,
      passed,
    };
    if (!passed) {
      const err = summaryErrors.get(id);
      if (err !== undefined) {
        outcome.errorSnippet = err;
      }
    }
    outcomes.push(outcome);
  }

  return outcomes;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isDir(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

export async function detectFlakyPreset(repoPath: string): Promise<DetectedFlakyPreset | null> {
  const resolved = path.resolve(repoPath);

  const hasPytest =
    (await pathExists(path.join(resolved, "pytest.ini"))) ||
    (await pathExists(path.join(resolved, "pyproject.toml"))) ||
    (await isDir(path.join(resolved, "tests")));

  if (hasPytest) {
    return {
      preset: "pytest",
      command: "pytest",
      args: ["-v", "--tb=short"],
    };
  }

  const hasNodeTests =
    (await pathExists(path.join(resolved, "package.json"))) ||
    (await isDir(path.join(resolved, "test")));

  if (hasNodeTests) {
    return {
      preset: "node-test",
      command: process.execPath,
      args: ["--test", "--test-reporter=tap"],
    };
  }

  return null;
}

interface AggregateAccumulator {
  testId: string;
  testName: string;
  filePath: string;
  passedRuns: number;
  failedRuns: number;
  sampleError: string;
}

export function aggregateFlakyFindings(
  runResults: readonly TestCaseOutcome[][],
  meta: AggregateFlakyMeta,
): FlakyTestFinding[] {
  const map = new Map<string, AggregateAccumulator>();

  for (const outcomes of runResults) {
    for (const outcome of outcomes) {
      let acc = map.get(outcome.id);
      if (acc === undefined) {
        acc = {
          testId: outcome.id,
          testName: outcome.name,
          filePath: outcome.filePath ?? ".",
          passedRuns: 0,
          failedRuns: 0,
          sampleError: "",
        };
        map.set(outcome.id, acc);
      } else if (acc.filePath === "." && outcome.filePath !== undefined && outcome.filePath.length > 0) {
        acc.filePath = outcome.filePath;
      }

      if (outcome.passed) {
        acc.passedRuns += 1;
      } else {
        acc.failedRuns += 1;
        if (acc.sampleError.length === 0 && outcome.errorSnippet !== undefined) {
          acc.sampleError = outcome.errorSnippet;
        }
      }
    }
  }

  const findings: FlakyTestFinding[] = [];
  const includeDeterministic = meta.includeDeterministic === true;

  for (const acc of map.values()) {
    const totalRuns = acc.passedRuns + acc.failedRuns;
    if (totalRuns === 0 || acc.failedRuns === 0) {
      continue;
    }

    const isIntermittent = acc.passedRuns > 0 && acc.failedRuns > 0;
    if (!isIntermittent && !includeDeterministic) {
      continue;
    }

    findings.push({
      testId: acc.testId,
      testName: acc.testName,
      filePath: acc.filePath,
      totalRuns,
      passedRuns: acc.passedRuns,
      failedRuns: acc.failedRuns,
      flakeRate: acc.failedRuns / totalRuns,
      sampleError: acc.sampleError || "Intermittent test failure",
      command: meta.command,
      args: [...meta.args],
      preset: meta.preset,
    });
  }

  findings.sort((a, b) => {
    if (b.flakeRate !== a.flakeRate) {
      return b.flakeRate - a.flakeRate;
    }
    return a.testId.localeCompare(b.testId);
  });

  return findings;
}

export function buildFlakyFingerprint(finding: FlakyTestFinding): string {
  const cleanFile = finding.filePath.replace(/\\/g, "/");
  return `flaky:${finding.preset}:${cleanFile}:${finding.testId}`;
}

class BoundedOutput {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private byteLength = 0;
  private truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(128, maxBytes);
  }

  append(chunk: Buffer): void {
    if (this.truncated) {
      return;
    }
    const remaining = this.maxBytes - this.byteLength;
    if (chunk.byteLength <= remaining) {
      this.chunks.push(chunk);
      this.byteLength += chunk.byteLength;
      return;
    }
    if (remaining > 0) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.byteLength += remaining;
    }
    this.truncated = true;
  }

  toString(): string {
    const text = Buffer.concat(this.chunks).toString("utf8");
    return this.truncated ? `${text}\n[output truncated]` : text;
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export class FlakyTestScout implements Scout {
  readonly name = "flaky";
  readonly source = WORK_ITEM_SOURCES.flaky;
  private readonly options: FlakyTestScoutOptions;

  constructor(options: FlakyTestScoutOptions = {}) {
    const runs = options.runs ?? DEFAULT_RUNS;
    if (!Number.isInteger(runs) || runs < MIN_RUNS || runs > MAX_RUNS) {
      throw new Error(
        `Invalid FlakyTestScout runs "${String(runs)}". Expected an integer between ${MIN_RUNS} and ${MAX_RUNS}.`,
      );
    }
    this.options = { ...options, runs };
  }

  private async resolveExecutionSpec(
    repoPath: string,
  ): Promise<{ preset: ResolvedFlakyPreset; command: string; args: string[] }> {
    const preset = this.options.preset ?? FLAKY_PRESETS.auto;

    if (preset === FLAKY_PRESETS.custom) {
      const cmd = this.options.command?.trim() ?? "";
      if (cmd.length === 0) {
        throw new Error('FlakyTestScout preset "custom" requires a non-empty "command" option.');
      }
      return {
        preset: FLAKY_PRESETS.custom,
        command: cmd,
        args: [...(this.options.args ?? [])],
      };
    }

    if (preset === FLAKY_PRESETS.nodeTest) {
      return {
        preset: FLAKY_PRESETS.nodeTest,
        command: this.options.command?.trim() || process.execPath,
        args: [...(this.options.args ?? ["--test", "--test-reporter=tap"])],
      };
    }

    if (preset === FLAKY_PRESETS.pytest) {
      return {
        preset: FLAKY_PRESETS.pytest,
        command: this.options.command?.trim() || "pytest",
        args: [...(this.options.args ?? ["-v", "--tb=short"])],
      };
    }

    const detected = await detectFlakyPreset(repoPath);
    if (detected === null) {
      throw new Error(
        `Could not auto-detect a test runner in "${repoPath}" (no package.json, test/, pytest.ini, pyproject.toml, or tests/ found). Pass --flaky-preset custom --flaky-cmd <bin>.`,
      );
    }

    return {
      preset: detected.preset,
      command: this.options.command?.trim() || detected.command,
      args: this.options.args !== undefined ? [...this.options.args] : detected.args,
    };
  }

  private async runOnce(
    repoPath: string,
    command: string,
    args: readonly string[],
    rawBaseEnv: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const spawnFn = this.options.spawnImpl ?? spawn;
    const strippedEnv = buildWorkerEnv(rawBaseEnv);
    delete strippedEnv.NODE_TEST_CONTEXT;

    if (signal?.aborted) {
      throw new Error("Flaky test discovery was aborted before run started.");
    }

    const stdoutBuf = new BoundedOutput(maxOutputBytes);
    const stderrBuf = new BoundedOutput(maxOutputBytes);
    let timedOut = false;
    let aborted = false;

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawnFn(command, args, {
        cwd: repoPath,
        env: strippedEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildProcessTree(child);
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        terminateChildProcessTree(child);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf.append(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf.append(chunk);
      });

      child.once("error", (error: Error) => {
        cleanup();
        if (getErrorCode(error) === "ENOENT") {
          reject(
            new Error(
              `Test command "${command}" was not found in PATH. Install it or pass --flaky-cmd.`,
              { cause: error },
            ),
          );
          return;
        }
        const safeMsg = redactSensitiveText(error.message, [], rawBaseEnv);
        reject(new Error(`Failed to execute test command "${command}": ${safeMsg}`, { cause: error }));
      });

      child.once("close", (code: number | null) => {
        cleanup();
        resolve(code);
      });
    });

    if (aborted) {
      throw new Error(`Flaky test run for "${command}" was cancelled by caller signal.`);
    }
    if (timedOut) {
      throw new Error(`Flaky test run for "${command}" timed out after ${timeoutMs}ms.`);
    }

    return {
      exitCode,
      stdout: stdoutBuf.toString(),
      stderr: stderrBuf.toString(),
    };
  }

  private parseRunOutcomes(
    preset: ResolvedFlakyPreset,
    command: string,
    repoPath: string,
    runOutput: { exitCode: number | null; stdout: string; stderr: string },
    rawBaseEnv: NodeJS.ProcessEnv,
  ): TestCaseOutcome[] {
    const combined = [runOutput.stdout.trim(), runOutput.stderr.trim()]
      .filter((part) => part.length > 0)
      .join("\n");
    const redacted = redactSensitiveText(combined, [], rawBaseEnv);

    let parsed: TestCaseOutcome[] = [];
    if (preset === FLAKY_PRESETS.nodeTest) {
      parsed = parseNodeTapOutcomes(redacted, repoPath);
    } else if (preset === FLAKY_PRESETS.pytest) {
      parsed = parsePytestVerboseOutcomes(redacted, repoPath);
    }

    if (parsed.length > 0) {
      return parsed;
    }

    const errorTail =
      runOutput.exitCode !== 0
        ? redacted.slice(-400) || `Exited with code ${String(runOutput.exitCode)}`
        : undefined;

    return [
      {
        id: `${preset}:${path.basename(command)}`,
        name: `${path.basename(command)} test suite`,
        filePath: ".",
        passed: runOutput.exitCode === 0,
        errorSnippet: errorTail,
      },
    ];
  }

  async discover(ctx: ScoutContext): Promise<NewWorkItemInput[]> {
    const repoPath = path.resolve(ctx.repoPath);
    const spec = await this.resolveExecutionSpec(repoPath);
    const runs = this.options.runs ?? DEFAULT_RUNS;
    const rawBaseEnv = this.options.env ?? process.env;
    const allRuns: TestCaseOutcome[][] = [];

    for (let runIdx = 0; runIdx < runs; runIdx += 1) {
      const result = await this.runOnce(repoPath, spec.command, spec.args, rawBaseEnv, ctx.signal);
      allRuns.push(this.parseRunOutcomes(spec.preset, spec.command, repoPath, result, rawBaseEnv));
    }

    const findings = aggregateFlakyFindings(allRuns, {
      preset: spec.preset,
      command: spec.command,
      args: spec.args,
      includeDeterministic: this.options.includeDeterministic,
    });

    return findings.map((finding) => {
      const pct = Math.round(finding.flakeRate * 100);
      const safeError = redactSensitiveText(finding.sampleError, [], rawBaseEnv).slice(0, 400);

      return {
        fingerprint: buildFlakyFingerprint(finding),
        source: WORK_ITEM_SOURCES.flaky,
        type: WORK_ITEM_TYPES.reliability,
        severity:
          finding.flakeRate >= 0.5 ? WORK_ITEM_SEVERITIES.high : WORK_ITEM_SEVERITIES.medium,
        title: `[flaky-test] ${finding.testName} (${finding.failedRuns}/${finding.totalRuns} failed)`,
        description: `Flaky test "${finding.testName}" failed ${finding.failedRuns}/${finding.totalRuns} runs (${pct}% flake rate). Sample error: ${safeError}`,
        filePath: finding.filePath,
        ruleId: "flaky-test",
        metadata: {
          preset: finding.preset,
          testId: finding.testId,
          testName: finding.testName,
          totalRuns: finding.totalRuns,
          passedRuns: finding.passedRuns,
          failedRuns: finding.failedRuns,
          flakeRate: finding.flakeRate,
          verifyCommand: finding.command,
          verifyArgs: finding.args,
        },
      };
    });
  }
}
