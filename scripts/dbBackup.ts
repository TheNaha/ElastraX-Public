import { Database } from 'bun:sqlite';
import { dirname, isAbsolute, resolve } from 'node:path';
import { resolveDatabasePath, getProjectRoot } from '../src/config/database';
import { backupDatabase, restoreDatabase } from '../src/db/backup';
import { createDatabase, ensureDatabaseSchema } from '../src/db';
import {
  fingerprintSchema,
  getMigrationsFolder,
  inspectMigrationState,
  readMigrationJournal,
  validateSchemaContract,
  verifyStoredSchemaFingerprint,
} from '../src/db/migrations';

function integerEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * Resolve an operator-supplied path the way `ELASTRAX_DB_PATH` is resolved:
 * relative to the project root, not the shell's cwd.
 *
 * `resolve()` made `DB_RESTORE_PATH=data/bot.db` write outside the deployment
 * when the command ran from another directory, and a relative `BACKUP_DIR`
 * scattered snapshots per cwd (each with its own `BACKUP_KEEP` set).
 */
function resolveUserPath(value: string): string {
  return isAbsolute(value) ? value : resolve(getProjectRoot(), value);
}

export async function runBackup(): Promise<number> {
  const databasePath = resolveDatabasePath();
  const configuredBackupDir = process.env.BACKUP_DIR?.trim();
  const backupDir = configuredBackupDir
    ? resolveUserPath(configuredBackupDir)
    : resolve(dirname(databasePath), 'backups');
  const result = await backupDatabase({
    dbPath: databasePath,
    backupDir,
    keep: integerEnv('BACKUP_KEEP', 7),
  });
  if (!result.ok) {
    console.error(`[db:backup] FAILED: ${result.error}`);
    return 1;
  }
  console.log(`[db:backup] Snapshot: ${result.path}`);
  console.log(`[db:backup] Manifest: ${result.manifestPath}`);
  console.log(`[db:backup] Bytes: ${result.bytes}`);
  if (result.pruned.length > 0) console.log(`[db:backup] Pruned: ${result.pruned.length}`);
  return 0;
}

export async function runMigrate(): Promise<number> {
  const handle = createDatabase({ path: resolveDatabasePath() });
  try {
    await ensureDatabaseSchema({ database: handle });
    console.log(`[db:migrate] Schema ensured: ${handle.path}`);
    return 0;
  } catch (error) {
    console.error(`[db:migrate] FAILED: ${error instanceof Error ? error.message : error}`);
    return 1;
  } finally {
    handle.close();
  }
}

export async function runPreflight(): Promise<number> {
  const databasePath = resolveDatabasePath();
  const migrationsFolder = getMigrationsFolder();
  const sqlite = new Database(databasePath, { readonly: true, strict: true });
  try {
    const state = inspectMigrationState(sqlite, migrationsFolder);
    const storedFingerprint = verifyStoredSchemaFingerprint(sqlite);
    const fingerprint = storedFingerprint ?? fingerprintSchema(sqlite);
    validateSchemaContract(sqlite);
    const latest = readMigrationJournal(migrationsFolder).at(-1)?.tag ?? null;
    console.log(`[db:preflight] Path: ${databasePath}`);
    console.log(`[db:preflight] Applied: ${state.applied.length}`);
    console.log(`[db:preflight] Pending: ${state.pending.length}`);
    console.log(`[db:preflight] Latest: ${latest}`);
    console.log(`[db:preflight] Fingerprint: ${fingerprint}`);
    return 0;
  } finally {
    sqlite.close();
  }
}

export async function runRestore(): Promise<number> {
  const backupPath = process.env.DB_BACKUP_PATH?.trim();
  const destination = process.env.DB_RESTORE_PATH?.trim();
  if (!backupPath || !destination) {
    console.error('[db:restore] DB_BACKUP_PATH and DB_RESTORE_PATH are required');
    return 2;
  }
  // Resolved against the project root, like `ELASTRAX_DB_PATH`
  // (`resolveDatabasePath`). Resolving against `cwd` meant running `db:restore`
  // from another directory wrote the database outside the deployment.
  const sourcePath = resolveUserPath(backupPath);
  const destinationPath = resolveUserPath(destination);
  // Compare the resolved paths, not the raw strings: the cwd-based check above
  // passed for `data/bot.db` vs `/app/data/bot.db` from another directory.
  if (sourcePath === destinationPath) {
    console.error('[db:restore] Destination must be a different, new file');
    return 2;
  }
  const migrationsFolder = getMigrationsFolder();
  const maxSchemaVersion = readMigrationJournal(migrationsFolder).at(-1)?.when;
  const result = await restoreDatabase({
    backupPath: sourcePath,
    destination: destinationPath,
    // A snapshot from an older release is the normal rollback case: validate it
    // structurally here, then migrate the copy forward below. Only a *newer*
    // schema than this build understands is refused.
    maxSchemaVersion,
    migrationsFolder,
  });
  if (!result.ok) {
    console.error(`[db:restore] FAILED: ${result.error}`);
    return 1;
  }
  // Bring the restored copy up to the current schema, exactly as boot would, so
  // the file is usable as-is and the contract is verified afterwards.
  const handle = createDatabase({ path: destinationPath });
  try {
    // `VACUUM INTO` copies the source's `database_leases` row, whose runtime
    // lease may still be inside its TTL when the snapshot was taken from a live
    // process. Taking a runtime lease on a scratch copy is meaningless, and the
    // check would refuse a perfectly good backup, so this is run like the
    // migrations in tests: no runtime lease.
    await ensureDatabaseSchema({ database: handle, leaseName: null });
    validateSchemaContract(handle.sqlite);
  } catch (error) {
    handle.close();
    console.error(`[db:restore] Restored copy could not be migrated: ${error instanceof Error ? error.message : error}`);
    return 1;
  }
  handle.close();
  console.log(`[db:restore] Validated new database: ${result.path}`);
  return 0;
}

async function main(): Promise<void> {
  const action = process.argv[2] ?? 'backup';
  let exitCode: number;
  if (action === 'backup') exitCode = await runBackup();
  else if (action === 'migrate') exitCode = await runMigrate();
  else if (action === 'preflight') exitCode = await runPreflight();
  else if (action === 'restore') exitCode = await runRestore();
  else {
    console.error(`[db] Unknown action: ${action}`);
    exitCode = 2;
  }
  process.exitCode = exitCode;
}

if (import.meta.main) await main();
