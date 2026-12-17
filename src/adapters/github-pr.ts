import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { ReconcileResult } from "../state/ledger.ts";
import type { WorkItem } from "../state/work-item.ts";
import { redactSensitiveText } from "../workers/tirion-worker.ts";

export const GITHUB_PR_ERROR_CODES = {
  GH_NOT_FOUND: "GH_NOT_FOUND",
  UNAUTHORIZED: "UNAUTHORIZED",
  COMMAND_FAILED: "COMMAND_FAILED",
  TIMEOUT: "TIMEOUT",
  INVALID_RESPONSE: "INVALID_RESPONSE",
  INVALID_INPUT: "INVALID_INPUT",
} as const;

export type GitHubPrErrorCode =
  (typeof GITHUB_PR_ERROR_CODES)[keyof typeof GITHUB_PR_ERROR_CODES];

export interface PullRequestResult {
  number: number;
  url: string;
  headRefName: string;
  baseRefName: string;
  title: string;
  state: string;
  isDraft: boolean;
}

export interface CreatePullRequestParams {
  title: string;
  body: string;
  head: string;
  base: string;
  draft?: boolean;
}

export interface BuildPrBodyParams {
  workItem: WorkItem;
  summary: string;
  verificationNotes?: string;
  branchName: string;
}

export interface GitHubPrAdapterOptions {
  repoPath: string;
  command?: string;
  timeoutMs?: number;
  spawnImpl?: typeof spawn;
}

export class GitHubPrError extends Error {
  readonly code: GitHubPrErrorCode;

  constructor(message: string, code: GitHubPrErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitHubPrError";
    this.code = code;
  }
}

const DEFAULT_GH_COMMAND = "gh";
const DEFAULT_GH_TIMEOUT_MS = 30_000;
const PR_JSON_FIELDS = "number,url,headRefName,baseRefName,title,state,isDraft";
const AUTH_ERROR_PATTERN =
  /not logged into|gh auth login|authentication|bad credentials|http 401|unauthorized/i;
const PR_URL_PATTERN = /https?:\/\/[^\s]+\/pull\/\d+/i;

export function buildPrTitle(workItem: WorkItem): string {
  const prefix = `fix(${workItem.type}): `;
  const maxBodyLen = Math.max(20, 100 - prefix.length);
  const cleanTitle = workItem.title.replace(/\s+/g, " ").trim();
  const truncated =
    cleanTitle.length > maxBodyLen ? `${cleanTitle.slice(0, maxBodyLen - 3)}...` : cleanTitle;
  return `${prefix}${truncated}`;
}

export function buildPrBody(params: BuildPrBodyParams): string {
  const { workItem, summary, verificationNotes, branchName } = params;
  const location =
    workItem.filePath !== undefined
      ? workItem.line !== undefined
        ? `\`${workItem.filePath}:${workItem.line}\``
        : `\`${workItem.filePath}\``
      : "_repository root_";

  const lines = [
    "## Summary",
    summary.trim(),
    "",
    "## Issue Details",
    `- **Work Item ID:** \`${workItem.id}\``,
    `- **Source:** \`${workItem.source}\``,
    `- **Severity:** \`${workItem.severity}\``,
    `- **Type:** \`${workItem.type}\``,
  ];

  if (workItem.ruleId !== undefined) {
    lines.push(`- **Rule:** \`${workItem.ruleId}\``);
  }

  lines.push(`- **Location:** ${location}`, `- **Branch:** \`${branchName}\``);

  if (verificationNotes !== undefined && verificationNotes.trim().length > 0) {
    lines.push("", "## Verification", verificationNotes.trim());
  }

  lines.push("", "---", "_Opened autonomously by ThirdShift._");
  return lines.join("\n");
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function terminateChildTree(child: ChildProcess): void {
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

function parsePullRequestObject(raw: unknown): PullRequestResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new GitHubPrError("Expected a JSON object for pull request.", GITHUB_PR_ERROR_CODES.INVALID_RESPONSE);
  }
  const candidate = raw as Partial<PullRequestResult>;
  if (
    typeof candidate.number !== "number" ||
    typeof candidate.url !== "string" ||
    typeof candidate.headRefName !== "string" ||
    typeof candidate.baseRefName !== "string" ||
    typeof candidate.title !== "string" ||
    typeof candidate.state !== "string" ||
    typeof candidate.isDraft !== "boolean"
  ) {
    throw new GitHubPrError(
      "Malformed pull request payload returned by gh CLI.",
      GITHUB_PR_ERROR_CODES.INVALID_RESPONSE,
    );
  }

  return {
    number: candidate.number,
    url: candidate.url,
    headRefName: candidate.headRefName,
    baseRefName: candidate.baseRefName,
    title: candidate.title,
    state: candidate.state,
    isDraft: candidate.isDraft,
  };
}

interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export class GitHubPrAdapter {
  readonly repoPath: string;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly spawnImpl: typeof spawn;

  constructor(options: GitHubPrAdapterOptions) {
    this.repoPath = path.resolve(options.repoPath);
    this.command = options.command ?? DEFAULT_GH_COMMAND;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  private async runGh(
    args: readonly string[],
    options: { stdin?: string; allowFailure?: boolean } = {},
  ): Promise<ExecResult> {
    let timedOut = false;

    const result = await new Promise<ExecResult>((resolve, reject) => {
      const child = this.spawnImpl(this.command, args, {
        cwd: this.repoPath,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildTree(child);
      }, this.timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      if (child.stdin !== null) {
        child.stdin.on("error", (err) => {
          if (err.message.length === 0) {
            return;
          }
        });
        if (options.stdin !== undefined) {
          child.stdin.end(options.stdin, "utf8");
        } else {
          child.stdin.end();
        }
      }

      child.once("error", (error: Error) => {
        clearTimeout(timer);
        if (getErrorCode(error) === "ENOENT") {
          reject(
            new GitHubPrError(
              `GitHub CLI "${this.command}" was not found in PATH.`,
              GITHUB_PR_ERROR_CODES.GH_NOT_FOUND,
              { cause: error },
            ),
          );
          return;
        }
        reject(
          new GitHubPrError(
            `Failed to execute gh CLI: ${redactSensitiveText(error.message, [], process.env)}`,
            GITHUB_PR_ERROR_CODES.COMMAND_FAILED,
            { cause: error },
          ),
        );
      });

      child.once("close", (exitCode: number | null) => {
        clearTimeout(timer);
        resolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });
    });

    if (timedOut) {
      throw new GitHubPrError(
        `GitHub CLI command timed out after ${this.timeoutMs}ms: gh ${args[0] ?? ""}`,
        GITHUB_PR_ERROR_CODES.TIMEOUT,
      );
    }

    if (!options.allowFailure && result.exitCode !== 0) {
      const detail = redactSensitiveText(
        result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.exitCode)}`,
        [],
        process.env,
      );
      if (AUTH_ERROR_PATTERN.test(detail)) {
        throw new GitHubPrError(
          `GitHub CLI authentication required: ${detail}`,
          GITHUB_PR_ERROR_CODES.UNAUTHORIZED,
        );
      }
      throw new GitHubPrError(
        `GitHub CLI command failed (gh ${args.slice(0, 2).join(" ")}): ${detail}`,
        GITHUB_PR_ERROR_CODES.COMMAND_FAILED,
      );
    }

    return result;
  }

  async checkAuth(): Promise<{ authenticated: boolean; message: string }> {
    const res = await this.runGh(["auth", "status"], { allowFailure: true });
    const raw = res.stdout.trim() || res.stderr.trim();
    const safeMessage = redactSensitiveText(raw, [], process.env);
    return {
      authenticated: res.exitCode === 0,
      message: safeMessage || (res.exitCode === 0 ? "Authenticated" : "Not authenticated"),
    };
  }

  async findOpenPrByHead(
    headBranch: string,
    baseBranch?: string,
  ): Promise<PullRequestResult | null> {
    const head = headBranch.trim();
    if (head.length === 0) {
      throw new GitHubPrError("headBranch must be non-empty.", GITHUB_PR_ERROR_CODES.INVALID_INPUT);
    }

    const args = ["pr", "list", "--head", head, "--state", "open", "--json", PR_JSON_FIELDS];
    if (baseBranch !== undefined && baseBranch.trim().length > 0) {
      args.push("--base", baseBranch.trim());
    }

    const res = await this.runGh(args);
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch (error: unknown) {
      throw new GitHubPrError(
        "Invalid JSON returned by gh pr list.",
        GITHUB_PR_ERROR_CODES.INVALID_RESPONSE,
        { cause: error },
      );
    }

    if (!Array.isArray(parsed)) {
      throw new GitHubPrError(
        "Expected JSON array from gh pr list.",
        GITHUB_PR_ERROR_CODES.INVALID_RESPONSE,
      );
    }

    if (parsed.length === 0) {
      return null;
    }

    return parsePullRequestObject(parsed[0]);
  }

  async createPullRequest(params: CreatePullRequestParams): Promise<PullRequestResult> {
    const title = params.title.trim();
    const head = params.head.trim();
    const base = params.base.trim();
    const draft = params.draft ?? true;

    if (title.length === 0 || head.length === 0 || base.length === 0) {
      throw new GitHubPrError(
        "Pull request title, head, and base must all be non-empty.",
        GITHUB_PR_ERROR_CODES.INVALID_INPUT,
      );
    }

    const args = [
      "pr",
      "create",
      "--title",
      title,
      "--head",
      head,
      "--base",
      base,
      "--body-file",
      "-",
    ];
    if (draft) {
      args.push("--draft");
    }

    const createRes = await this.runGh(args, { stdin: params.body });
    const urlMatch = createRes.stdout.match(PR_URL_PATTERN);

    if (urlMatch !== null) {
      const viewRes = await this.runGh(["pr", "view", urlMatch[0], "--json", PR_JSON_FIELDS], {
        allowFailure: true,
      });
      if (viewRes.exitCode === 0) {
        try {
          return parsePullRequestObject(JSON.parse(viewRes.stdout));
        } catch {
          // Fall through to findOpenPrByHead fallback below.
        }
      }
    }

    const fallbackPr = await this.findOpenPrByHead(head, base);
    if (fallbackPr !== null) {
      return fallbackPr;
    }

    throw new GitHubPrError(
      "Pull request was created but could not be retrieved from GitHub CLI.",
      GITHUB_PR_ERROR_CODES.INVALID_RESPONSE,
    );
  }

  createPrReconciler(
    headBranch: string,
    baseBranch?: string,
  ): () => Promise<ReconcileResult<PullRequestResult>> {
    return async () => {
      const existing = await this.findOpenPrByHead(headBranch, baseBranch);
      if (existing !== null) {
        return { found: true, result: existing };
      }
      return { found: false };
    };
  }
}
