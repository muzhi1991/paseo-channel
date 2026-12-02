// OS-released SQLite exclusive file locks — automatically freed on exit or crash.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ProcessLock {
  release(): void;
}

export const MIGRATION_MARKER_FILENAME = '.migrate-pending.json';

export function getMigrationMarkerPath(stateDir: string): string {
  return path.join(stateDir, MIGRATION_MARKER_FILENAME);
}

/**
 * Throws if an interrupted legacy migration marker exists in `stateDir`, preventing
 * normal startup or CLI inspection from creating an empty DB that would strand recovery.
 */
export function assertNoPendingMigration(stateDir: string): void {
  const markerPath = getMigrationMarkerPath(stateDir);
  if (fs.existsSync(markerPath)) {
    throw new Error(
      `Incomplete legacy migration detected (${markerPath}). Resume or resolve it with "migrate-legacy" before starting the service or CLI.`,
    );
  }
}

function isLockContentionError(error: unknown): boolean {
  const code = String((error as any)?.code ?? '');
  const message = error instanceof Error ? error.message : String(error);
  return (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)
  );
}

function acquireLockFiles(lockPaths: string[]): ProcessLock {
  const dbs: Database[] = [];
  try {
    for (const filePath of lockPaths) {
      const db = new Database(filePath, { create: true });
      dbs.push(db);
      db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    }
  } catch (error) {
    for (const db of dbs) {
      try {
        db.exec('ROLLBACK;');
      } catch {}
      try {
        db.close();
      } catch {}
    }
    if (isLockContentionError(error)) {
      throw new Error(
        'WeCom bot or state directory is already locked by another running process (daemon or another bound agent). Stop the existing instance first.',
      );
    }
    throw new Error(
      `Failed to open WeCom lock file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      for (const db of dbs) {
        try {
          db.exec('ROLLBACK;');
        } catch {}
        try {
          db.close();
        } catch {}
      }
    },
  };
}

export function acquireStateDirLock(stateDir: string): ProcessLock {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new Error(
      `Cannot prepare WeCom state lock directory (${stateDir}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return acquireLockFiles([path.join(stateDir, 'wecom.lock.sqlite')]);
}

export function acquireWeComLock(stateDir: string, botId: string, lockDir: string): ProcessLock {
  for (const dir of [lockDir, stateDir]) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new Error(
        `Cannot prepare WeCom lock directory (${dir}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const botDigest = createHash('sha256').update(botId).digest('hex');
  return acquireLockFiles([
    path.join(lockDir, `${botDigest}.lock.sqlite`),
    path.join(stateDir, 'wecom.lock.sqlite'),
  ]);
}
