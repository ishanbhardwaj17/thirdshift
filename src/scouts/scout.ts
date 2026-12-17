import type { NewWorkItemInput, WorkItemSource } from "../state/work-item.ts";

export interface ScoutContext {
  repoPath: string;
  projectKey?: string;
  branch?: string;
  signal?: AbortSignal;
}

export interface Scout {
  readonly name: string;
  readonly source: WorkItemSource;
  discover(ctx: ScoutContext): Promise<NewWorkItemInput[]>;
}
