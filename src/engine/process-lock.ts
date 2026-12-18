import { mkdir, open, readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const LOCK_ERROR_CODES = {
  LOCKED: "LOCKED",
  INVALID_LOCK: "INVALID_LOCK",
  RELEASE_FAILED: "RELEASE_FAILED",
} as const;

export type LockErrorCode = (typeof LOCK_ERROR_CODES)[keyof typeof LOCK_ERROR_CODES];

export interface LockInfo {
  pid: number;
  acquiredAt: string;
  command: string;
  hostname: string;
}

export interface ProcessLockOptions {
  pid?: number;
  hostname?: string;
  isPidAliveImpl?: (pid: number) => boolean;
  clock?: () => Date;
}

export class LockError extends Error {
  readonly code: LockErrorCode;

  constructor(message: string, code: LockErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LockError";
    this.code = code;
  }
}

const MAX_ACQUIRE_ATTEMPTS = 5;
const MAX_UNLINK_ATTEMPTS = 5;
const BASE_RETRY_DELAY_MS = 25;
const RETRYABLE_UNLINK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = getErrorCode(error);
    if (code === "EPERM") {
      return true;
    }
    return false;
  }
}

async function unlinkWithWindowsRetry(filePath: string): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_UNLINK_ATTEMPTS; attempt += 1) {
    try {
      await unlink(filePath);
      return true;
    } catch (error: unknown) {
      const code = getErrorCode(error);
      if (code === "ENOENT") {
        return false;
      }
      const isRetryable = code !== undefined && RETRYABLE_UNLINK_CODES.has(code);
      if (!isRetryable || attempt === MAX_UNLINK_ATTEMPTS) {
        throw error;
      }
      await sleep(BASE_RETRY_DELAY_MS * attempt);
    }
  }
  return false;
}

function parseLockInfo(raw: string, filePath: string): LockInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    throw new LockError(`Corrupt lockfile "${filePath}".`, LOCK_ERROR_CODES.INVALID_LOCK, {
      cause: error,
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LockError(`Invalid lockfile "${filePath}": expected JSON object.`, LOCK_ERROR_CODES.INVALID_LOCK);
  }

  const candidate = parsed as Partial<LockInfo>;
  if (
    typeof candidate.pid !== "number" ||
    !Number.isInteger(candidate.pid) ||
    candidate.pid <= 0 ||
    typeof candidate.acquiredAt !== "string" ||
    typeof candidate.command !== "string" ||
    typeof candidate.hostname !== "string"
  ) {
    throw new LockError(`Malformed lockfile "${filePath}".`, LOCK_ERROR_CODES.INVALID_LOCK);
  }

  return {
    pid: candidate.pid,
    acquiredAt: candidate.acquiredAt,
    command: candidate.command,
    hostname: candidate.hostname,
  };
}

export class ProcessLock {
  readonly lockPath: string;
  private readonly pid: number;
  private readonly hostname: string;
  private readonly isPidAliveImpl: (pid: number) => boolean;
  private readonly clock: () => Date;

  constructor(stateDir: string, options: ProcessLockOptions = {}) {
    this.lockPath = path.join(path.resolve(stateDir), ".lock");
    this.pid = options.pid ?? process.pid;
    this.hostname = options.hostname ?? os.hostname();
    this.isPidAliveImpl = options.isPidAliveImpl ?? isPidAlive;
    this.clock = options.clock ?? (() => new Date());
  }

  async read(): Promise<LockInfo | null> {
    let raw: string;
    try {
      raw = await readFile(this.lockPath, "utf8");
    } catch (error: unknown) {
      if (getErrorCode(error) === "ENOENT") {
        return null;
      }
      throw error;
    }
    return parseLockInfo(raw, this.lockPath);
  }

  private async readSafelyForContention(): Promise<LockInfo | null> {
    try {
      return await this.read();
    } catch (error: unknown) {
      if (error instanceof LockError && error.code === LOCK_ERROR_CODES.INVALID_LOCK) {
        return null;
      }
      return null;
    }
  }

  async acquire(command = "thirdshift"): Promise<LockInfo> {
    await mkdir(path.dirname(this.lockPath), { recursive: true });

    for (let attempt = 1; attempt <= MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
      const info: LockInfo = {
        pid: this.pid,
        acquiredAt: this.clock().toISOString(),
        command,
        hostname: this.hostname,
      };

      try {
        const handle = await open(this.lockPath, "wx");
        try {
          await handle.writeFile(`${JSON.stringify(info, null, 2)}\n`, "utf8");
        } finally {
          await handle.close();
        }
        return info;
      } catch (error: unknown) {
        if (getErrorCode(error) !== "EEXIST") {
          throw error;
        }

        const existing = await this.readSafelyForContention();
        if (existing !== null && this.isPidAliveImpl(existing.pid)) {
          throw new LockError(
            `State directory is locked by live PID ${existing.pid} (command: "${existing.command}", acquiredAt: ${existing.acquiredAt}).`,
            LOCK_ERROR_CODES.LOCKED,
          );
        }

        // Existing lock is stale (dead PID) or corrupt/unreadable: reclaim safely.
        await unlinkWithWindowsRetry(this.lockPath);
      }
    }

    throw new LockError(
      `Unable to acquire lockfile "${this.lockPath}" after ${MAX_ACQUIRE_ATTEMPTS} attempts.`,
      LOCK_ERROR_CODES.LOCKED,
    );
  }

  async release(): Promise<boolean> {
    let existing: LockInfo | null;
    try {
      existing = await this.read();
    } catch (error: unknown) {
      if (error instanceof LockError && error.code === LOCK_ERROR_CODES.INVALID_LOCK) {
        existing = null;
      } else {
        throw new LockError(
          `Failed to inspect lockfile "${this.lockPath}" during release.`,
          LOCK_ERROR_CODES.RELEASE_FAILED,
          { cause: error },
        );
      }
    }

    if (existing !== null && existing.pid !== this.pid) {
      return false;
    }

    try {
      return await unlinkWithWindowsRetry(this.lockPath);
    } catch (error: unknown) {
      throw new LockError(
        `Failed to release lockfile "${this.lockPath}".`,
        LOCK_ERROR_CODES.RELEASE_FAILED,
        { cause: error },
      );
    }
  }
}

export async function withProcessLock<T>(
  stateDir: string,
  command: string,
  fn: () => Promise<T>,
  options: ProcessLockOptions = {},
): Promise<T> {
  const lock = new ProcessLock(stateDir, options);
  await lock.acquire(command);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
