import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_RENAME_ATTEMPTS = 5;
const BASE_RETRY_DELAY_MS = 25;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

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

async function cleanupTempFile(tempPath: string): Promise<boolean> {
  try {
    await rm(tempPath, { force: true });
    return true;
  } catch (cleanupError: unknown) {
    const code = getErrorCode(cleanupError);
    return code === "ENOENT";
  }
}

async function renameWithWindowsRetry(tempPath: string, targetPath: string): Promise<void> {
  for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(tempPath, targetPath);
      return;
    } catch (error: unknown) {
      const code = getErrorCode(error);
      const isRetryable = code !== undefined && RETRYABLE_RENAME_CODES.has(code);
      if (!isRetryable || attempt === MAX_RENAME_ATTEMPTS) {
        throw error;
      }
      await sleep(BASE_RETRY_DELAY_MS * attempt);
    }
  }
}

export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const parentDir = path.dirname(resolvedPath);
  const fileName = path.basename(resolvedPath);
  const tempPath = path.join(parentDir, `.${fileName}.${process.pid}.${randomUUID()}.tmp`);

  await mkdir(parentDir, { recursive: true });

  try {
    await writeFile(tempPath, content, "utf8");
    await renameWithWindowsRetry(tempPath, resolvedPath);
  } catch (error: unknown) {
    await cleanupTempFile(tempPath);
    throw error;
  }
}

export async function atomicWriteJson<T>(filePath: string, data: T): Promise<void> {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  await atomicWriteFile(filePath, serialized);
}

export async function readJsonSafe<T>(
  filePath: string,
  fallback: T | null = null,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return fallback;
    }
    throw error;
  }

  try {
    return JSON.parse(raw) as T;
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Corrupt JSON in "${filePath}": ${reason}`, { cause: error });
  }
}
