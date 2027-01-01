export type MigrationStatus = "pending" | "running" | "completed" | "failed";

export const DEFAULT_MIGRATION_BATCH_SIZE = 50;
export const MAX_MIGRATION_BATCH_SIZE = 200;

export interface MigrationRecordState {
  migrationId: string;
  order: number;
  description: string;
  required: boolean;
  dryRun: boolean;
  status: MigrationStatus;
  cursor?: string;
  processedCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  batchSize: number;
  batchesCompleted: number;
  attempts: number;
  lastError?: string;
  startedAt?: number;
  completedAt?: number;
  updatedAt: number;
}

export interface MigrationMeta {
  id: string;
  order: number;
  description: string;
  required: boolean;
}

export interface ProjectExportModeRecord {
  _id: string;
  exportMode?: "create" | "sync";
  exportRepoUrl?: string;
  exportStatus?: "exporting" | "completed" | "failed" | "cancelled";
}

export interface MigrationLogDraft {
  level: "info" | "warn" | "error";
  dryRun: boolean;
  message: string;
  recordId?: string;
}

export function clampBatchSize(requested?: number): number {
  const value = requested ?? DEFAULT_MIGRATION_BATCH_SIZE;
  if (!Number.isFinite(value)) return DEFAULT_MIGRATION_BATCH_SIZE;
  return Math.max(1, Math.min(MAX_MIGRATION_BATCH_SIZE, Math.floor(value)));
}

/**
 * Validates that migrations have unique, strictly increasing positive orders
 * and unique string IDs.
 */
export function validateMigrationRegistry(definitions: readonly MigrationMeta[]): void {
  const seenIds = new Set<string>();
  let previousOrder = 0;

  for (const def of definitions) {
    if (!def.id.trim()) {
      throw new Error("Migration id must be a non-empty string");
    }
    if (seenIds.has(def.id)) {
      throw new Error(`Duplicate migration id: ${def.id}`);
    }
    seenIds.add(def.id);

    if (!Number.isInteger(def.order) || def.order <= previousOrder) {
      throw new Error(
        `Migration "${def.id}" has invalid order ${def.order}; orders must be strictly increasing positive integers`,
      );
    }
    previousOrder = def.order;
  }
}

/**
 * Returns true only when a live (non-dry-run) run of the migration completed.
 */
export function isMigrationComplete(record: MigrationRecordState | undefined): boolean {
  return Boolean(record && record.status === "completed" && !record.dryRun);
}

/**
 * Returns ordered IDs of required migrations that have not completed a live run.
 */
export function getIncompleteRequiredMigrations(
  definitions: readonly MigrationMeta[],
  records: readonly MigrationRecordState[],
): string[] {
  const byId = new Map(records.map((record) => [record.migrationId, record]));
  return definitions
    .filter((def) => def.required && !isMigrationComplete(byId.get(def.id)))
    .map((def) => def.id);
}

/**
 * Pure, replay-safe transform for `0001_backfill_project_export_mode`.
 * Returns a patch object when a previously exported project is missing `exportMode`,
 * or `null` if the record should be skipped.
 */
export function computeProjectExportModePatch(
  project: ProjectExportModeRecord,
): { exportMode: "create" } | null {
  if (project.exportMode !== undefined) return null;
  if (project.exportRepoUrl !== undefined || project.exportStatus === "completed") {
    return { exportMode: "create" };
  }
  return null;
}

export interface BatchTransformResult {
  processedCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  patches: Array<{ id: string; patch: Record<string, unknown> }>;
  logs: MigrationLogDraft[];
}

/**
 * Evaluates a batch of records without mutating them.
 * In live mode, `patches` contains the updates to commit in the transaction.
 * In dry-run mode, `patches` is empty while counts and logs still reflect the plan.
 */
export function planMigrationBatch<TRecord extends { _id: string }>(
  records: readonly TRecord[],
  transform: (record: TRecord) => Record<string, unknown> | null,
  dryRun: boolean,
): BatchTransformResult {
  const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const logs: MigrationLogDraft[] = [];
  let updatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const record of records) {
    try {
      const patch = transform(record);
      if (patch) {
        updatedCount += 1;
        if (dryRun) {
          logs.push({
            level: "info",
            dryRun: true,
            recordId: record._id,
            message: `Would patch keys: ${Object.keys(patch).join(", ")}`,
          });
        } else {
          patches.push({ id: record._id, patch });
        }
      } else {
        skippedCount += 1;
      }
    } catch (error) {
      failedCount += 1;
      logs.push({
        level: "error",
        dryRun,
        recordId: record._id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    processedCount: records.length,
    updatedCount,
    skippedCount,
    failedCount,
    patches,
    logs,
  };
}
