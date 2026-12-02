import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedInboundMessage, NormalizedMediaItem } from './normalize.ts';
import { resolveMediaAbsolutePath } from './media.ts';

export const SCHEMA_VERSION = 5;

export interface StoredMediaRow {
  local_id: number;
  media_type: string;
  original_name: string | null;
  mime_type: string | null;
  relative_path: string | null;
  absolute_path: string | null;
  byte_size: number | null;
  sha256: string | null;
  download_status: string;
}

export interface StoredMessage {
  local_id: number;
  source_message_id: string | null;
  time: string;
  direction: 'inbound' | 'outbound';
  chat_id: string | null;
  chat_type: 'single' | 'group' | 'unknown';
  chat_name: string | null;
  sender_id: string | null;
  message_type: string;
  text: string;
  media: StoredMediaRow[];
}

export interface ChatSummary {
  chat_id: string;
  chat_type: 'single' | 'group' | 'unknown';
  display_name: string | null;
  first_seen_at: string;
  last_seen_at: string;
  message_count: number;
  last_message_preview: string;
}

export interface InsertedMediaItem extends NormalizedMediaItem {
  id: number;
  messageId: number;
}

export interface RouteFilterCriteria {
  chatIds?: string[];
  chatTypes?: Array<'single' | 'group'>;
  chatNames?: string[];
}

export function openDatabase(databasePath: string, { readOnly = false } = {}): Database {
  const isMemory = databasePath === ':memory:';
  if (!readOnly && !isMemory) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
  }
  const db = new Database(databasePath, { readonly: readOnly, create: !readOnly });
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (!readOnly) {
    if (!isMemory) {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    }
    migrate(db);
  }
  return db;
}

function transaction<T>(db: Database, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw error;
  }
}

function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const row = db
    .query('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number };
  const current = Number(row.version);

  if (current > SCHEMA_VERSION) {
    throw new Error(`Database schema ${current} is newer than supported ${SCHEMA_VERSION}`);
  }

  if (current < 1) {
    transaction(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL CHECK (source IN ('ws', 'wecom_cli')),
          source_message_id TEXT,
          client_message_id TEXT UNIQUE,
          direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
          conversation_namespace TEXT NOT NULL CHECK (conversation_namespace IN ('ws', 'cli')),
          conversation_ref TEXT,
          conversation_type TEXT NOT NULL CHECK (conversation_type IN ('single', 'group', 'unknown')),
          sender_ref TEXT,
          message_type TEXT NOT NULL,
          text_content TEXT,
          raw_json TEXT,
          platform_created_at TEXT,
          recorded_at TEXT NOT NULL,
          send_status TEXT,
          UNIQUE(source, source_message_id)
        );
        CREATE INDEX IF NOT EXISTS messages_recorded_at_idx ON messages(recorded_at DESC);
        CREATE INDEX IF NOT EXISTS messages_direction_idx ON messages(direction);
        CREATE INDEX IF NOT EXISTS messages_message_type_idx ON messages(message_type);

        CREATE TABLE IF NOT EXISTS media (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          media_type TEXT NOT NULL,
          original_name TEXT,
          mime_type TEXT,
          relative_path TEXT,
          byte_size INTEGER,
          sha256 TEXT,
          download_status TEXT NOT NULL CHECK (download_status IN ('pending', 'downloaded', 'failed', 'copied')),
          error_message TEXT,
          metadata_json TEXT,
          download_url TEXT,
          aes_key TEXT
        );
        CREATE INDEX IF NOT EXISTS media_message_id_idx ON media(message_id);
        CREATE INDEX IF NOT EXISTS media_download_status_idx ON media(download_status);

        CREATE TABLE IF NOT EXISTS runtime_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS paseo_channels (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_namespace TEXT NOT NULL,
          conversation_ref TEXT NOT NULL,
          conversation_type TEXT NOT NULL CHECK (conversation_type IN ('single', 'group', 'unknown')),
          display_name TEXT,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          UNIQUE(conversation_namespace, conversation_ref)
        );
        CREATE INDEX IF NOT EXISTS paseo_channels_last_seen_idx ON paseo_channels(last_seen_at DESC);
      `);
      db.query('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(
        1,
        new Date().toISOString(),
      );
    });
  }

  if (current < 5) {
    transaction(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS paseo_channels (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_namespace TEXT NOT NULL,
          conversation_ref TEXT NOT NULL,
          conversation_type TEXT NOT NULL CHECK (conversation_type IN ('single', 'group', 'unknown')),
          display_name TEXT,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          UNIQUE(conversation_namespace, conversation_ref)
        );
        CREATE INDEX IF NOT EXISTS paseo_channels_last_seen_idx ON paseo_channels(last_seen_at DESC);
        CREATE INDEX IF NOT EXISTS messages_conversation_ref_idx
          ON messages(conversation_ref, recorded_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS messages_sender_ref_idx ON messages(sender_ref);
      `);
      db.query('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(
        5,
        new Date().toISOString(),
      );
    });
  }
}

/**
 * Strips legacy `var/media/` or `./var/media/` prefixes from migrated media rows
 * so stored paths are canonical relative paths inside `mediaRoot`.
 */
export function normalizeLegacyMediaPaths(db: Database): number {
  return transaction(db, () => {
    const rows = db
      .query(
        "SELECT id, relative_path FROM media WHERE relative_path LIKE 'var/media/%' OR relative_path LIKE './var/media/%'",
      )
      .all() as Array<{ id: number; relative_path: string }>;
    const update = db.query('UPDATE media SET relative_path = ? WHERE id = ?');
    let count = 0;
    for (const row of rows) {
      const normalized = row.relative_path.replace(/^(?:\.\/)?var\/media\//, '');
      if (normalized && normalized !== row.relative_path) {
        update.run(normalized, row.id);
        count += 1;
      }
    }
    return count;
  });
}

export function insertInbound(
  db: Database,
  message: NormalizedInboundMessage,
): { inserted: boolean; messageId: number; media: InsertedMediaItem[] } {
  return transaction(db, () => {
    const result = db
      .query(
        `
        INSERT INTO messages (
          source, source_message_id, direction, conversation_namespace, conversation_ref,
          conversation_type, sender_ref, message_type, text_content, raw_json,
          platform_created_at, recorded_at
        ) VALUES ('ws', ?, 'inbound', 'ws', ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, source_message_id) DO NOTHING
      `,
      )
      .run(
        message.sourceMessageId,
        message.conversationRef,
        message.conversationType,
        message.senderRef,
        message.messageType,
        message.textContent,
        message.rawJson,
        message.platformCreatedAt,
        message.recordedAt,
      );

    if (result.changes === 0) {
      const existing = db
        .query("SELECT id FROM messages WHERE source = 'ws' AND source_message_id = ?")
        .get(message.sourceMessageId) as { id: number };
      return { inserted: false, messageId: Number(existing.id), media: [] };
    }

    const messageId = Number(result.lastInsertRowid);
    if (message.conversationRef) {
      db.query(
        `
        INSERT INTO paseo_channels (
          conversation_namespace, conversation_ref, conversation_type,
          first_seen_at, last_seen_at
        ) VALUES ('ws', ?, ?, ?, ?)
        ON CONFLICT(conversation_namespace, conversation_ref) DO UPDATE SET
          conversation_type = CASE
            WHEN excluded.conversation_type <> 'unknown' THEN excluded.conversation_type
            ELSE paseo_channels.conversation_type
          END,
          last_seen_at = MAX(paseo_channels.last_seen_at, excluded.last_seen_at)
      `,
      ).run(message.conversationRef, message.conversationType, message.recordedAt, message.recordedAt);
    }

    const insertMedia = db.query(
      `
      INSERT INTO media (
        message_id, media_type, original_name, mime_type, download_status,
        metadata_json, download_url, aes_key
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
    `,
    );

    const media: InsertedMediaItem[] = message.media.map((item) => {
      const mediaResult = insertMedia.run(
        messageId,
        item.mediaType,
        item.originalName,
        item.mimeType,
        item.metadataJson,
        item.downloadUrl,
        item.aesKey,
      );
      return { ...item, id: Number(mediaResult.lastInsertRowid), messageId };
    });

    return { inserted: true, messageId, media };
  });
}

export interface OutboundMessageInput {
  clientMessageId: string;
  sourceMessageId?: string | null;
  conversationRef: string;
  conversationType?: 'single' | 'group' | 'unknown';
  messageType: string;
  textContent: string;
  rawJson?: string;
  recordedAt?: string;
}

export function insertOutbound(
  db: Database,
  record: OutboundMessageInput,
): { inserted: boolean; messageId: number } {
  const recordedAt = record.recordedAt ?? new Date().toISOString();
  return transaction(db, () => {
    const inferredType =
      record.conversationType ??
      (db
        .query("SELECT conversation_type FROM paseo_channels WHERE conversation_ref = ? ORDER BY id ASC LIMIT 1")
        .get(record.conversationRef) as { conversation_type: 'single' | 'group' | 'unknown' } | null)
        ?.conversation_type ??
      'unknown';

    const result = db
      .query(
        `
        INSERT INTO messages (
          source, source_message_id, client_message_id, direction, conversation_namespace,
          conversation_ref, conversation_type, message_type, text_content, raw_json,
          platform_created_at, recorded_at, send_status
        ) VALUES ('ws', ?, ?, 'outbound', 'ws', ?, ?, ?, ?, ?, ?, ?, 'sent')
        ON CONFLICT(client_message_id) DO NOTHING
      `,
      )
      .run(
        record.sourceMessageId ?? null,
        record.clientMessageId,
        record.conversationRef,
        inferredType,
        record.messageType,
        record.textContent,
        record.rawJson ?? JSON.stringify({ archived_by: 'wecom-channel-sdk' }),
        recordedAt,
        recordedAt,
      );

    if (result.changes === 0) {
      const existing = db
        .query('SELECT id FROM messages WHERE client_message_id = ?')
        .get(record.clientMessageId) as { id: number };
      return { inserted: false, messageId: Number(existing.id) };
    }

    const messageId = Number(result.lastInsertRowid);
    db.query(
      `
      INSERT INTO paseo_channels (
        conversation_namespace, conversation_ref, conversation_type,
        first_seen_at, last_seen_at
      ) VALUES ('ws', ?, ?, ?, ?)
      ON CONFLICT(conversation_namespace, conversation_ref) DO UPDATE SET
        last_seen_at = MAX(paseo_channels.last_seen_at, excluded.last_seen_at)
    `,
    ).run(record.conversationRef, inferredType, recordedAt, recordedAt);

    return { inserted: true, messageId };
  });
}

export function insertOutboundMedia(
  db: Database,
  messageId: number,
  media: {
    mediaType: string;
    originalName: string | null;
    mimeType: string | null;
    relativePath: string | null;
    byteSize: number | null;
    sha256: string | null;
    downloadStatus: 'copied' | 'failed';
    errorMessage: string | null;
    metadataJson: string;
  },
): number {
  const result = db
    .query(
      `
      INSERT INTO media (
        message_id, media_type, original_name, mime_type, relative_path, byte_size,
        sha256, download_status, error_message, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      messageId,
      media.mediaType,
      media.originalName,
      media.mimeType,
      media.relativePath,
      media.byteSize,
      media.sha256,
      media.downloadStatus,
      media.errorMessage ? redactError(media.errorMessage) : null,
      media.metadataJson,
    );
  return Number(result.lastInsertRowid);
}

export function markMediaDownloaded(
  db: Database,
  mediaId: number,
  file: {
    originalName: string | null;
    mimeType: string | null;
    relativePath: string;
    byteSize: number;
    sha256: string;
  },
): void {
  db.query(
    `
    UPDATE media
    SET original_name = COALESCE(?, original_name),
        mime_type = COALESCE(?, mime_type),
        relative_path = ?,
        byte_size = ?,
        sha256 = ?,
        download_status = 'downloaded',
        error_message = NULL,
        download_url = NULL,
        aes_key = NULL
    WHERE id = ?
  `,
  ).run(file.originalName, file.mimeType, file.relativePath, file.byteSize, file.sha256, mediaId);
}

export function markMediaFailed(
  db: Database,
  mediaId: number,
  errorMessage: string,
  now: Date = new Date(),
): boolean {
  return transaction(db, () => {
    const existing = db
      .query(
        "SELECT download_status, download_url, metadata_json FROM media WHERE id = ?",
      )
      .get(mediaId) as {
      download_status: string;
      download_url: string | null;
      metadata_json: string | null;
    } | null;
    // Never downgrade an already downloaded/copied row or a row whose URL was cleared
    if (
      !existing ||
      (existing.download_status !== 'pending' && existing.download_status !== 'failed') ||
      !existing.download_url
    ) {
      return false;
    }
    let meta: Record<string, unknown> = {};
    if (existing.metadata_json) {
      try {
        const parsed = JSON.parse(existing.metadata_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          meta = { ...(parsed as Record<string, unknown>) };
        }
      } catch {
        meta = {};
      }
    }
    const prevAttempts =
      typeof meta.retry_count === 'number' && Number.isFinite(meta.retry_count) && meta.retry_count >= 0
        ? Math.floor(meta.retry_count)
        : 0;
    const retryCount = prevAttempts + 1;
    const backoffSeconds = Math.min(3600, 30 * 2 ** Math.min(retryCount - 1, 7));
    meta.retry_count = retryCount;
    meta.last_retry_at = now.toISOString();
    meta.next_retry_at = new Date(now.getTime() + backoffSeconds * 1000).toISOString();

    const updated = db
      .query(
        `
        UPDATE media
        SET download_status = 'failed', error_message = ?, metadata_json = ?
        WHERE id = ? AND download_status IN ('pending', 'failed') AND download_url IS NOT NULL
      `,
      )
      .run(redactError(errorMessage), JSON.stringify(meta), mediaId);
    return updated.changes > 0;
  });
}

/**
 * Returns distinct chat IDs that own an archived media file inside `mediaRoot`.
 * Uses the exact same canonical resolution rules as `resolveMediaAbsolutePath` so relative
 * paths, legacy `var/media/` prefixes, and stored absolute paths inside `mediaRoot` agree.
 */
export function getMediaOwnerChatIds(
  db: Database,
  mediaRoot: string,
  resolvedFilePath: string,
): string[] {
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(mediaRoot);
    realTarget = fs.realpathSync(resolvedFilePath);
  } catch {
    return [];
  }
  const rel = path.relative(realRoot, realTarget).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return [];

  const exactCandidates = Array.from(
    new Set([
      rel,
      `var/media/${rel}`,
      `./var/media/${rel}`,
      realTarget,
      path.join(path.resolve(mediaRoot), rel),
    ]),
  );
  const placeholders = exactCandidates.map(() => '?').join(', ');
  const exactRows = db
    .query(
      `
      SELECT DISTINCT m.conversation_ref AS chat_id
      FROM media md
      JOIN messages m ON m.id = md.message_id
      WHERE md.relative_path IN (${placeholders})
        AND m.conversation_ref IS NOT NULL
    `,
    )
    .all(...exactCandidates) as Array<{ chat_id: string }>;

  const owners = new Set<string>(exactRows.map((row) => row.chat_id));

  // Also check any stored paths sharing the same basename via canonical resolveMediaAbsolutePath
  // (covers unnormalized relative or symlink-aliased absolute paths inside mediaRoot).
  const baseName = path.basename(realTarget);
  const candidateRows = db
    .query(
      `
      SELECT md.relative_path, m.conversation_ref AS chat_id
      FROM media md
      JOIN messages m ON m.id = md.message_id
      WHERE (md.relative_path = ? OR md.relative_path LIKE ? ESCAPE '\\')
        AND m.conversation_ref IS NOT NULL
    `,
    )
    .all(baseName, `%/${escapeLike(baseName)}`) as Array<{
    relative_path: string;
    chat_id: string;
  }>;

  for (const row of candidateRows) {
    if (owners.has(row.chat_id)) continue;
    const resolved = resolveMediaAbsolutePath(mediaRoot, row.relative_path);
    if (resolved === realTarget) {
      owners.add(row.chat_id);
    }
  }

  return [...owners];
}

/**
 * Prioritizes `pending` rows first and rotates due `failed` rows by attempt count and next_retry_at
 * (with exponential backoff), so permanently expired URLs never starve newer or fewer-attempt items.
 */
export function listRetryableMedia(
  db: Database,
  limit = 20,
  now: Date = new Date(),
): Array<Record<string, any>> {
  const nowIso = now.toISOString();
  return db
    .query(
      `
      SELECT media.*, messages.source_message_id, messages.platform_created_at, messages.recorded_at
      FROM media
      JOIN messages ON messages.id = media.message_id
      WHERE media.download_status IN ('pending', 'failed')
        AND media.download_url IS NOT NULL
        AND (
          media.download_status = 'pending'
          OR (
            CASE
              WHEN json_valid(media.metadata_json)
                THEN COALESCE(json_extract(media.metadata_json, '$.next_retry_at'), '')
              ELSE ''
            END
          ) <= ?
        )
      ORDER BY CASE WHEN media.download_status = 'pending' THEN 0 ELSE 1 END ASC,
               CASE
                 WHEN json_valid(media.metadata_json)
                   THEN COALESCE(CAST(json_extract(media.metadata_json, '$.retry_count') AS INTEGER), 0)
                 ELSE 0
               END ASC,
               CASE
                 WHEN json_valid(media.metadata_json)
                   THEN COALESCE(json_extract(media.metadata_json, '$.next_retry_at'), '')
                 ELSE ''
               END ASC,
               media.id DESC
      LIMIT ?
    `,
    )
    .all(nowIso, limit) as Array<Record<string, any>>;
}

export function getChatRecord(
  db: Database,
  chatId: string,
): { chat_id: string; chat_type: 'single' | 'group' | 'unknown'; display_name: string | null } | null {
  const row = db
    .query(
      `
      SELECT conversation_ref AS chat_id, conversation_type AS chat_type, display_name
      FROM paseo_channels
      WHERE conversation_ref = ?
      ORDER BY id ASC LIMIT 1
    `,
    )
    .get(chatId) as { chat_id: string; chat_type: 'single' | 'group' | 'unknown'; display_name: string | null } | null;
  return row ?? null;
}

export function resolveMatchingChatIds(db: Database, filter: RouteFilterCriteria): string[] {
  const rows = db
    .query('SELECT conversation_ref AS chat_id, conversation_type AS chat_type, display_name FROM paseo_channels')
    .all() as Array<{ chat_id: string; chat_type: string; display_name: string | null }>;

  const matched = new Set<string>();
  for (const row of rows) {
    if (filter.chatIds && filter.chatIds.length > 0 && !filter.chatIds.includes(row.chat_id)) continue;
    if (
      filter.chatTypes &&
      filter.chatTypes.length > 0 &&
      !filter.chatTypes.includes(row.chat_type as 'single' | 'group')
    ) {
      continue;
    }
    if (filter.chatNames && filter.chatNames.length > 0) {
      const name = row.display_name?.trim() ?? '';
      if (!name || !filter.chatNames.includes(name)) continue;
    }
    matched.add(row.chat_id);
  }

  // If the filter explicitly names chatIds (and has no type/name constraint), also allow those exact IDs
  // even before their first message is recorded.
  if (
    filter.chatIds &&
    filter.chatIds.length > 0 &&
    (!filter.chatTypes || filter.chatTypes.length === 0) &&
    (!filter.chatNames || filter.chatNames.length === 0)
  ) {
    for (const id of filter.chatIds) matched.add(id);
  }

  return [...matched];
}

function hydrateMedia(db: Database, messageId: number, mediaRoot: string): StoredMediaRow[] {
  const rows = db
    .query(
      `
      SELECT id AS local_id, media_type, original_name, mime_type, relative_path,
             byte_size, sha256, download_status
      FROM media
      WHERE message_id = ?
      ORDER BY id ASC
    `,
    )
    .all(messageId) as Array<Omit<StoredMediaRow, 'absolute_path'>>;

  return rows.map((row) => ({
    ...row,
    local_id: Number(row.local_id),
    absolute_path: resolveMediaAbsolutePath(mediaRoot, row.relative_path),
  }));
}

function mapMessageRow(row: any, db: Database, mediaRoot: string): StoredMessage {
  return {
    local_id: Number(row.local_id),
    source_message_id: row.source_message_id ?? null,
    time: row.platform_created_at ?? row.recorded_at,
    direction: row.direction,
    chat_id: row.conversation_ref ?? null,
    chat_type: row.conversation_type,
    chat_name: row.chat_name ?? null,
    sender_id: row.sender_ref ?? null,
    message_type: row.message_type,
    text: row.text_content ?? '',
    media: hydrateMedia(db, Number(row.local_id), mediaRoot),
  };
}

export function fetchMessages(
  db: Database,
  mediaRoot: string,
  options: {
    chatId?: string;
    allowedChatIds?: string[];
    limit?: number;
    beforeLocalId?: number;
    direction?: 'inbound' | 'outbound';
    order?: 'asc' | 'desc';
  } = {},
): StoredMessage[] {
  if (options.allowedChatIds !== undefined && options.allowedChatIds.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (options.chatId) {
    where.push('m.conversation_ref = ?');
    params.push(options.chatId);
  } else if (options.allowedChatIds !== undefined) {
    const placeholders = options.allowedChatIds.map(() => '?').join(', ');
    where.push(`m.conversation_ref IN (${placeholders})`);
    params.push(...options.allowedChatIds);
  }

  if (options.direction) {
    where.push('m.direction = ?');
    params.push(options.direction);
  }

  // Use the exact same (effective timestamp, local_id) tuple for cursor pagination
  // as the ORDER BY clause so late-arriving older frames are never skipped.
  // Also scope cursor lookup to the caller's allowed chat(s) to avoid cross-chat cursor probing.
  if (options.beforeLocalId !== undefined) {
    let cursor: { id: number; effective_ts: string } | null = null;
    if (options.chatId) {
      cursor = db
        .query(
          'SELECT id, COALESCE(platform_created_at, recorded_at) AS effective_ts FROM messages WHERE id = ? AND conversation_ref = ?',
        )
        .get(options.beforeLocalId, options.chatId) as { id: number; effective_ts: string } | null;
    } else if (options.allowedChatIds !== undefined) {
      const placeholders = options.allowedChatIds.map(() => '?').join(', ');
      cursor = db
        .query(
          `SELECT id, COALESCE(platform_created_at, recorded_at) AS effective_ts FROM messages WHERE id = ? AND conversation_ref IN (${placeholders})`,
        )
        .get(options.beforeLocalId, ...options.allowedChatIds) as {
        id: number;
        effective_ts: string;
      } | null;
    } else {
      cursor = db
        .query('SELECT id, COALESCE(platform_created_at, recorded_at) AS effective_ts FROM messages WHERE id = ?')
        .get(options.beforeLocalId) as { id: number; effective_ts: string } | null;
    }
    if (cursor) {
      where.push(
        '(COALESCE(m.platform_created_at, m.recorded_at) < ? OR (COALESCE(m.platform_created_at, m.recorded_at) = ? AND m.id < ?))',
      );
      params.push(cursor.effective_ts, cursor.effective_ts, Number(cursor.id));
    } else {
      where.push('m.id < ?');
      params.push(options.beforeLocalId);
    }
  }

  const rows = db
    .query(
      `
      SELECT m.id AS local_id, m.source_message_id, m.direction,
             m.conversation_ref, m.conversation_type, m.sender_ref,
             m.message_type, m.text_content, m.platform_created_at, m.recorded_at,
             (
               SELECT c.display_name FROM paseo_channels c
               WHERE c.conversation_ref = m.conversation_ref AND c.display_name IS NOT NULL
               ORDER BY c.id ASC LIMIT 1
             ) AS chat_name
      FROM messages m
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY COALESCE(m.platform_created_at, m.recorded_at) DESC, m.id DESC
      LIMIT ?
    `,
    )
    .all(...params, limit);

  const hydrated = rows.map((row) => mapMessageRow(row, db, mediaRoot));
  return options.order === 'desc' ? hydrated : hydrated.reverse();
}

export function searchMessages(
  db: Database,
  mediaRoot: string,
  options: {
    query: string;
    chatId?: string;
    allowedChatIds?: string[];
    direction?: 'inbound' | 'outbound';
    limit?: number;
  },
): StoredMessage[] {
  if (options.allowedChatIds !== undefined && options.allowedChatIds.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const where: string[] = ["m.text_content LIKE ? ESCAPE '\\'"];
  const params: Array<string | number> = [`%${escapeLike(options.query)}%`];

  if (options.chatId) {
    where.push('m.conversation_ref = ?');
    params.push(options.chatId);
  } else if (options.allowedChatIds !== undefined) {
    const placeholders = options.allowedChatIds.map(() => '?').join(', ');
    where.push(`m.conversation_ref IN (${placeholders})`);
    params.push(...options.allowedChatIds);
  }

  if (options.direction) {
    where.push('m.direction = ?');
    params.push(options.direction);
  }

  const rows = db
    .query(
      `
      SELECT m.id AS local_id, m.source_message_id, m.direction,
             m.conversation_ref, m.conversation_type, m.sender_ref,
             m.message_type, m.text_content, m.platform_created_at, m.recorded_at,
             (
               SELECT c.display_name FROM paseo_channels c
               WHERE c.conversation_ref = m.conversation_ref AND c.display_name IS NOT NULL
               ORDER BY c.id ASC LIMIT 1
             ) AS chat_name
      FROM messages m
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(m.platform_created_at, m.recorded_at) DESC, m.id DESC
      LIMIT ?
    `,
    )
    .all(...params, limit);

  return rows.map((row) => mapMessageRow(row, db, mediaRoot));
}

export function listChats(
  db: Database,
  limit = 50,
  options: { allowedChatIds?: string[] } = {},
): ChatSummary[] {
  if (options.allowedChatIds !== undefined && options.allowedChatIds.length === 0) {
    return [];
  }
  const safeLimit = Math.max(1, Math.min(limit, 200));
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (options.allowedChatIds !== undefined) {
    const placeholders = options.allowedChatIds.map(() => '?').join(', ');
    where.push(`c.conversation_ref IN (${placeholders})`);
    params.push(...options.allowedChatIds);
  }

  const rows = db
    .query(
      `
      SELECT c.conversation_ref AS chat_id,
             c.conversation_type AS chat_type,
             c.display_name,
             c.first_seen_at,
             c.last_seen_at,
             (
               SELECT COUNT(*) FROM messages m WHERE m.conversation_ref = c.conversation_ref
             ) AS message_count,
             (
               SELECT m.text_content FROM messages m
               WHERE m.conversation_ref = c.conversation_ref
               ORDER BY COALESCE(m.platform_created_at, m.recorded_at) DESC, m.id DESC
               LIMIT 1
             ) AS last_text
      FROM paseo_channels c
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY c.last_seen_at DESC, c.id DESC
      LIMIT ?
    `,
    )
    .all(...params, safeLimit) as Array<any>;

  return rows.map((row) => ({
    chat_id: row.chat_id,
    chat_type: row.chat_type,
    display_name: row.display_name ?? null,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    message_count: Number(row.message_count ?? 0),
    last_message_preview: previewText(row.last_text),
  }));
}

export function getChatDisplayName(db: Database, chatId: string | null): string | null {
  if (!chatId) return null;
  const row = db
    .query(
      'SELECT display_name FROM paseo_channels WHERE conversation_ref = ? AND display_name IS NOT NULL ORDER BY id ASC LIMIT 1',
    )
    .get(chatId) as { display_name: string } | null;
  return row?.display_name ?? null;
}

export function renameChat(
  db: Database,
  chatId: string,
  displayName: string,
): { chat_id: string; display_name: string; created: boolean } {
  const cleanName = displayName.trim();
  if (!cleanName) throw new Error('Chat display name must be non-empty');
  return transaction(db, () => {
    const updated = db
      .query('UPDATE paseo_channels SET display_name = ? WHERE conversation_ref = ?')
      .run(cleanName, chatId);
    if (updated.changes > 0) {
      return { chat_id: chatId, display_name: cleanName, created: false };
    }
    const now = new Date().toISOString();
    const msgType = db
      .query('SELECT conversation_type FROM messages WHERE conversation_ref = ? ORDER BY id DESC LIMIT 1')
      .get(chatId) as { conversation_type: 'single' | 'group' | 'unknown' } | null;
    db.query(
      `
      INSERT INTO paseo_channels (
        conversation_namespace, conversation_ref, conversation_type, display_name, first_seen_at, last_seen_at
      ) VALUES ('ws', ?, ?, ?, ?, ?)
    `,
    ).run(chatId, msgType?.conversation_type ?? 'unknown', cleanName, now, now);
    return { chat_id: chatId, display_name: cleanName, created: true };
  });
}

export function setRuntimeState(db: Database, key: string, value: string | number): void {
  db.query(
    `
    INSERT INTO runtime_state(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `,
  ).run(key, String(value), new Date().toISOString());
}

export function getArchiveStatus(db: Database) {
  const hasTable = (name: string): boolean =>
    Boolean(
      db.query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  const scalar = (sql: string) => (db.query(sql).get() as { value: any } | null)?.value ?? null;
  const stateRows = hasTable('runtime_state')
    ? (db.query('SELECT key, value, updated_at FROM runtime_state').all() as Array<{
        key: string;
        value: string;
        updated_at: string;
      }>)
    : [];
  const states = Object.fromEntries(stateRows.map((row) => [row.key, row]));

  return {
    database_readable: true,
    schema_version: hasTable('schema_migrations')
      ? Number(scalar('SELECT COALESCE(MAX(version), 0) AS value FROM schema_migrations'))
      : 0,
    message_count: hasTable('messages') ? Number(scalar('SELECT COUNT(*) AS value FROM messages')) : 0,
    chat_count: hasTable('paseo_channels')
      ? Number(scalar('SELECT COUNT(*) AS value FROM paseo_channels'))
      : 0,
    last_inbound_at: hasTable('messages')
      ? scalar(
          "SELECT MAX(COALESCE(platform_created_at, recorded_at)) AS value FROM messages WHERE direction = 'inbound'",
        )
      : null,
    last_outbound_at: hasTable('messages')
      ? scalar(
          "SELECT MAX(COALESCE(platform_created_at, recorded_at)) AS value FROM messages WHERE direction = 'outbound'",
        )
      : null,
    failed_media_count: hasTable('media')
      ? Number(scalar("SELECT COUNT(*) AS value FROM media WHERE download_status = 'failed'"))
      : 0,
    connection: states.connection_status?.value ?? 'unknown',
    last_heartbeat_at: states.last_heartbeat_at?.value ?? null,
    transport_mode: states.transport_mode?.value ?? null,
  };
}

function escapeLike(value: string): string {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function previewText(value: unknown): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '(no text)';
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function redactError(value: unknown): string {
  return String(value)
    .replace(/(?:https?|wss?):\/\/\S+/gi, '[redacted-url]')
    .replace(/\b[a-zA-Z0-9_-]{32,}\b/g, '[redacted-token]')
    .slice(0, 500);
}
