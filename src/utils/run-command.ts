import { spawn } from "node:child_process";
import { terminateChildProcessTree } from "./process-tree.ts";
import { redactSensitiveText } from "../workers/tirion-worker.ts";

export class BoundedOutput {
  private readonly maxBytes: number;
  private readonly markTruncated: boolean;
  private readonly chunks: Buffer[] = [];
  private byteLength = 0;
  private truncated = false;

  constructor(maxBytes: number, markTruncated = true) {
    this.maxBytes = Math.max(128, maxBytes);
    this.markTruncated = markTruncated;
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
    return this.truncated && this.markTruncated ? `${text}\n[output truncated]` : text;
  }
}

export function getNodeErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export interface RunSubprocessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  rawBaseEnv?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  markTruncated?: boolean;
  signal?: AbortSignal;
  spawnImpl?: typeof spawn;
  enoentMessage?: string;
  spawnErrorPrefix?: string;
}

export interface RunSubprocessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export async function runSubprocess(options: RunSubprocessOptions): Promise<RunSubprocessResult> {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
    };
  }

  const spawnFn = options.spawnImpl ?? spawn;
  const markTruncated = options.markTruncated ?? true;
  const stdoutBuf = new BoundedOutput(options.maxOutputBytes, markTruncated);
  const stderrBuf = new BoundedOutput(options.maxOutputBytes, markTruncated);
  const redactEnv = options.rawBaseEnv ?? options.env;

  let timedOut = false;
  let aborted = false;

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const child = spawnFn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChildProcessTree(child);
    }, options.timeoutMs);

    const onAbort = () => {
      aborted = true;
      terminateChildProcessTree(child);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf.append(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf.append(chunk);
    });

    child.once("error", (error: Error) => {
      cleanup();
      if (getNodeErrorCode(error) === "ENOENT" && options.enoentMessage !== undefined) {
        reject(new Error(options.enoentMessage, { cause: error }));
        return;
      }
      const safeMsg = redactSensitiveText(error.message, [], redactEnv);
      const prefix = options.spawnErrorPrefix ?? `Failed to execute "${options.command}"`;
      reject(new Error(`${prefix}: ${safeMsg}`, { cause: error }));
    });

    child.once("close", (code: number | null) => {
      cleanup();
      resolve(code);
    });
  });

  return {
    exitCode,
    stdout: stdoutBuf.toString(),
    stderr: stderrBuf.toString(),
    timedOut,
    aborted,
  };
}
