import {
  WORK_ITEM_SOURCES,
  type NewWorkItemInput,
  type WorkItemSource,
} from "../state/work-item.ts";
import type { Scout, ScoutContext } from "./scout.ts";

export interface CompositeScoutEntry {
  name: string;
  scout: Scout;
  optional?: boolean;
}

export interface CompositeScoutReport {
  scoutName: string;
  discovered: number;
  skippedReason?: string;
  error?: string;
}

export class CompositeScout implements Scout {
  readonly name = "composite";
  readonly source: WorkItemSource;
  private readonly entries: readonly CompositeScoutEntry[];
  private readonly initialSkipped: readonly CompositeScoutReport[];
  private lastRunReports: CompositeScoutReport[] = [];

  constructor(
    entries: readonly CompositeScoutEntry[],
    initialSkipped: readonly CompositeScoutReport[] = [],
  ) {
    this.entries = [...entries];
    this.initialSkipped = initialSkipped.map((report) => ({ ...report }));
    this.source = this.entries[0]?.scout.source ?? WORK_ITEM_SOURCES.manual;
  }

  getLastRunReports(): CompositeScoutReport[] {
    return this.lastRunReports.map((report) => ({ ...report }));
  }

  async discover(ctx: ScoutContext): Promise<NewWorkItemInput[]> {
    const reports: CompositeScoutReport[] = this.initialSkipped.map((report) => ({ ...report }));
    const combined: NewWorkItemInput[] = [];
    const seenFingerprints = new Set<string>();

    for (const entry of this.entries) {
      if (ctx.signal?.aborted) {
        this.lastRunReports = reports;
        throw new Error(`Multi-scout discovery aborted before running "${entry.name}".`);
      }

      try {
        const items = await entry.scout.discover(ctx);
        let uniqueAdded = 0;
        for (const item of items) {
          if (seenFingerprints.has(item.fingerprint)) {
            continue;
          }
          seenFingerprints.add(item.fingerprint);
          combined.push(item);
          uniqueAdded += 1;
        }
        reports.push({
          scoutName: entry.name,
          discovered: uniqueAdded,
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (entry.optional === true) {
          reports.push({
            scoutName: entry.name,
            discovered: 0,
            skippedReason: message,
          });
          continue;
        }
        reports.push({
          scoutName: entry.name,
          discovered: 0,
          error: message,
        });
        this.lastRunReports = reports;
        throw error;
      }
    }

    this.lastRunReports = reports;
    return combined;
  }
}
