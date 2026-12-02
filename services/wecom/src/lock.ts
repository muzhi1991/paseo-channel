// OS-released SQLite exclusive file locks — automatically freed on exit or crash.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ProcessLock {
  release(): void;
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
  const lockPaths = [
    path.join(lockDir, `${botDigest}.lock.sqlite`),
    path.join(stateDir, 'wecom.lock.sqlite'),
  ];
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
