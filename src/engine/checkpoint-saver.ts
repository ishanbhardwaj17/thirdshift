import { createHash } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { atomicWriteJson, readJsonSafe } from "../utils/atomic-fs.ts";

const CHECKPOINT_SCHEMA_VERSION = 1;
const MAX_SAFE_PREFIX_LENGTH = 48;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const PATH_TRAVERSAL_SEGMENT = /(^|[\\/])\.\.([\\/]|$)/;

export type CheckpointErrorCode =
  | "CORRUPT_STATE"
  | "UNSUPPORTED_VERSION"
  | "INVALID_THREAD_ID"
  | "NOT_FOUND";

export interface StoredCheckpointRecord<TCheckpoint = AgentWorkflowCheckpoint> {
  version: 1;
  threadId: string;
  runId: string;
  updatedAt: string;
  checkpoint: TCheckpoint;
  metadata?: Record<string, unknown>;
}

export interface CheckpointSummary {
  threadId: string;
  runId: string;
  updatedAt: string;
}

export interface CheckpointSaverOptions {
  clock?: () => Date;
}

export class CheckpointError extends Error {
  readonly code: CheckpointErrorCode;

  constructor(message: string, code: CheckpointErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CheckpointError";
    this.code = code;
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function sanitizeThreadId(threadId: string): string {
  if (typeof threadId !== "string" || threadId.trim().length === 0) {
    throw new CheckpointError("Thread ID must be a non-empty string.", "INVALID_THREAD_ID");
  }

  const trimmed = threadId.trim();
  if (trimmed === "." || trimmed === ".." || PATH_TRAVERSAL_SEGMENT.test(trimmed)) {
    throw new CheckpointError(
      `Invalid thread ID "${trimmed}": path traversal segments are not allowed.`,
      "INVALID_THREAD_ID",
    );
  }

  const digest = createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 16);
  const sanitizedChars = trimmed.replace(/[^A-Za-z0-9._-]/g, "_");
  let start = 0;
  while (start < sanitizedChars.length && sanitizedChars[start] === ".") {
    start += 1;
  }
  let end = sanitizedChars.length;
  while (end > start && sanitizedChars[end - 1] === ".") {
    end -= 1;
  }
  const replaced = sanitizedChars.slice(start, end).slice(0, MAX_SAFE_PREFIX_LENGTH);

  let prefix = replaced.length > 0 ? replaced : "thread";
  if (WINDOWS_RESERVED_NAME.test(prefix)) {
    prefix = `t_${prefix}`;
  }

  return `${prefix}--${digest}`;
}

function isValidCheckpointShape(value: unknown): value is AgentWorkflowCheckpoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AgentWorkflowCheckpoint>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.phase === "string" &&
    typeof candidate.superstep === "number" &&
    Array.isArray(candidate.completedNodeIds) &&
    Array.isArray(candidate.nextNodeIds) &&
    typeof candidate.state === "object" &&
    candidate.state !== null
  );
}

function parseStoredCheckpoint(
  raw: unknown,
  filePath: string,
): StoredCheckpointRecord<AgentWorkflowCheckpoint> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CheckpointError(
      `Invalid checkpoint file "${filePath}": expected a JSON object.`,
      "CORRUPT_STATE",
    );
  }

  const candidate = raw as Partial<StoredCheckpointRecord<AgentWorkflowCheckpoint>>;
  if (candidate.version !== CHECKPOINT_SCHEMA_VERSION) {
    throw new CheckpointError(
      `Unsupported checkpoint schema version "${String(candidate.version)}" in "${filePath}". Expected version ${CHECKPOINT_SCHEMA_VERSION}.`,
      "UNSUPPORTED_VERSION",
    );
  }

  if (
    typeof candidate.threadId !== "string" ||
    typeof candidate.runId !== "string" ||
    typeof candidate.updatedAt !== "string" ||
    !isValidCheckpointShape(candidate.checkpoint)
  ) {
    throw new CheckpointError(
      `Malformed checkpoint record in "${filePath}".`,
      "CORRUPT_STATE",
    );
  }

  return structuredClone(candidate as StoredCheckpointRecord<AgentWorkflowCheckpoint>);
}

export class CheckpointSaver {
  readonly checkpointsDir: string;
  private readonly clock: () => Date;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(stateDir: string, options: CheckpointSaverOptions = {}) {
    this.checkpointsDir = path.join(path.resolve(stateDir), "checkpoints");
    this.clock = options.clock ?? (() => new Date());
  }

  getFilePath(threadId: string): string {
    const safeId = sanitizeThreadId(threadId);
    return path.join(this.checkpointsDir, `${safeId}.json`);
  }

  private async serializeWrite<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.writeChain;
    let releaseWrite: () => void = () => undefined;
    this.writeChain = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });

    await previous;
    try {
      return await task();
    } finally {
      releaseWrite();
    }
  }

  async save(
    threadId: string,
    runId: string,
    checkpoint: AgentWorkflowCheckpoint,
    metadata?: Record<string, unknown>,
  ): Promise<StoredCheckpointRecord<AgentWorkflowCheckpoint>> {
    const filePath = this.getFilePath(threadId);
    const trimmedThreadId = threadId.trim();

    if (typeof runId !== "string" || runId.trim().length === 0) {
      throw new CheckpointError("Run ID must be a non-empty string.", "CORRUPT_STATE");
    }

    return this.serializeWrite(async () => {
      const record: StoredCheckpointRecord<AgentWorkflowCheckpoint> = {
        version: CHECKPOINT_SCHEMA_VERSION,
        threadId: trimmedThreadId,
        runId: runId.trim(),
        updatedAt: this.clock().toISOString(),
        checkpoint: structuredClone(checkpoint),
      };

      if (metadata !== undefined) {
        record.metadata = structuredClone(metadata);
      }

      await atomicWriteJson(filePath, record);
      return structuredClone(record);
    });
  }

  async load(threadId: string): Promise<StoredCheckpointRecord<AgentWorkflowCheckpoint> | null> {
    const filePath = this.getFilePath(threadId);
    let raw: unknown;

    try {
      raw = await readJsonSafe<unknown>(filePath, null);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CheckpointError(
        `Failed to load checkpoint from "${filePath}": ${reason}`,
        "CORRUPT_STATE",
        { cause: error },
      );
    }

    if (raw === null) {
      return null;
    }

    return parseStoredCheckpoint(raw, filePath);
  }

  async list(): Promise<CheckpointSummary[]> {
    let entries: string[];
    try {
      entries = await readdir(this.checkpointsDir);
    } catch (error: unknown) {
      if (getErrorCode(error) === "ENOENT") {
        return [];
      }
      throw error;
    }

    const summaries: CheckpointSummary[] = [];
    for (const fileName of entries) {
      if (!fileName.endsWith(".json")) {
        continue;
      }

      const filePath = path.join(this.checkpointsDir, fileName);
      let raw: unknown;
      try {
        raw = await readJsonSafe<unknown>(filePath, null);
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new CheckpointError(
          `Failed to read checkpoint "${filePath}": ${reason}`,
          "CORRUPT_STATE",
          { cause: error },
        );
      }

      if (raw !== null) {
        const record = parseStoredCheckpoint(raw, filePath);
        summaries.push({
          threadId: record.threadId,
          runId: record.runId,
          updatedAt: record.updatedAt,
        });
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  async remove(threadId: string): Promise<boolean> {
    const filePath = this.getFilePath(threadId);
    return this.serializeWrite(async () => {
      try {
        await unlink(filePath);
        return true;
      } catch (error: unknown) {
        if (getErrorCode(error) === "ENOENT") {
          return false;
        }
        throw error;
      }
    });
  }
}
