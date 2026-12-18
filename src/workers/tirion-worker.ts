import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { atomicWriteFile } from "../utils/atomic-fs.ts";
import {
  WORKER_STATUSES,
  type AgentWorker,
  type WorkerResult,
  type WorkerStatus,
  type WorkerTask,
} from "./agent-worker.ts";

export const TIRION_ACCESS_LEVELS = {
  manual: "manual",
  workspace: "workspace",
  auto: "auto",
  full: "full",
} as const;

export type TirionAccessLevel =
  (typeof TIRION_ACCESS_LEVELS)[keyof typeof TIRION_ACCESS_LEVELS];

export const TIRION_PERMISSION_MODES = {
  failOnAsk: "fail-on-ask",
  allowAndRecord: "allow-and-record",
  autoApproveAsk: "auto-approve-ask",
} as const;

export type TirionPermissionMode =
  (typeof TIRION_PERMISSION_MODES)[keyof typeof TIRION_PERMISSION_MODES];

export interface TirionWorkerOptions {
  command?: string;
  access?: TirionAccessLevel;
  permissionMode?: TirionPermissionMode;
  providerProfile?: string;
  inProcess?: boolean;
  effort?: string;
  model?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  maxOutputBytes?: number;
  redactPatterns?: ReadonlyArray<string | RegExp>;
}

export interface TirionCommandSpec {
  args: string[];
  stdin?: string;
}

export interface ParsedTirionResult {
  ok: boolean;
  status: WorkerStatus;
  summary: string;
  costUsd?: number;
  sessionId?: string;
  error?: string;
}

const DEFAULT_COMMAND = "tirion";
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const SENSITIVE_ENV_KEY_PATTERN = /(TOKEN|SECRET|API_KEY|PASSWORD)$/i;
const BUILTIN_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:squ|gsk|ghp|gho|github_pat)_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi,
];
const PERMISSION_DENIED_PATTERN =
  /fail-on-ask|permission[_ ]denied|approval required|denied approval|needs approval/i;
const QUOTA_EXCEEDED_PATTERN =
  /resource_exhausted|quota[_ ]exceeded|exceeded your current quota|insufficient_quota|daily[_ -]?quota|rate[_ -]?limit.*quota|quota.*rate[_ -]?limit|billing hard limit/i;

function collectSecretValues(env?: NodeJS.ProcessEnv): string[] {
  if (env === undefined) {
    return [];
  }
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value === "string" &&
      value.trim().length >= 6 &&
      SENSITIVE_ENV_KEY_PATTERN.test(key)
    ) {
      values.push(value.trim());
    }
  }
  return values;
}

export function redactSensitiveText(
  input: string,
  extraPatterns: ReadonlyArray<string | RegExp> = [],
  env?: NodeJS.ProcessEnv,
): string {
  let output = input;

  for (const pattern of BUILTIN_SECRET_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]");
  }

  for (const secret of collectSecretValues(env)) {
    output = output.split(secret).join("[REDACTED]");
  }

  for (const custom of extraPatterns) {
    if (typeof custom === "string") {
      if (custom.length > 0) {
        output = output.split(custom).join("[REDACTED]");
      }
    } else {
      output = output.replace(custom, "[REDACTED]");
    }
  }

  return output;
}

export function buildTirionArgs(
  task: WorkerTask,
  options: TirionWorkerOptions = {},
): TirionCommandSpec {
  const permissionMode = options.permissionMode ?? TIRION_PERMISSION_MODES.failOnAsk;
  const timeoutSeconds = Math.max(1, Math.ceil(task.timeoutMs / 1000));

  const args: string[] = [
    "--cd",
    task.repoPath,
    "--prompt",
    "-",
    "--format",
    "result-json",
    "--quiet",
    "--prompt-permission-mode",
    permissionMode,
    "--timeout",
    String(timeoutSeconds),
  ];

  if (options.inProcess !== false) {
    args.push("--in-process");
  }
  if (options.access !== undefined) {
    args.push("--access", options.access);
  }
  if (options.providerProfile !== undefined && options.providerProfile.trim().length > 0) {
    args.push("--build-provider-profile", options.providerProfile.trim());
  }
  if (options.model !== undefined && options.model.trim().length > 0) {
    args.push("--build-base-model", options.model.trim());
  }
  if (options.effort !== undefined && options.effort.trim().length > 0) {
    args.push("--reasoning-effort", options.effort.trim());
  }

  return {
    args,
    stdin: task.prompt,
  };
}

function tryParseJsonObject(candidate: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function extractResultJsonObject(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const direct = tryParseJsonObject(trimmed);
  if (direct !== null) {
    return direct;
  }

  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const cleaned = line.trim();
    if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
      const parsed = tryParseJsonObject(cleaned);
      if (parsed !== null) {
        return parsed;
      }
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParseJsonObject(trimmed.slice(firstBrace, lastBrace + 1));
  }

  return null;
}

function readOptionalString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function readOptionalCost(record: Record<string, unknown>): number | undefined {
  const direct = record.cost_usd ?? record.costUsd ?? record.total_cost_usd;
  if (typeof direct === "number" && Number.isFinite(direct)) {
    return direct;
  }

  const usage = record.usage;
  if (typeof usage === "object" && usage !== null && !Array.isArray(usage)) {
    const usageRecord = usage as Record<string, unknown>;
    const nested = usageRecord.cost_usd ?? usageRecord.costUsd ?? usageRecord.total_cost_usd;
    if (typeof nested === "number" && Number.isFinite(nested)) {
      return nested;
    }
  }

  return undefined;
}

function classifyFailureStatus(
  exitCode: number | null,
  combinedDiagnostic: string,
  payload: Record<string, unknown> | null,
): WorkerStatus {
  if (exitCode === 143) {
    return WORKER_STATUSES.timed_out;
  }
  if (exitCode === 130) {
    return WORKER_STATUSES.cancelled;
  }

  const classification =
    payload !== null
      ? readOptionalString(payload, ["exit_classification", "outcome", "status", "error_code"])
      : undefined;

  const refusedBeforeTokens = payload !== null && payload.refused_before_tokens === true;
  const isQuotaError =
    QUOTA_EXCEEDED_PATTERN.test(combinedDiagnostic) ||
    (classification !== undefined && QUOTA_EXCEEDED_PATTERN.test(classification)) ||
    (refusedBeforeTokens &&
      (/quota|rate[_ -]?limit|exhausted|credit|budget/i.test(combinedDiagnostic) ||
        combinedDiagnostic.length === 0));

  if (isQuotaError) {
    return WORKER_STATUSES.quota_exceeded;
  }

  if (
    PERMISSION_DENIED_PATTERN.test(combinedDiagnostic) ||
    (classification !== undefined && PERMISSION_DENIED_PATTERN.test(classification))
  ) {
    return WORKER_STATUSES.permission_denied;
  }

  return WORKER_STATUSES.failed;
}

export function parseTirionResult(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  redactPatterns: ReadonlyArray<string | RegExp> = [],
  env?: NodeJS.ProcessEnv,
): ParsedTirionResult {
  const payload = extractResultJsonObject(stdout);
  const rawSummary =
    payload !== null
      ? readOptionalString(payload, [
          "answer",
          "final_message",
          "summary",
          "message",
          "result",
          "output",
        ])
      : undefined;
  const rawError =
    payload !== null
      ? readOptionalString(payload, ["error", "error_message", "failure_reason"])
      : undefined;

  const costUsd = payload !== null ? readOptionalCost(payload) : undefined;
  const sessionId =
    payload !== null ? readOptionalString(payload, ["session_id", "sessionId"]) : undefined;

  const explicitFailure =
    payload !== null &&
    (payload.ok === false ||
      payload.refused_before_tokens === true ||
      payload.status === "failed" ||
      payload.status === "error" ||
      payload.outcome === "failed");

  const succeeded = exitCode === 0 && !explicitFailure;
  const combinedDiagnostic = [rawError ?? "", stderr.trim(), stdout.trim()]
    .filter((part) => part.length > 0)
    .join(" | ");

  const status: WorkerStatus = succeeded
    ? WORKER_STATUSES.succeeded
    : classifyFailureStatus(exitCode, combinedDiagnostic, payload);

  const fallbackSummary = succeeded
    ? stdout.trim().slice(0, 400) || "Tirion completed successfully."
    : rawError ?? (stderr.trim().slice(0, 400) || `Tirion exited with code ${String(exitCode)}.`);

  const summary = redactSensitiveText(rawSummary ?? fallbackSummary, redactPatterns, env);
  const parsedResult: ParsedTirionResult = {
    ok: succeeded,
    status,
    summary,
  };

  if (costUsd !== undefined) {
    parsedResult.costUsd = costUsd;
  }
  if (sessionId !== undefined) {
    parsedResult.sessionId = sessionId;
  }
  if (!succeeded) {
    const errorMessage = rawError ?? (stderr.trim() || `Tirion exited with code ${String(exitCode)}.`);
    parsedResult.error = redactSensitiveText(errorMessage.slice(0, 1000), redactPatterns, env);
  }

  return parsedResult;
}

class BoundedBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private byteLength = 0;
  private truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(64, maxBytes);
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

function terminateProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) {
    return;
  }

  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        child.kill();
      });
      return;
    } catch {
      child.kill();
      return;
    }
  }

  child.kill("SIGTERM");
}

export class TirionWorker implements AgentWorker {
  readonly name = "tirion";
  private readonly options: TirionWorkerOptions;

  constructor(options: TirionWorkerOptions = {}) {
    this.options = options;
  }

  async run(task: WorkerTask): Promise<WorkerResult> {
    const startedAt = Date.now();
    if (task.signal?.aborted) {
      return {
        status: WORKER_STATUSES.cancelled,
        exitCode: null,
        summary: "Worker task cancelled before launch.",
        durationMs: 0,
        error: "Worker task cancelled before launch.",
      };
    }

    const command = this.options.command ?? DEFAULT_COMMAND;
    const spawnFn = this.options.spawnImpl ?? spawn;
    const maxOutputBytes = this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const redactPatterns = this.options.redactPatterns ?? [];
    const effectiveEnv = this.options.env ?? process.env;
    const { args, stdin } = buildTirionArgs(task, this.options);

    const stdoutBuf = new BoundedBuffer(maxOutputBytes);
    const stderrBuf = new BoundedBuffer(maxOutputBytes);

    let timedOut = false;
    let cancelled = false;
    let spawnError: Error | null = null;

    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawnFn(command, args, {
        cwd: task.repoPath,
        env: effectiveEnv,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        terminateProcessTree(child);
      }, task.timeoutMs);

      const onAbort = () => {
        cancelled = true;
        terminateProcessTree(child);
      };
      task.signal?.addEventListener("abort", onAbort, { once: true });

      const cleanupListeners = () => {
        clearTimeout(timeoutHandle);
        task.signal?.removeEventListener("abort", onAbort);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf.append(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf.append(chunk);
      });

      if (child.stdin !== null && stdin !== undefined) {
        child.stdin.on("error", () => {
          // Child may exit before consuming stdin; ignore broken pipe.
        });
        child.stdin.end(stdin, "utf8");
      }

      child.once("error", (error: Error) => {
        spawnError = error;
        cleanupListeners();
        resolve(null);
      });

      child.once("close", (code: number | null) => {
        cleanupListeners();
        resolve(code);
      });
    });

    const durationMs = Date.now() - startedAt;
    const stdoutText = stdoutBuf.toString();
    const stderrText = stderrBuf.toString();

    let rawOutputPath: string | undefined;
    if (task.transcriptPath !== undefined) {
      const resolvedTranscript = path.resolve(task.transcriptPath);
      const transcriptBody = redactSensitiveText(
        [
          `# Tirion Transcript`,
          `workItemId: ${task.workItem.id}`,
          `exitCode: ${String(exitCode)}`,
          `durationMs: ${durationMs}`,
          "",
          "## stdout",
          stdoutText,
          "",
          "## stderr",
          stderrText,
          "",
        ].join("\n"),
        redactPatterns,
        effectiveEnv,
      );
      await atomicWriteFile(resolvedTranscript, transcriptBody);
      rawOutputPath = resolvedTranscript;
    }

    if (spawnError !== null) {
      const safeMessage = redactSensitiveText(
        (spawnError as Error).message,
        redactPatterns,
        effectiveEnv,
      );
      return {
        status: WORKER_STATUSES.failed,
        exitCode: null,
        summary: `Failed to spawn Tirion: ${safeMessage}`,
        durationMs,
        rawOutputPath,
        error: safeMessage,
      };
    }

    if (cancelled) {
      return {
        status: WORKER_STATUSES.cancelled,
        exitCode,
        summary: "Tirion run cancelled by caller.",
        durationMs,
        rawOutputPath,
        error: "Tirion run cancelled by caller.",
      };
    }

    if (timedOut) {
      return {
        status: WORKER_STATUSES.timed_out,
        exitCode,
        summary: `Tirion timed out after ${task.timeoutMs}ms.`,
        durationMs,
        rawOutputPath,
        error: `Tirion timed out after ${task.timeoutMs}ms.`,
      };
    }

    const parsed = parseTirionResult(stdoutText, stderrText, exitCode, redactPatterns, effectiveEnv);
    const result: WorkerResult = {
      status: parsed.status,
      exitCode,
      summary: parsed.summary,
      durationMs,
    };

    if (parsed.costUsd !== undefined) {
      result.costUsd = parsed.costUsd;
    }
    if (parsed.sessionId !== undefined) {
      result.sessionId = parsed.sessionId;
    }
    if (rawOutputPath !== undefined) {
      result.rawOutputPath = rawOutputPath;
    }
    if (parsed.error !== undefined) {
      result.error = parsed.error;
    }

    return result;
  }
}
