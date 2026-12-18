import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { sanitizeThreadId } from "../engine/checkpoint-saver.ts";
import { redactSensitiveText } from "../workers/tirion-worker.ts";

export const SHIFT_EVENT_TYPES = {
  shiftStarted: "shift.started",
  scanCompleted: "scan.completed",
  itemResumed: "item.resumed",
  itemSucceeded: "item.succeeded",
  itemSkipped: "item.skipped",
  itemFailed: "item.failed",
  shiftStopped: "shift.stopped",
  shiftFinished: "shift.finished",
} as const;

export type ShiftEventType = (typeof SHIFT_EVENT_TYPES)[keyof typeof SHIFT_EVENT_TYPES];

export interface ShiftEvent {
  ts: string;
  shiftId: string;
  type: ShiftEventType;
  workItemId?: string;
  threadId?: string;
  message: string;
  data?: Record<string, unknown>;
}

export type NewShiftEventInput = Omit<ShiftEvent, "ts" | "shiftId"> & {
  ts?: string;
};

export interface ShiftEventLogOptions {
  runsDir: string;
  shiftId: string;
  clock?: () => Date;
  env?: NodeJS.ProcessEnv;
  redactPatterns?: ReadonlyArray<string | RegExp>;
}

const VALID_EVENT_TYPES = new Set<string>(Object.values(SHIFT_EVENT_TYPES));

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function redactValueDeep(
  value: unknown,
  patterns: ReadonlyArray<string | RegExp>,
  env: NodeJS.ProcessEnv,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactSensitiveText(value, patterns, env);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValueDeep(item, patterns, env, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry !== undefined) {
      sanitized[key] = redactValueDeep(entry, patterns, env, seen);
    }
  }
  return sanitized;
}

function parseEventLine(line: string, lineNumber: number, filePath: string): ShiftEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Corrupt JSONL at line ${lineNumber} in "${filePath}": ${reason}`, {
      cause: error,
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Malformed event object at line ${lineNumber} in "${filePath}".`);
  }

  const candidate = parsed as Partial<ShiftEvent>;
  if (
    typeof candidate.ts !== "string" ||
    typeof candidate.shiftId !== "string" ||
    typeof candidate.type !== "string" ||
    !VALID_EVENT_TYPES.has(candidate.type) ||
    typeof candidate.message !== "string"
  ) {
    throw new Error(`Invalid ShiftEvent fields at line ${lineNumber} in "${filePath}".`);
  }

  return candidate as ShiftEvent;
}

export async function readShiftEvents(filePath: string): Promise<ShiftEvent[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }

  const events: ShiftEvent[] = [];
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.length === 0) {
      continue;
    }
    events.push(parseEventLine(trimmed, i + 1, filePath));
  }

  return events;
}

export class ShiftEventLog {
  readonly shiftId: string;
  readonly filePath: string;
  private readonly clock: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly redactPatterns: ReadonlyArray<string | RegExp>;
  private writeChain: Promise<void> = Promise.resolve();
  private dirEnsured = false;

  constructor(options: ShiftEventLogOptions) {
    this.shiftId = options.shiftId.trim();
    this.filePath = path.join(
      path.resolve(options.runsDir),
      "events",
      `${sanitizeThreadId(this.shiftId)}.jsonl`,
    );
    this.clock = options.clock ?? (() => new Date());
    this.env = options.env ?? process.env;
    this.redactPatterns = options.redactPatterns ?? [];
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

  async append(input: NewShiftEventInput): Promise<ShiftEvent> {
    const event: ShiftEvent = {
      ts: input.ts ?? this.clock().toISOString(),
      shiftId: this.shiftId,
      type: input.type,
      message: redactSensitiveText(input.message, this.redactPatterns, this.env),
    };

    if (input.workItemId !== undefined) {
      event.workItemId = input.workItemId;
    }
    if (input.threadId !== undefined) {
      event.threadId = input.threadId;
    }
    if (input.data !== undefined) {
      event.data = redactValueDeep(
        input.data,
        this.redactPatterns,
        this.env,
        new WeakSet<object>(),
      ) as Record<string, unknown>;
    }

    return this.serializeWrite(async () => {
      if (!this.dirEnsured) {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        this.dirEnsured = true;
      }
      await appendFile(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
      return structuredClone(event);
    });
  }

  async readAll(): Promise<ShiftEvent[]> {
    await this.writeChain;
    return readShiftEvents(this.filePath);
  }
}
