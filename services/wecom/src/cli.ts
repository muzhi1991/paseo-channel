#!/usr/bin/env bun
/**
 * Local utility CLI for inspecting and managing the WeCom SQLite message archive.
 * Does not require wecom-cli.
 */
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { WSClient } from '@wecom/aibot-node-sdk';
import { createLogger, ensureRuntimeDirectories, loadConfig } from './config.ts';
import {
  fetchMessages,
  getArchiveStatus,
  listChats,
  listRetryableMedia,
  markMediaDownloaded,
  markMediaFailed,
  normalizeLegacyMediaPaths,
  openDatabase,
  renameChat,
  searchMessages,
} from './db.ts';
import {
  acquireStateDirLock,
  assertNoPendingMigration,
  getMigrationMarkerPath,
} from './lock.ts';
import { downloadAndArchive, resolveMediaAbsolutePath } from './media.ts';

export const MEDIA_OWNER_STAMP_FILENAME = '.migration-owner.json';

export interface MigrationMarker {
  version: 2;
  migration_id: string;
  phase: 'publishing_media' | 'publishing_db';
  source_var_dir: string;
  target_state_dir: string;
  target_db_path: string;
  target_media_root: string;
  staged_db_path: string;
  staged_db_sha256: string;
  media_dir_dev?: number;
  media_dir_ino?: number;
  media_copied: boolean;
  normalized_media_paths: number;
  media_verified: number;
  media_missing: number;
  started_at: string;
}

export function getStagedDbPath(targetDbPath: string, migrationId: string): string {
  return path.join(path.dirname(targetDbPath), `.migrate-staged-${migrationId}.sqlite3`);
}

function output(value: unknown, exitCode = 0): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  process.exitCode = exitCode;
}

const BOOLEAN_FLAGS = new Set(['allow-missing-media']);

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  const options: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      options[key] = '1';
      continue;
    }
    const val = rest[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`Missing value for --${key}`);
    options[key] = val;
    i += 1;
  }
  return { command, options };
}

/**
 * Resolves a path canonically even when the leaf directory or file does not yet exist
 * (canonicalizing the deepest existing ancestor via realpathSync).
 */
export function canonicalizeTargetPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function sha256File(filePath: string): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function writeMarkerAtomic(markerPath: string, marker: MigrationMarker): void {
  const tmpPath = `${markerPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(tmpPath, markerPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

function writeMediaOwnerStampExclusive(mediaDir: string, migrationId: string): void {
  const stampPath = path.join(mediaDir, MEDIA_OWNER_STAMP_FILENAME);
  let exists = false;
  try {
    fs.lstatSync(stampPath);
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  if (exists) {
    throw new Error(
      `Migration aborted: media directory already contains reserved file "${MEDIA_OWNER_STAMP_FILENAME}"`,
    );
  }
  try {
    fs.writeFileSync(stampPath, `${JSON.stringify({ migration_id: migrationId })}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error(
        `Migration aborted: media directory already contains reserved file "${MEDIA_OWNER_STAMP_FILENAME}"`,
      );
    }
    throw error;
  }
}

function readMediaOwnerStampStrict(mediaRoot: string): { exists: boolean; migrationId: string | null } {
  const stampPath = path.join(mediaRoot, MEDIA_OWNER_STAMP_FILENAME);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(stampPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, migrationId: null };
    }
    throw error;
  }
  if (!stat.isFile()) {
    return { exists: true, migrationId: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { migration_id?: unknown };
    return {
      exists: true,
      migrationId:
        typeof parsed?.migration_id === 'string' && parsed.migration_id ? parsed.migration_id : null,
    };
  } catch {
    return { exists: true, migrationId: null };
  }
}

function removeMediaOwnerStampVerified(mediaRoot: string, expectedMigrationId: string): void {
  const stamp = readMediaOwnerStampStrict(mediaRoot);
  if (!stamp.exists) return;
  if (stamp.migrationId !== expectedMigrationId) {
    throw new Error(
      `Refusing to remove media ownership stamp in ${mediaRoot}: stamp belongs to "${stamp.migrationId ?? 'unknown'}", not "${expectedMigrationId}"`,
    );
  }
  const stampPath = path.join(mediaRoot, MEDIA_OWNER_STAMP_FILENAME);
  try {
    fs.unlinkSync(stampPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
}

function readAndVerifyPendingMarker(
  markerPath: string,
  expected: {
    source_var_dir: string;
    target_state_dir: string;
    target_db_path: string;
    target_media_root: string;
  },
): MigrationMarker {
  let raw: string;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch (error) {
    throw new Error(
      `Refusing to resume migration: cannot read pending marker (${markerPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Refusing to resume migration: pending marker (${markerPath}) is malformed JSON; inspect and resolve manually`,
    );
  }
  const obj = parsed as Partial<MigrationMarker> | null;
  if (
    !obj ||
    typeof obj !== 'object' ||
    obj.version !== 2 ||
    typeof obj.migration_id !== 'string' ||
    !/^[A-Za-z0-9._-]+$/.test(obj.migration_id) ||
    (obj.phase !== 'publishing_media' && obj.phase !== 'publishing_db') ||
    typeof obj.source_var_dir !== 'string' ||
    typeof obj.target_state_dir !== 'string' ||
    typeof obj.target_db_path !== 'string' ||
    typeof obj.target_media_root !== 'string' ||
    typeof obj.staged_db_path !== 'string' ||
    typeof obj.staged_db_sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(obj.staged_db_sha256) ||
    typeof obj.started_at !== 'string'
  ) {
    throw new Error(
      `Refusing to resume migration: pending marker (${markerPath}) is missing required ownership or artifact identity fields; inspect and resolve manually`,
    );
  }

  if (obj.phase === 'publishing_db') {
    if (
      typeof obj.media_dir_dev !== 'number' ||
      !Number.isFinite(obj.media_dir_dev) ||
      typeof obj.media_dir_ino !== 'number' ||
      !Number.isFinite(obj.media_dir_ino)
    ) {
      throw new Error(
        `Refusing to resume migration: publishing_db marker (${markerPath}) is missing required media_dir_dev/media_dir_ino identity fields`,
      );
    }
  }

  const expectedStagedDbPath = canonicalizeTargetPath(
    getStagedDbPath(expected.target_db_path, obj.migration_id),
  );
  const mismatches: string[] = [];
  if (obj.source_var_dir !== expected.source_var_dir) {
    mismatches.push(`source_var_dir (marker=${obj.source_var_dir}, requested=${expected.source_var_dir})`);
  }
  if (obj.target_state_dir !== expected.target_state_dir) {
    mismatches.push(`target_state_dir (marker=${obj.target_state_dir}, requested=${expected.target_state_dir})`);
  }
  if (obj.target_db_path !== expected.target_db_path) {
    mismatches.push(`target_db_path (marker=${obj.target_db_path}, requested=${expected.target_db_path})`);
  }
  if (obj.target_media_root !== expected.target_media_root) {
    mismatches.push(`target_media_root (marker=${obj.target_media_root}, requested=${expected.target_media_root})`);
  }
  if (obj.staged_db_path !== expectedStagedDbPath) {
    mismatches.push(`staged_db_path (marker=${obj.staged_db_path}, expected=${expectedStagedDbPath})`);
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Refusing to resume migration: pending marker (${markerPath}) owns different paths than requested: ${mismatches.join('; ')}`,
    );
  }

  return obj as MigrationMarker;
}

function verifyPublishedMediaIdentity(
  mediaRoot: string,
  marker: MigrationMarker,
  options: { requireStamp: boolean },
): fs.Stats {
  if (!fs.existsSync(mediaRoot)) {
    throw new Error(
      `Refusing to resume migration: expected published media directory is missing (${mediaRoot})`,
    );
  }
  const stat = fs.lstatSync(mediaRoot);
  if (!stat.isDirectory()) {
    throw new Error(
      `Refusing to resume migration: target media path is not a directory (${mediaRoot})`,
    );
  }
  if (marker.phase === 'publishing_db') {
    if (stat.dev !== marker.media_dir_dev || stat.ino !== marker.media_dir_ino) {
      throw new Error(
        `Refusing to resume migration: media directory at ${mediaRoot} was replaced (inode/device mismatch); refusing to touch or overwrite it`,
      );
    }
  }
  const stamp = readMediaOwnerStampStrict(mediaRoot);
  if (options.requireStamp) {
    if (!stamp.exists || stamp.migrationId !== marker.migration_id) {
      throw new Error(
        `Refusing to resume migration: media directory at ${mediaRoot} does not carry migration ownership stamp ${marker.migration_id}; refusing to touch or overwrite it`,
      );
    }
  } else if (stamp.exists && stamp.migrationId !== marker.migration_id) {
    throw new Error(
      `Refusing to resume migration: media directory at ${mediaRoot} carries foreign ownership stamp (${stamp.migrationId ?? 'invalid'}); refusing to remove or modify it`,
    );
  }
  return stat;
}

function verifyRetainedStagedDb(marker: MigrationMarker): string {
  const stagedPath = marker.staged_db_path;
  if (!fs.existsSync(stagedPath)) {
    throw new Error(
      `Refusing to resume migration: retained staged database artifact is missing (${stagedPath}); inspect and resolve manually`,
    );
  }
  const stat = fs.lstatSync(stagedPath);
  if (!stat.isFile()) {
    throw new Error(
      `Refusing to resume migration: retained staged database path is not a regular file (${stagedPath})`,
    );
  }
  const actualSha = sha256File(stagedPath);
  if (actualSha !== marker.staged_db_sha256) {
    throw new Error(
      `Refusing to resume migration: retained staged database (${stagedPath}) SHA-256 mismatch (expected ${marker.staged_db_sha256}, got ${actualSha})`,
    );
  }
  return stagedPath;
}

/**
 * Verifies BEFORE publishing media that the target DB filesystem supports POSIX atomic
 * no-clobber hardlink publication (so we never expose an incomplete DB file on crash).
 */
function verifyAtomicHardlinkSupported(probeDir: string): void {
  const suffix = `${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
  const probeSrc = path.join(probeDir, `.hardlink-probe-src-${suffix}`);
  const probeDst = path.join(probeDir, `.hardlink-probe-dst-${suffix}`);
  fs.writeFileSync(probeSrc, 'probe', { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(probeSrc, probeDst);
  } catch (error) {
    throw new Error(
      `Refusing to migrate: target filesystem does not support atomic no-clobber hardlink publication (${error instanceof Error ? error.message : String(error)})`,
    );
  } finally {
    try {
      fs.unlinkSync(probeDst);
    } catch {}
    try {
      fs.unlinkSync(probeSrc);
    } catch {}
  }
}

function publishDirectoryNoClobber(srcDir: string, destDir: string): void {
  fs.mkdirSync(path.dirname(destDir), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(srcDir, destDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
    const siblingTmp = fs.mkdtempSync(path.join(path.dirname(destDir), '.migrate-media-'));
    try {
      const stagedSibling = path.join(siblingTmp, 'media');
      fs.cpSync(srcDir, stagedSibling, { recursive: true, verbatimSymlinks: true });
      fs.renameSync(stagedSibling, destDir);
    } finally {
      fs.rmSync(siblingTmp, { recursive: true, force: true });
    }
  }
}

function publishDbAtomicNoClobber(srcFile: string, destFile: string): void {
  try {
    fs.linkSync(srcFile, destFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error(`Target database already exists (refusing to overwrite): ${destFile}`);
    }
    throw error;
  }
  try {
    fs.unlinkSync(srcFile);
  } catch {}
}

function countMediaRowsInDb(db: Database, mediaDir: string): { mediaVerified: number; mediaMissing: number } {
  const mediaRows = db
    .query("SELECT relative_path FROM media WHERE download_status IN ('downloaded', 'copied')")
    .all() as Array<{ relative_path: string | null }>;
  let mediaVerified = 0;
  let mediaMissing = 0;
  for (const row of mediaRows) {
    const resolved = resolveMediaAbsolutePath(mediaDir, row.relative_path);
    if (resolved) mediaVerified += 1;
    else mediaMissing += 1;
  }
  return { mediaVerified, mediaMissing };
}

function verifyMediaRowsInDb(
  db: Database,
  mediaDir: string,
  allowMissingMedia: boolean,
): { mediaVerified: number; mediaMissing: number } {
  const counts = countMediaRowsInDb(db, mediaDir);
  if (counts.mediaMissing > 0 && !allowMissingMedia) {
    throw new Error(
      `Migration aborted: ${counts.mediaMissing} archived media file(s) missing or invalid (pass --allow-missing-media to accept missing attachments)`,
    );
  }
  return counts;
}

function stageAndValidateDb(params: {
  srcDb: string;
  stagedDbPath: string;
  mediaVerifyDir: string;
  allowMissingMedia: boolean;
}) {
  if (!fs.existsSync(params.srcDb)) {
    throw new Error(`Source database not found: ${params.srcDb}`);
  }
  const srcConn = new Database(params.srcDb, { readonly: true });
  try {
    srcConn.query('VACUUM INTO ?').run(params.stagedDbPath);
  } finally {
    srcConn.close();
  }

  const stagedDb = openDatabase(params.stagedDbPath);
  let normalizedPaths = 0;
  let status: ReturnType<typeof getArchiveStatus>;
  let mediaVerified = 0;
  let mediaMissing = 0;
  try {
    normalizedPaths = normalizeLegacyMediaPaths(stagedDb);
    const counts = countMediaRowsInDb(stagedDb, params.mediaVerifyDir);
    mediaVerified = counts.mediaVerified;
    mediaMissing = counts.mediaMissing;
    stagedDb.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    status = getArchiveStatus(stagedDb);
  } finally {
    stagedDb.close();
  }

  if (mediaMissing > 0 && !params.allowMissingMedia) {
    throw new Error(
      `Migration aborted: ${mediaMissing} archived media file(s) missing or invalid in source (pass --allow-missing-media to accept missing attachments)`,
    );
  }

  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.unlinkSync(`${params.stagedDbPath}${suffix}`);
    } catch {}
  }
  try {
    fs.chmodSync(params.stagedDbPath, 0o600);
  } catch {}

  const sha256 = sha256File(params.stagedDbPath);
  return { normalizedPaths, status, mediaVerified, mediaMissing, sha256 };
}

export function migrateLegacyArchive(params: {
  fromVarDir: string;
  targetStateDir: string;
  targetDbPath: string;
  targetMediaRoot: string;
  allowMissingMedia?: boolean;
}) {
  const srcVar = canonicalizeTargetPath(params.fromVarDir);
  const srcDb = path.join(srcVar, 'messages.sqlite3');
  const srcMedia = path.join(srcVar, 'media');

  // Coordinate with the daemon's stateDir exclusive lock across the entire migration
  // so no daemon or CLI can create or modify the destination database concurrently.
  const stateLock = acquireStateDirLock(params.targetStateDir);
  const pendingMarkerPath = getMigrationMarkerPath(params.targetStateDir);
  let mediaStageDir: string | null = null;
  let unpersistedStagedDbPath: string | null = null;

  try {
    const expectedPaths = {
      source_var_dir: srcVar,
      target_state_dir: canonicalizeTargetPath(params.targetStateDir),
      target_db_path: canonicalizeTargetPath(params.targetDbPath),
      target_media_root: canonicalizeTargetPath(params.targetMediaRoot),
    };

    const markerExists = fs.existsSync(pendingMarkerPath);
    const dbExists = fs.existsSync(params.targetDbPath);

    // Check marker BEFORE checking source DB or rejecting an existing target DB so
    // post-link / pre-unlink and publishing_db recovery never require the legacy source DB!
    if (markerExists) {
      const marker = readAndVerifyPendingMarker(pendingMarkerPath, expectedPaths);

      // Recovery Case A: DB was already linked before crash (post-link, pre-unlink)
      if (dbExists) {
        if (marker.phase !== 'publishing_db') {
          throw new Error(
            `Refusing to resume migration: target database already exists during phase "${marker.phase}" (${params.targetDbPath})`,
          );
        }
        const actualSha256 = sha256File(params.targetDbPath);
        if (actualSha256 !== marker.staged_db_sha256) {
          throw new Error(
            `Refusing to resume migration: existing target database (${params.targetDbPath}) does not match pending migration artifact SHA-256`,
          );
        }
        // Verify media dir identity & validate any remaining stamp belongs to this migration
        verifyPublishedMediaIdentity(params.targetMediaRoot, marker, { requireStamp: false });

        // If a file still exists at marker.staged_db_path, ONLY unlink it if it is a regular
        // file hard-linked to the exact same (dev, ino) as the published target database!
        const finalDbStat = fs.lstatSync(params.targetDbPath);
        let stagedStat: fs.Stats | null = null;
        try {
          stagedStat = fs.lstatSync(marker.staged_db_path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        }
        if (stagedStat) {
          if (
            !stagedStat.isFile() ||
            stagedStat.dev !== finalDbStat.dev ||
            stagedStat.ino !== finalDbStat.ino
          ) {
            throw new Error(
              `Refusing to unlink staged DB path (${marker.staged_db_path}): path is not hard-linked to the published database (${params.targetDbPath})`,
            );
          }
        }

        const existingDb = openDatabase(params.targetDbPath, { readOnly: true });
        let status: ReturnType<typeof getArchiveStatus>;
        let mediaCounts: { mediaVerified: number; mediaMissing: number };
        try {
          mediaCounts = countMediaRowsInDb(existingDb, params.targetMediaRoot);
          status = getArchiveStatus(existingDb);
        } finally {
          existingDb.close();
        }

        if (stagedStat) {
          fs.unlinkSync(marker.staged_db_path);
        }
        removeMediaOwnerStampVerified(params.targetMediaRoot, marker.migration_id);
        fs.unlinkSync(pendingMarkerPath);

        return {
          ok: true,
          recovered_incomplete: true,
          migrated_db: params.targetDbPath,
          migrated_media: marker.media_copied ? params.targetMediaRoot : null,
          normalized_media_paths: marker.normalized_media_paths,
          media_verified: mediaCounts.mediaVerified,
          media_missing: mediaCounts.mediaMissing,
          ...status,
        };
      }

      // Recovery Case B: phase === 'publishing_db' (media published, DB not yet linked).
      // Verify current media attachments against the retained DB snapshot before linking it!
      if (marker.phase === 'publishing_db') {
        verifyPublishedMediaIdentity(params.targetMediaRoot, marker, { requireStamp: true });
        const retainedStagedDb = verifyRetainedStagedDb(marker);

        const stagedConn = openDatabase(retainedStagedDb, { readOnly: true });
        let status: ReturnType<typeof getArchiveStatus>;
        let mediaCounts: { mediaVerified: number; mediaMissing: number };
        try {
          mediaCounts = verifyMediaRowsInDb(
            stagedConn,
            params.targetMediaRoot,
            Boolean(params.allowMissingMedia),
          );
          status = getArchiveStatus(stagedConn);
        } finally {
          stagedConn.close();
        }

        publishDbAtomicNoClobber(retainedStagedDb, params.targetDbPath);
        removeMediaOwnerStampVerified(params.targetMediaRoot, marker.migration_id);
        fs.unlinkSync(pendingMarkerPath);

        return {
          ok: true,
          recovered_incomplete: true,
          migrated_db: params.targetDbPath,
          migrated_media: marker.media_copied ? params.targetMediaRoot : null,
          normalized_media_paths: marker.normalized_media_paths,
          media_verified: mediaCounts.mediaVerified,
          media_missing: mediaCounts.mediaMissing,
          ...status,
        };
      }

      // Recovery Case C: phase === 'publishing_media' (DB not yet linked).
      // Verify the retained staged DB artifact first so we always publish the exact recorded snapshot.
      const retainedStagedDb = verifyRetainedStagedDb(marker);
      const targetMediaExists = fs.existsSync(params.targetMediaRoot);
      const targetMediaPopulated =
        targetMediaExists && fs.readdirSync(params.targetMediaRoot).length > 0;

      if (targetMediaPopulated) {
        // Crash occurred right after media rename; preserve ONLY if ownership stamp matches migration_id,
        // and re-verify every attachment row against the published media directory before linking!
        verifyPublishedMediaIdentity(params.targetMediaRoot, marker, { requireStamp: true });
        const mediaStat = fs.lstatSync(params.targetMediaRoot);
        const stagedConn = openDatabase(retainedStagedDb, { readOnly: true });
        let status: ReturnType<typeof getArchiveStatus>;
        let mediaCounts: { mediaVerified: number; mediaMissing: number };
        try {
          mediaCounts = verifyMediaRowsInDb(
            stagedConn,
            params.targetMediaRoot,
            Boolean(params.allowMissingMedia),
          );
          status = getArchiveStatus(stagedConn);
        } finally {
          stagedConn.close();
        }
        writeMarkerAtomic(pendingMarkerPath, {
          ...marker,
          phase: 'publishing_db',
          media_dir_dev: mediaStat.dev,
          media_dir_ino: mediaStat.ino,
          media_verified: mediaCounts.mediaVerified,
          media_missing: mediaCounts.mediaMissing,
        });
        publishDbAtomicNoClobber(retainedStagedDb, params.targetDbPath);
        removeMediaOwnerStampVerified(params.targetMediaRoot, marker.migration_id);
        fs.unlinkSync(pendingMarkerPath);

        return {
          ok: true,
          recovered_incomplete: true,
          migrated_db: params.targetDbPath,
          migrated_media: marker.media_copied ? params.targetMediaRoot : null,
          normalized_media_paths: marker.normalized_media_paths,
          media_verified: mediaCounts.mediaVerified,
          media_missing: mediaCounts.mediaMissing,
          ...status,
        };
      }

      // Media rename had not yet happened before crash: re-copy media from source with exclusive stamp
      // and publish the EXACT retained staged DB artifact!
      fs.mkdirSync(path.dirname(params.targetDbPath), { recursive: true, mode: 0o700 });
      mediaStageDir = fs.mkdtempSync(path.join(path.dirname(params.targetDbPath), '.migrate-stage-'));
      const stagedMediaDir = path.join(mediaStageDir, 'media');
      let mediaCopied = false;
      if (fs.existsSync(srcMedia)) {
        fs.cpSync(srcMedia, stagedMediaDir, { recursive: true, verbatimSymlinks: true });
        mediaCopied = true;
      } else {
        fs.mkdirSync(stagedMediaDir, { recursive: true, mode: 0o700 });
      }
      // Verify every downloaded/copied row in the retained staged DB still resolves in stagedMediaDir
      const stagedConn = openDatabase(retainedStagedDb, { readOnly: true });
      let status: ReturnType<typeof getArchiveStatus>;
      let mediaVerified = 0;
      let mediaMissing = 0;
      try {
        const mediaRows = stagedConn
          .query("SELECT relative_path FROM media WHERE download_status IN ('downloaded', 'copied')")
          .all() as Array<{ relative_path: string | null }>;
        for (const row of mediaRows) {
          const resolved = resolveMediaAbsolutePath(stagedMediaDir, row.relative_path);
          if (resolved) mediaVerified += 1;
          else mediaMissing += 1;
        }
        status = getArchiveStatus(stagedConn);
      } finally {
        stagedConn.close();
      }
      if (mediaMissing > 0 && !params.allowMissingMedia) {
        throw new Error(
          `Migration aborted: ${mediaMissing} archived media file(s) missing or invalid in source (pass --allow-missing-media to accept missing attachments)`,
        );
      }
      writeMediaOwnerStampExclusive(stagedMediaDir, marker.migration_id);

      if (targetMediaExists) fs.rmdirSync(params.targetMediaRoot);
      publishDirectoryNoClobber(stagedMediaDir, params.targetMediaRoot);
      const mediaStat = fs.lstatSync(params.targetMediaRoot);

      writeMarkerAtomic(pendingMarkerPath, {
        ...marker,
        phase: 'publishing_db',
        media_dir_dev: mediaStat.dev,
        media_dir_ino: mediaStat.ino,
        media_copied: mediaCopied,
        media_verified: mediaVerified,
        media_missing: mediaMissing,
      });
      publishDbAtomicNoClobber(retainedStagedDb, params.targetDbPath);
      removeMediaOwnerStampVerified(params.targetMediaRoot, marker.migration_id);
      fs.unlinkSync(pendingMarkerPath);

      return {
        ok: true,
        recovered_incomplete: true,
        migrated_db: params.targetDbPath,
        migrated_media: mediaCopied ? params.targetMediaRoot : null,
        normalized_media_paths: marker.normalized_media_paths,
        media_verified: mediaVerified,
        media_missing: mediaMissing,
        ...status,
      };
    }

    // Fresh migration (no pending marker)
    if (!fs.existsSync(srcDb)) {
      throw new Error(`Source database not found: ${srcDb}`);
    }
    if (dbExists) {
      throw new Error(`Target database already exists: ${params.targetDbPath}`);
    }
    const targetMediaPopulated =
      fs.existsSync(params.targetMediaRoot) && fs.readdirSync(params.targetMediaRoot).length > 0;
    if (targetMediaPopulated) {
      throw new Error(`Target media directory already exists and is non-empty: ${params.targetMediaRoot}`);
    }

    const dbParentDir = path.dirname(params.targetDbPath);
    fs.mkdirSync(dbParentDir, { recursive: true, mode: 0o700 });
    // Verify atomic no-clobber hardlink capability on the target DB filesystem BEFORE publishing media
    verifyAtomicHardlinkSupported(dbParentDir);

    const migrationId = randomUUID();
    const stagedDbPath = getStagedDbPath(params.targetDbPath, migrationId);
    const canonicalStagedDbPath = canonicalizeTargetPath(stagedDbPath);
    unpersistedStagedDbPath = stagedDbPath;

    mediaStageDir = fs.mkdtempSync(path.join(dbParentDir, '.migrate-stage-'));
    const stagedMediaDir = path.join(mediaStageDir, 'media');

    let mediaCopied = false;
    if (fs.existsSync(srcMedia)) {
      fs.cpSync(srcMedia, stagedMediaDir, { recursive: true, verbatimSymlinks: true });
      mediaCopied = true;
    } else {
      fs.mkdirSync(stagedMediaDir, { recursive: true, mode: 0o700 });
    }

    const validated = stageAndValidateDb({
      srcDb,
      stagedDbPath,
      mediaVerifyDir: stagedMediaDir,
      allowMissingMedia: Boolean(params.allowMissingMedia),
    });

    // Exclusive ownership stamp creation — aborts before publication on any collision (regular file or symlink)
    writeMediaOwnerStampExclusive(stagedMediaDir, migrationId);

    const startedAt = new Date().toISOString();

    // Phase 1: persist marker & retain stagedDbPath on disk from this point onward
    writeMarkerAtomic(pendingMarkerPath, {
      version: 2,
      migration_id: migrationId,
      phase: 'publishing_media',
      ...expectedPaths,
      staged_db_path: canonicalStagedDbPath,
      staged_db_sha256: validated.sha256,
      media_copied: mediaCopied,
      normalized_media_paths: validated.normalizedPaths,
      media_verified: validated.mediaVerified,
      media_missing: validated.mediaMissing,
      started_at: startedAt,
    });
    // Marker is now durable; keep stagedDbPath intact across any crash for deterministic recovery!
    unpersistedStagedDbPath = null;

    if (fs.existsSync(params.targetMediaRoot)) {
      fs.rmdirSync(params.targetMediaRoot);
    }
    publishDirectoryNoClobber(stagedMediaDir, params.targetMediaRoot);
    const mediaStat = fs.lstatSync(params.targetMediaRoot);

    // Phase 2: record published media inode/dev identity before atomically linking retained staged DB
    writeMarkerAtomic(pendingMarkerPath, {
      version: 2,
      migration_id: migrationId,
      phase: 'publishing_db',
      ...expectedPaths,
      staged_db_path: canonicalStagedDbPath,
      staged_db_sha256: validated.sha256,
      media_dir_dev: mediaStat.dev,
      media_dir_ino: mediaStat.ino,
      media_copied: mediaCopied,
      normalized_media_paths: validated.normalizedPaths,
      media_verified: validated.mediaVerified,
      media_missing: validated.mediaMissing,
      started_at: startedAt,
    });

    publishDbAtomicNoClobber(stagedDbPath, params.targetDbPath);

    // Clean up temporary ownership stamp & marker without swallowing removal errors
    removeMediaOwnerStampVerified(params.targetMediaRoot, migrationId);
    fs.unlinkSync(pendingMarkerPath);

    return {
      ok: true,
      recovered_incomplete: false,
      migrated_db: params.targetDbPath,
      migrated_media: mediaCopied ? params.targetMediaRoot : null,
      normalized_media_paths: validated.normalizedPaths,
      media_verified: validated.mediaVerified,
      media_missing: validated.mediaMissing,
      ...validated.status,
    };
  } finally {
    if (mediaStageDir) {
      fs.rmSync(mediaStageDir, { recursive: true, force: true });
    }
    if (unpersistedStagedDbPath) {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.unlinkSync(`${unpersistedStagedDbPath}${suffix}`);
        } catch {}
      }
    }
    stateLock.release();
  }
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || command === '--help') {
    output({
      ok: true,
      commands: [
        'status [--state-dir DIR]',
        'latest [--chat-id ID] [--limit N] [--direction inbound|outbound]',
        'search --query TEXT [--chat-id ID] [--limit N]',
        'chats [--limit N]',
        'rename --chat-id ID --name NAME',
        'retry-media [--limit N]',
        'migrate-legacy --from-var /path/to/old/var [--state-dir DIR] [--allow-missing-media]',
      ],
    });
    return;
  }

  const needsCreds = command === 'retry-media';
  const config = loadConfig({
    stateDirOverride: options['state-dir'],
    configFileOverride: options.config,
    allowMissingCredentials: !needsCreds,
  });

  if (command === 'migrate-legacy') {
    const fromVar = options['from-var'];
    if (!fromVar) throw new Error('--from-var is required');
    const result = migrateLegacyArchive({
      fromVarDir: fromVar,
      targetStateDir: config.stateDir,
      targetDbPath: config.databasePath,
      targetMediaRoot: config.mediaRoot,
      allowMissingMedia: options['allow-missing-media'] === '1',
    });
    output(result);
    return;
  }

  // Always refuse to open or create a DB while an interrupted migration marker is pending.
  assertNoPendingMigration(config.stateDir);

  const isReadOnlyCommand = ['status', 'latest', 'search', 'chats'].includes(command);
  if (isReadOnlyCommand) {
    if (!fs.existsSync(config.databasePath)) {
      if (fs.existsSync(config.stateDir)) {
        const probeLock = acquireStateDirLock(config.stateDir);
        try {
          assertNoPendingMigration(config.stateDir);
        } finally {
          probeLock.release();
        }
      }
      if (!fs.existsSync(config.databasePath)) {
        if (command === 'status') {
          output({
            ok: true,
            state_dir: config.stateDir,
            database_exists: false,
            database_readable: false,
            message_count: 0,
            chat_count: 0,
          });
        } else if (command === 'chats') {
          output({ ok: true, count: 0, chats: [] });
        } else {
          output({ ok: true, count: 0, messages: [] });
        }
        return;
      }
    }

    const db = openDatabase(config.databasePath, { readOnly: true });
    try {
      if (command === 'status') {
        output({ ok: true, state_dir: config.stateDir, database_exists: true, ...getArchiveStatus(db) });
      } else if (command === 'latest') {
        const limit = options.limit ? Number(options.limit) : 20;
        const direction =
          options.direction === 'inbound' || options.direction === 'outbound'
            ? options.direction
            : undefined;
        const messages = fetchMessages(db, config.mediaRoot, {
          chatId: options['chat-id'],
          limit,
          direction,
          order: 'desc',
        });
        output({ ok: true, count: messages.length, messages });
      } else if (command === 'search') {
        const query = options.query ?? options.contains;
        if (!query) throw new Error('--query is required');
        const limit = options.limit ? Number(options.limit) : 20;
        const direction =
          options.direction === 'inbound' || options.direction === 'outbound'
            ? options.direction
            : undefined;
        const messages = searchMessages(db, config.mediaRoot, {
          query,
          chatId: options['chat-id'],
          direction,
          limit,
        });
        output({ ok: true, count: messages.length, messages });
      } else if (command === 'chats') {
        const limit = options.limit ? Number(options.limit) : 50;
        const chats = listChats(db, limit);
        output({ ok: true, count: chats.length, chats });
      }
    } finally {
      db.close();
    }
    return;
  }

  // Write commands (`rename`, `retry-media`): if DB does not exist yet, coordinate under
  // stateDir lock and re-verify no pending migration before creating it.
  let creationLock: { release(): void } | null = null;
  if (!fs.existsSync(config.databasePath)) {
    creationLock = acquireStateDirLock(config.stateDir);
  }
  let db: Database;
  try {
    assertNoPendingMigration(config.stateDir);
    ensureRuntimeDirectories(config);
    db = openDatabase(config.databasePath);
  } finally {
    creationLock?.release();
  }

  try {
    if (command === 'rename') {
      if (!options['chat-id'] || !options.name) throw new Error('--chat-id and --name are required');
      output({ ok: true, ...renameChat(db, options['chat-id'], options.name) });
    } else if (command === 'retry-media') {
      const limit = options.limit ? Number(options.limit) : 20;
      const logger = createLogger('error');
      const client = new WSClient({
        botId: config.botId,
        secret: config.secret,
        ...(config.wsUrl ? { wsUrl: config.wsUrl } : {}),
        logger,
      });
      const rows = listRetryableMedia(db, limit);
      const results = [];
      for (const item of rows) {
        try {
          const saved = await downloadAndArchive({ client, item, mediaRoot: config.mediaRoot });
          markMediaDownloaded(db, Number(item.id), saved);
          results.push({ media_local_id: Number(item.id), status: 'downloaded', path: saved.absolutePath });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          markMediaFailed(db, Number(item.id), msg);
          results.push({ media_local_id: Number(item.id), status: 'failed', error: msg });
        }
      }
      output({ ok: results.every((r) => r.status === 'downloaded'), attempted: results.length, results });
    } else {
      throw new Error(`Unknown command: ${command}`);
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  void main().catch((error) => {
    output({ ok: false, error: error instanceof Error ? error.message : String(error) }, 1);
  });
}
