import type { spawn } from "node:child_process";
import path from "node:path";
import { buildWorkerEnv } from "../engine/shift-runner.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  type NewWorkItemInput,
  type WorkItemSeverity,
  type WorkItemType,
} from "../state/work-item.ts";
import { runSubprocess } from "../utils/run-command.ts";
import { redactSensitiveText } from "../workers/tirion-worker.ts";
import type { Scout, ScoutContext } from "./scout.ts";
import {
  isDirectoryPath,
  normalizeRelativeFilePath,
  pathExists,
  shortSha256,
} from "./scout-utils.ts";

export const CHECK_PRESETS = {
  auto: "auto",
  tsc: "tsc",
  pytest: "pytest",
  custom: "custom",
} as const;

export type CheckPreset = (typeof CHECK_PRESETS)[keyof typeof CHECK_PRESETS];

export interface ParsedCheckFinding {
  filePath: string;
  line?: number;
  ruleId?: string;
  message: string;
  severity: WorkItemSeverity;
  type: WorkItemType;
}

export interface DetectedCheckPreset {
  preset: "tsc" | "pytest";
  command: string;
  args: string[];
}

export interface LocalCheckScoutOptions {
  preset?: CheckPreset;
  command?: string;
  args?: readonly string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxFindings?: number;
  spawnImpl?: typeof spawn;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;
const DEFAULT_MAX_FINDINGS = 100;

const TSC_DIAGNOSTIC_PATTERN = /^([^(\r\n]+)\((\d+),(\d+)\): (error|warning) (TS\d+): ([^\r\n]+)$/;
const PYTEST_FAILED_SUMMARY_PATTERN = /^FAILED ([^\s:]+)(?:::([^\s]+))?(?: - ([^\r\n]+))?$/;
const PYTEST_LOCATION_PATTERN = /^([^:\r\n]+\.py):(\d+): ([^\r\n]+)$/;
const PYTEST_FILE_LINE_PATTERN = /File "([^"\r\n]+\.py)", line (\d+)/;

const normalizeRelativePath = normalizeRelativeFilePath;
const isDir = isDirectoryPath;

export function parseTscOutput(output: string, repoPath: string): ParsedCheckFinding[] {
  const findings: ParsedCheckFinding[] = [];
  const lines = output.split(/\r?\n/);

  for (const rawLine of lines) {
    const match = rawLine.trim().match(TSC_DIAGNOSTIC_PATTERN);
    if (match === null) {
      continue;
    }

    const filePath = normalizeRelativePath(match[1], repoPath);
    const lineNum = Number.parseInt(match[2], 10);
    const level = match[4].toLowerCase();
    const ruleId = match[5];
    const message = match[6].trim();

    findings.push({
      filePath,
      line: Number.isInteger(lineNum) && lineNum >= 1 ? lineNum : undefined,
      ruleId,
      message,
      severity: level === "error" ? WORK_ITEM_SEVERITIES.high : WORK_ITEM_SEVERITIES.medium,
      type: WORK_ITEM_TYPES.reliability,
    });
  }

  return findings;
}

export function parsePytestOutput(output: string, repoPath: string): ParsedCheckFinding[] {
  const findings: ParsedCheckFinding[] = [];
  const seenKeys = new Set<string>();
  const lines = output.split(/\r?\n/);

  const lineByFile = new Map<string, { line: number; detail: string }>();
  for (const rawLine of lines) {
    const locMatch = rawLine.trim().match(PYTEST_LOCATION_PATTERN);
    if (locMatch !== null) {
      const filePath = normalizeRelativePath(locMatch[1], repoPath);
      const lineNum = Number.parseInt(locMatch[2], 10);
      if (Number.isInteger(lineNum) && lineNum >= 1 && !lineByFile.has(filePath)) {
        lineByFile.set(filePath, { line: lineNum, detail: locMatch[3].trim() });
      }
      continue;
    }

    const fileMatch = rawLine.match(PYTEST_FILE_LINE_PATTERN);
    if (fileMatch !== null) {
      const filePath = normalizeRelativePath(fileMatch[1], repoPath);
      const lineNum = Number.parseInt(fileMatch[2], 10);
      if (Number.isInteger(lineNum) && lineNum >= 1 && !lineByFile.has(filePath)) {
        lineByFile.set(filePath, { line: lineNum, detail: "Pytest failure" });
      }
    }
  }

  // Prefer FAILED summary lines first (gives test node ID + concise assertion reason)
  for (const rawLine of lines) {
    const summaryMatch = rawLine.trim().match(PYTEST_FAILED_SUMMARY_PATTERN);
    if (summaryMatch === null) {
      continue;
    }

    const filePath = normalizeRelativePath(summaryMatch[1], repoPath);
    const testNode = summaryMatch[2];
    const detail = summaryMatch[3]?.trim() || lineByFile.get(filePath)?.detail || "Test failed";
    const lineInfo = lineByFile.get(filePath);
    const ruleId = testNode ? `pytest:${testNode}` : "pytest";
    const dedupKey = `${filePath}|${ruleId}|${detail}`;

    if (seenKeys.has(dedupKey)) {
      continue;
    }
    seenKeys.add(dedupKey);

    findings.push({
      filePath,
      line: lineInfo?.line,
      ruleId,
      message: detail,
      severity: WORK_ITEM_SEVERITIES.high,
      type: WORK_ITEM_TYPES.reliability,
    });
  }

  // If pytest had no FAILED summary section, fall back to direct file:line failure matches
  if (findings.length === 0) {
    for (const [filePath, info] of lineByFile.entries()) {
      findings.push({
        filePath,
        line: info.line,
        ruleId: "pytest",
        message: info.detail,
        severity: WORK_ITEM_SEVERITIES.high,
        type: WORK_ITEM_TYPES.reliability,
      });
    }
  }

  return findings;
}

function isAsciiLetter(charCode: number): boolean {
  return (charCode >= 65 && charCode <= 90) || (charCode >= 97 && charCode <= 122);
}

function isAsciiDigit(charCode: number): boolean {
  return charCode >= 48 && charCode <= 57;
}

function isRuleChar(charCode: number): boolean {
  return (
    isAsciiLetter(charCode) ||
    isAsciiDigit(charCode) ||
    charCode === 95 || // _
    charCode === 46 || // .
    charCode === 58 || // :
    charCode === 47 || // /
    charCode === 45 // -
  );
}

function skipHorizontalSpace(text: string, start: number): number {
  let cursor = start;
  while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
    cursor += 1;
  }
  return cursor;
}

function readDigits(text: string, start: number): { digits: string; nextIndex: number } | null {
  let cursor = start;
  while (cursor < text.length && isAsciiDigit(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor === start) {
    return null;
  }
  return { digits: text.slice(start, cursor), nextIndex: cursor };
}

function matchDiagnosticLevel(
  text: string,
  start: number,
): { level: string; nextIndex: number } | null {
  const lowered = text.slice(start, start + 11).toLowerCase();
  for (const label of ["fatal error", "warning", "error"]) {
    if (lowered.startsWith(label)) {
      const nextIndex = start + label.length;
      const boundary = text[nextIndex];
      if (boundary === ":" || boundary === " ") {
        return { level: label, nextIndex };
      }
    }
  }
  return null;
}

function parseOptionalRule(
  text: string,
  start: number,
): { ruleId?: string; nextIndex: number } | null {
  if (text[start] === ":") {
    return { nextIndex: start + 1 };
  }
  if (text[start] !== " ") {
    return null;
  }

  let cursor = start + 1;
  if (text[cursor] === "[") {
    cursor += 1;
    const ruleStart = cursor;
    while (cursor < text.length && isRuleChar(text.charCodeAt(cursor))) {
      cursor += 1;
    }
    if (cursor === ruleStart || text[cursor] !== "]" || text[cursor + 1] !== ":") {
      return null;
    }
    return {
      ruleId: text.slice(ruleStart, cursor),
      nextIndex: cursor + 2,
    };
  }

  const ruleStart = cursor;
  while (cursor < text.length && isRuleChar(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor === ruleStart || text[cursor] === "]") {
    return null;
  }

  const delimiterIndex = text.lastIndexOf(":", cursor - 1);
  if (delimiterIndex <= ruleStart) {
    return null;
  }

  return {
    ruleId: text.slice(ruleStart, delimiterIndex),
    nextIndex: delimiterIndex + 1,
  };
}

function parseGenericDiagnosticLine(rawLine: string, repoPath: string): ParsedCheckFinding | null {
  const line = rawLine.trim();
  if (line.length === 0) {
    return null;
  }

  const hasWindowsDrive =
    line.length >= 3 &&
    isAsciiLetter(line.charCodeAt(0)) &&
    line[1] === ":" &&
    (line[2] === "\\" || line[2] === "/");

  const pathColonIndex = line.indexOf(":", hasWindowsDrive ? 3 : 0);
  if (pathColonIndex <= 0) {
    return null;
  }

  const lineToken = readDigits(line, pathColonIndex + 1);
  if (lineToken === null || line[lineToken.nextIndex] !== ":") {
    return null;
  }

  let cursor = lineToken.nextIndex + 1;
  const colToken = readDigits(line, cursor);
  if (colToken !== null && line[colToken.nextIndex] === ":") {
    cursor = colToken.nextIndex + 1;
  }

  cursor = skipHorizontalSpace(line, cursor);
  const levelMatch = matchDiagnosticLevel(line, cursor);
  if (levelMatch === null) {
    return null;
  }

  const ruleMatch = parseOptionalRule(line, levelMatch.nextIndex);
  if (ruleMatch === null) {
    return null;
  }

  const message = line.slice(ruleMatch.nextIndex).trim();
  if (message.length === 0) {
    return null;
  }

  const lineNum = Number.parseInt(lineToken.digits, 10);
  return {
    filePath: normalizeRelativePath(line.slice(0, pathColonIndex), repoPath),
    line: Number.isInteger(lineNum) && lineNum >= 1 ? lineNum : undefined,
    ruleId: ruleMatch.ruleId,
    message,
    severity: levelMatch.level.includes("error")
      ? WORK_ITEM_SEVERITIES.high
      : WORK_ITEM_SEVERITIES.medium,
    type: WORK_ITEM_TYPES.reliability,
  };
}

export function parseGenericDiagnostics(output: string, repoPath: string): ParsedCheckFinding[] {
  const findings: ParsedCheckFinding[] = [];
  const lines = output.split(/\r?\n/);

  for (const rawLine of lines) {
    const parsed = parseGenericDiagnosticLine(rawLine, repoPath);
    if (parsed !== null) {
      findings.push(parsed);
    }
  }

  return findings;
}

async function resolveTscCommand(repoPath: string): Promise<{ command: string; args: string[] }> {
  const localTscScript = path.join(repoPath, "node_modules", "typescript", "bin", "tsc");
  if (await pathExists(localTscScript)) {
    return {
      command: process.execPath,
      args: [localTscScript, "--noEmit", "--pretty", "false"],
    };
  }

  if (process.platform !== "win32") {
    const localBin = path.join(repoPath, "node_modules", ".bin", "tsc");
    if (await pathExists(localBin)) {
      return {
        command: localBin,
        args: ["--noEmit", "--pretty", "false"],
      };
    }
  }

  return {
    command: "tsc",
    args: ["--noEmit", "--pretty", "false"],
  };
}

export async function detectCheckPreset(repoPath: string): Promise<DetectedCheckPreset | null> {
  const resolved = path.resolve(repoPath);

  if (await pathExists(path.join(resolved, "tsconfig.json"))) {
    const tscSpec = await resolveTscCommand(resolved);
    return {
      preset: "tsc",
      command: tscSpec.command,
      args: tscSpec.args,
    };
  }

  const hasPytestConfig =
    (await pathExists(path.join(resolved, "pytest.ini"))) ||
    (await pathExists(path.join(resolved, "pyproject.toml"))) ||
    (await isDir(path.join(resolved, "tests")));

  if (hasPytestConfig) {
    return {
      preset: "pytest",
      command: "pytest",
      args: ["-q", "--tb=short"],
    };
  }

  return null;
}

export function buildLocalCheckFingerprint(finding: ParsedCheckFinding, preset: string): string {
  const normalizedMsg = finding.message.replace(/\s+/g, " ").trim();
  const msgHash = shortSha256(normalizedMsg, 12);
  const rule = finding.ruleId ?? "check";
  const line = finding.line ?? 0;
  return `check:${preset}:${rule}:${finding.filePath}:${line}:${msgHash}`;
}

export class LocalCheckScout implements Scout {
  readonly name = "local-check";
  readonly source = WORK_ITEM_SOURCES.check;
  private readonly options: LocalCheckScoutOptions;

  constructor(options: LocalCheckScoutOptions = {}) {
    this.options = options;
  }

  private async resolveExecutionSpec(
    repoPath: string,
  ): Promise<{ preset: string; command: string; args: string[] }> {
    const preset = this.options.preset ?? CHECK_PRESETS.auto;

    if (preset === CHECK_PRESETS.custom) {
      const cmd = this.options.command?.trim() ?? "";
      if (cmd.length === 0) {
        throw new Error('LocalCheckScout preset "custom" requires a non-empty "command" option.');
      }
      return {
        preset: CHECK_PRESETS.custom,
        command: cmd,
        args: [...(this.options.args ?? [])],
      };
    }

    if (preset === CHECK_PRESETS.tsc) {
      if (this.options.command !== undefined && this.options.command.trim().length > 0) {
        return {
          preset: CHECK_PRESETS.tsc,
          command: this.options.command.trim(),
          args: [...(this.options.args ?? ["--noEmit", "--pretty", "false"])],
        };
      }
      const tscSpec = await resolveTscCommand(repoPath);
      return {
        preset: CHECK_PRESETS.tsc,
        command: tscSpec.command,
        args: this.options.args !== undefined ? [...this.options.args] : tscSpec.args,
      };
    }

    if (preset === CHECK_PRESETS.pytest) {
      return {
        preset: CHECK_PRESETS.pytest,
        command: this.options.command?.trim() || "pytest",
        args: [...(this.options.args ?? ["-q", "--tb=short"])],
      };
    }

    // auto
    const detected = await detectCheckPreset(repoPath);
    if (detected === null) {
      throw new Error(
        `Could not auto-detect a local check preset in "${repoPath}" (no tsconfig.json, pytest.ini, pyproject.toml, or tests/ found). Specify --check-preset custom --check-cmd <bin>.`,
      );
    }
    return {
      preset: detected.preset,
      command: this.options.command?.trim() || detected.command,
      args: this.options.args !== undefined ? [...this.options.args] : detected.args,
    };
  }

  private parseOutputByPreset(
    preset: string,
    combinedOutput: string,
    repoPath: string,
  ): ParsedCheckFinding[] {
    let findings: ParsedCheckFinding[] = [];
    if (preset === CHECK_PRESETS.tsc) {
      findings = parseTscOutput(combinedOutput, repoPath);
    } else if (preset === CHECK_PRESETS.pytest) {
      findings = parsePytestOutput(combinedOutput, repoPath);
    }

    if (findings.length === 0) {
      findings = parseGenericDiagnostics(combinedOutput, repoPath);
    }

    return findings;
  }

  async discover(ctx: ScoutContext): Promise<NewWorkItemInput[]> {
    const repoPath = path.resolve(ctx.repoPath);
    const spec = await this.resolveExecutionSpec(repoPath);
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const maxFindings = this.options.maxFindings ?? DEFAULT_MAX_FINDINGS;
    const rawBaseEnv = this.options.env ?? process.env;
    const strippedEnv = buildWorkerEnv(rawBaseEnv);

    if (ctx.signal?.aborted) {
      throw new Error("Local check scan was aborted before launch.");
    }

    const result = await runSubprocess({
      command: spec.command,
      args: spec.args,
      cwd: repoPath,
      env: strippedEnv,
      rawBaseEnv,
      timeoutMs,
      maxOutputBytes,
      signal: ctx.signal,
      spawnImpl: this.options.spawnImpl,
      enoentMessage: `Local check tool "${spec.command}" was not found in PATH. Install it or specify --check-cmd.`,
      spawnErrorPrefix: `Failed to run local check "${spec.command}"`,
    });

    if (result.aborted) {
      throw new Error(`Local check "${spec.command}" was cancelled by caller signal.`);
    }
    if (result.timedOut) {
      throw new Error(`Local check "${spec.command}" timed out after ${timeoutMs}ms.`);
    }
    if (result.exitCode === 0) {
      return [];
    }

    const exitCode = result.exitCode;
    const combined = [result.stdout.trim(), result.stderr.trim()]
      .filter((part) => part.length > 0)
      .join("\n");
    const redactedCombined = redactSensitiveText(combined, [], rawBaseEnv);

    const parsed = this.parseOutputByPreset(spec.preset, redactedCombined, repoPath);

    if (parsed.length === 0) {
      const tailSnippet = redactedCombined.slice(-600) || `Exited with code ${String(exitCode)}.`;
      const fallbackFinding: ParsedCheckFinding = {
        filePath: ".",
        ruleId: `${spec.preset}:exit_${String(exitCode ?? "unknown")}`,
        message: `Local check (${spec.preset}) failed with exit code ${String(exitCode)}`,
        severity: WORK_ITEM_SEVERITIES.high,
        type: WORK_ITEM_TYPES.reliability,
      };

      return [
        {
          fingerprint: buildLocalCheckFingerprint(fallbackFinding, spec.preset),
          source: WORK_ITEM_SOURCES.check,
          type: fallbackFinding.type,
          severity: fallbackFinding.severity,
          title: `[${spec.preset}] Check exited with code ${String(exitCode)}`,
          description: `Local check command "${spec.command}" failed (exit ${String(exitCode)}):\n${tailSnippet}`,
          filePath: ".",
          ruleId: fallbackFinding.ruleId,
          metadata: {
            preset: spec.preset,
            command: spec.command,
            exitCode,
            ruleId: fallbackFinding.ruleId,
          },
        },
      ];
    }

    return parsed.slice(0, maxFindings).map((finding) => {
      const location =
        finding.line !== undefined ? `${finding.filePath}:${finding.line}` : finding.filePath;
      const rulePrefix = finding.ruleId ? `[${finding.ruleId}] ` : `[${spec.preset}] `;

      const input: NewWorkItemInput = {
        fingerprint: buildLocalCheckFingerprint(finding, spec.preset),
        source: WORK_ITEM_SOURCES.check,
        type: finding.type,
        severity: finding.severity,
        title: `${rulePrefix}${finding.message}`,
        description: `Local check (${spec.preset}) reported an issue at ${location}: ${finding.message}`,
        filePath: finding.filePath,
        metadata: {
          preset: spec.preset,
          command: spec.command,
          exitCode,
          ruleId: finding.ruleId ?? spec.preset,
        },
      };

      if (finding.line !== undefined) {
        input.line = finding.line;
      }
      if (finding.ruleId !== undefined) {
        input.ruleId = finding.ruleId;
      }

      return input;
    });
  }
}
