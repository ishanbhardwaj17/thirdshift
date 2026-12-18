import { WORK_ITEM_SOURCES, type WorkItem } from "../state/work-item.ts";

export const WORKER_STATUSES = {
  succeeded: "succeeded",
  failed: "failed",
  timed_out: "timed_out",
  permission_denied: "permission_denied",
  quota_exceeded: "quota_exceeded",
  cancelled: "cancelled",
} as const;

export type WorkerStatus = (typeof WORKER_STATUSES)[keyof typeof WORKER_STATUSES];

export interface WorkerTask {
  workItem: WorkItem;
  repoPath: string;
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  transcriptPath?: string;
}

export interface WorkerResult {
  status: WorkerStatus;
  exitCode: number | null;
  summary: string;
  durationMs: number;
  costUsd?: number;
  sessionId?: string;
  rawOutputPath?: string;
  error?: string;
}

export interface AgentWorker {
  readonly name: string;
  run(task: WorkerTask): Promise<WorkerResult>;
}

export function buildFixPrompt(workItem: WorkItem, repoPath: string): string {
  const location =
    workItem.filePath !== undefined
      ? workItem.line !== undefined
        ? `${workItem.filePath}:${workItem.line}`
        : workItem.filePath
      : "repository root";

  const lines = [
    "You are fixing a single automated maintenance issue in this repository.",
    "",
    `Repository: ${repoPath}`,
    `Work Item ID: ${workItem.id}`,
    `Type: ${workItem.type}`,
    `Severity: ${workItem.severity}`,
    `Location: ${location}`,
  ];

  if (workItem.ruleId !== undefined) {
    lines.push(`Rule: ${workItem.ruleId}`);
  }

  lines.push(
    `Title: ${workItem.title}`,
    `Description: ${workItem.description}`,
    "",
    "Instructions:",
    "1. Make the minimal, clean, safe fix strictly scoped to this single issue.",
    "2. Run relevant existing tests, linters, or build checks if available in the repository.",
    "3. Verify build and runtime safety (for example, do not blindly add `--only-binary :all:` if dependencies lack prebuilt wheels).",
    "4. Do NOT run git commit, git push, create pull requests, or modify unrelated files.",
    "5. Do NOT read, print, or include secrets or `.env` values in code or output.",
  );

  if (workItem.source === WORK_ITEM_SOURCES.flaky || workItem.source === WORK_ITEM_SOURCES.flake) {
    lines.push(
      "",
      "Flaky Test Requirements:",
      "- Diagnose and fix the underlying root cause (race conditions, timers, shared mutable state, nondeterministic ordering, or uncleaned temporary state).",
      "- Do NOT hide the flake by adding test retries, marking the test as skipped/todo, adding arbitrary blind sleeps, or weakening assertions.",
      "- Verify stability by running the affected test multiple consecutive times after your fix.",
    );
  } else if (workItem.source === WORK_ITEM_SOURCES.docs) {
    lines.push(
      "",
      "Documentation Drift Requirements:",
      "- Update the documentation to match the actual codebase, file paths, headings, package.json scripts, and CLI flags.",
      "- Do NOT modify production source code just to match outdated documentation.",
      "- Keep edits minimal and preserve the existing documentation structure and style.",
    );
  }

  return lines.join("\n");
}
