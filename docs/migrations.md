# Convex migrations and backfills

Nexus uses a repository-owned, resumable migration framework in `convex/migrations.ts` (with pure helpers in `convex/migrationUtils.ts`). Migration metadata is stored in separate `migrations` and `migrationLogs` tables so application records stay clean.

## Lifecycle

Each migration has a unique string `id`, a strictly increasing integer `order`, a `required` flag, and a replay-safe `transform` function. Persisted state moves through:

- `pending` — created or reset before the first batch runs.
- `running` — one or more batches committed; `cursor` points to the next page.
- `completed` — all pages finished with zero errors.
- `failed` — a batch or record threw an error; `lastError` and `migrationLogs` record details, and `cursor` stays at the last committed page so re-running resumes safely.

Dry-run executions (`dryRun: true`) evaluate the same transform and write `dryRun: true` entries to `migrationLogs` without calling `ctx.db.patch`. A completed dry-run never satisfies a `required` migration.

## Batching and safety limits

- Default batch size: `50` records (`clampBatchSize` clamps to `1..200`).
- Each batch uses Convex `.paginate({ numItems: batchSize, cursor })` and commits its patches and updated cursor in the same transaction.
- When `autoSchedule: true` (default) and more pages remain, the runner schedules `internal.migrations.runBatch` via `ctx.scheduler.runAfter(0, ...)`.
- All operator mutations and queries (`runMigration`, `getMigrationStatus`, `getMigrationLogs`) require `NEXUS_CONVEX_INTERNAL_KEY`.

## Running a migration

1. **Dry run first:**
   Call `migrations:runMigration` with `{ internalKey, migrationId, dryRun: true, batchSize: 50 }`.
2. **Inspect dry-run logs:**
   Call `migrations:getMigrationLogs` with `{ internalKey, migrationId }` to confirm the expected patch count and sample record IDs.
3. **Run live:**
   Call `migrations:runMigration` with `{ internalKey, migrationId, dryRun: false, batchSize: 50 }`.
4. **Verify readiness:**
   Call `migrations:getMigrationStatus` with `{ internalKey }`. `ready` is `true` only when every `required: true` migration has `status === "completed"` and `dryRun === false`.
5. **Resume after failure:**
   Fix the underlying issue and call `migrations:runMigration` again with `{ internalKey, migrationId, dryRun: false }`. Because `cursor` remains at the last committed batch, the run resumes where it stopped. Pass `reset: true` only when intentionally replaying from the beginning.

## Deployment order (expand -> backfill -> contract)

1. **Expand schema:** Add new fields as `v.optional(...)` and deploy schema + migration code.
2. **Backfill data:** Run the migration dry-run, review logs, then run live and wait until `getMigrationStatus.ready === true`.
3. **Switch application code:** Deploy application code that relies on the backfilled field.
4. **Contract schema (optional, later release):** Only remove old fields or make new fields required after all records are verified and rollback is no longer needed.

## Registered migrations

- `0001_backfill_project_export_mode` (order `1`, optional): sets `exportMode: "create"` on projects with `exportRepoUrl` or `exportStatus: "completed"` where `exportMode` is `undefined`. Replay-safe and non-destructive.

## Rollback and recovery

- Prefer additive, replay-safe transforms over destructive deletes or in-place overwrites.
- Keep transforms idempotent so repeating a migration updates `0` already-migrated records.
- For any destructive migration, document a backout migration and snapshot target records before running live.
