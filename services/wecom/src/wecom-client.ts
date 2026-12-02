import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { WSClient } from '@wecom/aibot-node-sdk';
import { redactLogText, type Logger, type WeComConfig } from './config.ts';
import {
  getChatDisplayName,
  insertInbound,
  insertOutbound,
  insertOutboundMedia,
  markMediaDownloaded,
  markMediaFailed,
  setRuntimeState,
} from './db.ts';
import {
  archiveOutboundBuffer,
  chunkUtf8,
  downloadAndArchive,
  inferWeComMediaType,
  MAX_UPLOAD_FILES,
  readValidatedUploadFile,
  validateUploadFileMeta,
  type WeComMediaKind,
} from './media.ts';
import { normalizeFrame } from './normalize.ts';

export interface WeComSdkClient {
  connect(): unknown;
  disconnect(): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  sendMessage(chatid: string, body: any): Promise<any>;
  uploadMedia(fileBuffer: Buffer, options: { type: WeComMediaKind; filename: string }): Promise<{ media_id: string }>;
  sendMediaMessage(
    chatid: string,
    mediaType: WeComMediaKind,
    mediaId: string,
    videoOptions?: { title?: string; description?: string },
  ): Promise<any>;
  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>;
  readonly isConnected?: boolean;
}

export interface ArchivedMediaSummary {
  localId: number;
  mediaType: string;
  originalName: string | null;
  absolutePath: string | null;
  byteSize: number | null;
  downloadStatus: 'downloaded' | 'failed';
  error?: string;
}

export interface ArchivedInboundEvent {
  localId: number;
  sourceMessageId: string;
  chatId: string;
  chatType: 'single' | 'group' | 'unknown';
  chatName: string | null;
  senderId: string;
  messageType: string;
  text: string;
  /** Strictly the text authored by the current sender (excludes quoted text). */
  authoredText: string;
  /** Quoted text from a referenced message, if any. */
  quotedText: string;
  time: string;
  media: ArchivedMediaSummary[];
}

export interface SendReplyParams {
  chatId: string;
  text?: string;
  files?: string[];
  fileType?: WeComMediaKind;
  isArchivedMediaAllowed?: (resolvedPath: string) => boolean;
}

export interface SentFileSummary {
  file: string;
  media_type: WeComMediaKind;
  archived: boolean;
  local_id: number | null;
  archive_error?: string;
}

export interface SendReplyResult {
  chat_id: string;
  sent_chunks: number;
  sent_files: SentFileSummary[];
  local_ids: number[];
}

export type DeliveryOutcome =
  | 'pre_send_failed'
  | 'confirmed_rejected'
  | 'delivery_unknown'
  | 'delivered_archive_failed';

export interface PartialSendDetails extends SendReplyResult {
  partial_send: boolean;
  delivery_outcome: DeliveryOutcome;
  failed_step: string;
  uncertain_step?: string;
  error: string;
}

export class PartialSendError extends Error {
  constructor(public readonly details: PartialSendDetails) {
    super(details.error);
    this.name = 'PartialSendError';
  }
}

function formatSdkError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const frame = error as { errcode?: unknown; errmsg?: unknown; message?: unknown };
    if (typeof frame.errcode === 'number') {
      const msg = typeof frame.errmsg === 'string' && frame.errmsg ? frame.errmsg : 'WeCom server error';
      return `WeCom errcode ${frame.errcode}: ${msg}`;
    }
    if (typeof frame.message === 'string') return frame.message;
    try {
      return JSON.stringify(error);
    } catch {}
  }
  return String(error);
}

/**
 * The pinned @wecom/aibot-node-sdk rejects explicit negative acknowledgments with the raw
 * reply frame `{ errcode, errmsg }` where `errcode !== 0`. All other post-send rejections
 * (ack timeouts, "Connection manually closed ... cancelled", socket drops) leave delivery uncertain.
 */
function isConfirmedSdkRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const frame = error as { errcode?: unknown };
  return typeof frame.errcode === 'number' && frame.errcode !== 0;
}

export type ConnectionState =
  | 'idle'
  | 'verify_only'
  | 'connecting'
  | 'connected_authenticating'
  | 'authenticated'
  | 'disconnected'
  | 'reconnecting'
  | 'displaced'
  | 'stopped';

export interface WeComBridgeOptions {
  config: WeComConfig;
  db: Database;
  logger: Logger;
  transportMode: 'stdio' | 'http';
  clientFactory?: () => WeComSdkClient;
  onDisplaced?: (reason: string) => void;
}

/**
 * Wraps the SDK logger so raw inbound frames, message contents, URLs, and AES keys
 * interpolated by @wecom/aibot-node-sdk debug logs are never written to stderr.
 */
function createSafeSdkLogger(logger: Logger) {
  const filterMsg = (raw: unknown): string => {
    const text = String(raw ?? '');
    if (/(aibot_msg_callback|aibot_event_callback|aeskey|"content"\s*:|"url"\s*:)/i.test(text)) {
      return 'SDK frame log suppressed';
    }
    return redactLogText(text).slice(0, 240);
  };
  return {
    debug: () => {
      // Intentionally suppress SDK debug dumps; our own bridge logs allowlisted metadata only.
    },
    info: (msg: string) => logger.info(filterMsg(msg)),
    warn: (msg: string) => logger.warn(filterMsg(msg)),
    error: (msg: string) => logger.error(filterMsg(msg)),
  };
}

export class WeComBridge {
  private client?: WeComSdkClient;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private listeners = new Set<(event: ArchivedInboundEvent) => void>();
  private _state: ConnectionState = 'idle';
  private stopped = false;

  constructor(private readonly options: WeComBridgeOptions) {}

  get state(): ConnectionState {
    return this._state;
  }

  get isAuthenticated(): boolean {
    return this._state === 'authenticated';
  }

  subscribe(listener: (event: ArchivedInboundEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    const { config, db, logger, transportMode } = this.options;

    if (config.verifyOnly) {
      // Never write runtime_state or mutate the production DB during verify probes.
      this._state = 'verify_only';
      logger.info('verify-only mode: skipping WeCom WebSocket connection');
      return;
    }

    setRuntimeState(db, 'transport_mode', transportMode);
    setRuntimeState(db, 'listener_pid', process.pid);

    this.stopped = false;
    this.setState('connecting');

    const sdkLogger = createSafeSdkLogger(logger);

    const client = this.options.clientFactory
      ? this.options.clientFactory()
      : (new WSClient({
          botId: config.botId,
          secret: config.secret,
          ...(config.wsUrl ? { wsUrl: config.wsUrl } : {}),
          maxReconnectAttempts: -1,
          maxAuthFailureAttempts: 5,
          reconnectInterval: Math.floor(750 + Math.random() * 500),
          logger: sdkLogger,
        }) as unknown as WeComSdkClient);

    this.client = client;

    client.on('connected', () => {
      if (this.stopped || this._state === 'displaced') return;
      this.setState('connected_authenticating');
      logger.info('WeCom WebSocket connected');
    });

    client.on('authenticated', () => {
      if (this.stopped || this._state === 'displaced') return;
      this.setState('authenticated');
      setRuntimeState(db, 'last_heartbeat_at', new Date().toISOString());
      logger.info('WeCom WebSocket authenticated');
    });

    client.on('message', (frame: any) => {
      if (this.stopped || this._state === 'displaced') return;
      void this.handleInboundFrame(frame);
    });

    client.on('disconnected', (reason: unknown) => {
      if (this.stopped) return;
      const text = redactLogText(String(reason ?? '')).slice(0, 160);
      logger.warn('WeCom WebSocket disconnected', { reason: text });
      if (/new connection/i.test(text)) {
        // Stop SDK auto-reconnect immediately so we never steal back the connection in a loop.
        this.setState('displaced');
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = undefined;
        }
        try {
          this.client?.disconnect();
        } catch {}
        this.client = undefined;
        this.options.onDisplaced?.(text);
        return;
      }
      if (this._state !== 'displaced') {
        this.setState('disconnected');
      }
    });

    client.on('reconnecting', (attempt: unknown) => {
      if (this.stopped || this._state === 'displaced') return;
      this.setState('reconnecting');
      logger.warn('WeCom WebSocket reconnecting', { attempt });
    });

    client.on('error', (error: unknown) => {
      if (this.stopped) return;
      logger.error('WeCom WebSocket error', {
        error: error instanceof Error ? error.message : String(error),
      });
    });

    this.heartbeatTimer = setInterval(() => {
      if (this._state !== 'authenticated') return;
      try {
        setRuntimeState(db, 'last_heartbeat_at', new Date().toISOString());
      } catch (error) {
        logger.error('Heartbeat write failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }, 30_000);
    this.heartbeatTimer.unref?.();

    client.connect();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    try {
      this.client?.disconnect();
    } catch {}
    this.client = undefined;
    if (!this.options.config.verifyOnly) {
      try {
        this.setState('stopped');
      } catch {}
    } else {
      this._state = 'stopped';
    }
  }

  async handleInboundFrame(frame: any): Promise<ArchivedInboundEvent | null> {
    const { config, db, logger } = this.options;
    try {
      const normalized = normalizeFrame(frame);
      const inserted = insertInbound(db, normalized);
      if (!inserted.inserted) {
        logger.debug('Duplicate WeCom message ignored', { local_id: inserted.messageId });
        return null;
      }

      logger.info('WeCom message archived', {
        local_id: inserted.messageId,
        type: normalized.messageType,
        chat_type: normalized.conversationType,
        media_count: inserted.media.length,
      });

      const mediaResults: ArchivedMediaSummary[] = [];
      if (inserted.media.length > 0 && this.client) {
        const downloads = await Promise.all(
          inserted.media.map(async (item): Promise<ArchivedMediaSummary> => {
            try {
              const saved = await downloadAndArchive({
                client: this.client!,
                item: {
                  ...item,
                  sourceMessageId: normalized.sourceMessageId,
                  platformCreatedAt: normalized.platformCreatedAt,
                  recordedAt: normalized.recordedAt,
                },
                mediaRoot: config.mediaRoot,
              });
              markMediaDownloaded(db, item.id, saved);
              logger.info('Media downloaded and decrypted', {
                media_local_id: item.id,
                message_local_id: inserted.messageId,
                bytes: saved.byteSize,
              });
              return {
                localId: item.id,
                mediaType: item.mediaType,
                originalName: saved.originalName,
                absolutePath: saved.absolutePath,
                byteSize: saved.byteSize,
                downloadStatus: 'downloaded',
              };
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              markMediaFailed(db, item.id, msg);
              logger.error('Media download failed', {
                media_local_id: item.id,
                message_local_id: inserted.messageId,
                error: msg,
              });
              return {
                localId: item.id,
                mediaType: item.mediaType,
                originalName: item.originalName,
                absolutePath: null,
                byteSize: null,
                downloadStatus: 'failed',
                error: msg,
              };
            }
          }),
        );
        mediaResults.push(...downloads);
      }

      const chatId = normalized.conversationRef ?? normalized.senderRef ?? 'unknown';
      const event: ArchivedInboundEvent = {
        localId: inserted.messageId,
        sourceMessageId: normalized.sourceMessageId,
        chatId,
        chatType: normalized.conversationType,
        chatName: getChatDisplayName(db, chatId),
        senderId: normalized.senderRef ?? 'unknown',
        messageType: normalized.messageType,
        text: normalized.textContent,
        authoredText: normalized.authoredText,
        quotedText: normalized.quotedText,
        time: normalized.platformCreatedAt ?? normalized.recordedAt,
        media: mediaResults,
      };

      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (error) {
          logger.error('Inbound listener threw', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return event;
    } catch (error) {
      logger.error('Failed to process WeCom message frame', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async sendReply(params: SendReplyParams): Promise<SendReplyResult> {
    const { config, db, logger, transportMode } = this.options;
    const chatId = params.chatId.trim();
    const text = params.text ?? '';
    const files = params.files ?? [];

    if (!chatId) throw new Error('chat_id is required');
    if (!text.trim() && files.length === 0) {
      throw new Error('At least one of text or files must be provided');
    }
    if (!this.client || this._state !== 'authenticated') {
      throw new Error(`WeCom WebSocket is not authenticated (current state: ${this._state})`);
    }

    if (files.length > MAX_UPLOAD_FILES) {
      throw new PartialSendError({
        chat_id: chatId,
        sent_chunks: 0,
        sent_files: [],
        local_ids: [],
        partial_send: false,
        delivery_outcome: 'pre_send_failed',
        failed_step: 'preflight attachments',
        error: `Too many attachments in one reply (${files.length}, max ${MAX_UPLOAD_FILES})`,
      });
    }

    // Pre-flight validate every file's authorization, inode, and size BEFORE sending anything,
    // without allocating all attachment buffers in memory simultaneously.
    for (let i = 0; i < files.length; i += 1) {
      const filePath = files[i];
      try {
        validateUploadFileMeta({
          filePath,
          transportMode,
          stateDir: config.stateDir,
          mediaRoot: config.mediaRoot,
          protectedPaths: config.security.protectedPaths,
          allowedUploadDirs: config.security.allowedUploadDirs,
          isArchivedMediaAllowed: params.isArchivedMediaAllowed,
        });
      } catch (error) {
        const msg = formatSdkError(error);
        throw new PartialSendError({
          chat_id: chatId,
          sent_chunks: 0,
          sent_files: [],
          local_ids: [],
          partial_send: false,
          delivery_outcome: 'pre_send_failed',
          failed_step: `preflight file ${i + 1}/${files.length}`,
          error: msg,
        });
      }
    }

    const localIds: number[] = [];
    const sentFiles: SentFileSummary[] = [];
    let sentChunks = 0;

    if (text.trim()) {
      const chunks = chunkUtf8(text);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        try {
          await this.client.sendMessage(chatId, {
            msgtype: 'markdown',
            markdown: { content: chunk },
          });
        } catch (error) {
          const msg = formatSdkError(error);
          const stepLabel = `text chunk ${i + 1}/${chunks.length}`;
          if (isConfirmedSdkRejection(error)) {
            throw new PartialSendError({
              chat_id: chatId,
              sent_chunks: sentChunks,
              sent_files: sentFiles,
              local_ids: localIds,
              partial_send: sentChunks > 0,
              delivery_outcome: 'confirmed_rejected',
              failed_step: `send ${stepLabel}`,
              error: `WeCom rejected ${stepLabel}: ${msg}`,
            });
          }
          throw new PartialSendError({
            chat_id: chatId,
            sent_chunks: sentChunks,
            sent_files: sentFiles,
            local_ids: localIds,
            partial_send: sentChunks > 0,
            delivery_outcome: 'delivery_unknown',
            failed_step: `send ${stepLabel}`,
            uncertain_step: stepLabel,
            error: `Delivery outcome unknown for ${stepLabel} (unconfirmed post-send failure — recipient may have already received it; check before retrying): ${msg}`,
          });
        }
        // Record delivery confirmation immediately upon WeCom ack before local DB archival
        sentChunks += 1;
        try {
          const archived = insertOutbound(db, {
            clientMessageId: randomUUID(),
            conversationRef: chatId,
            messageType: 'markdown',
            textContent: chunk,
          });
          localIds.push(archived.messageId);
        } catch (error) {
          const msg = formatSdkError(error);
          throw new PartialSendError({
            chat_id: chatId,
            sent_chunks: sentChunks,
            sent_files: sentFiles,
            local_ids: localIds,
            partial_send: true,
            delivery_outcome: 'delivered_archive_failed',
            failed_step: `archive text chunk ${i + 1}/${chunks.length} (already delivered to WeCom)`,
            error: `Text chunk ${i + 1}/${chunks.length} was delivered to WeCom, but local archival failed: ${msg}`,
          });
        }
      }
      logger.info('Sent outbound WeCom text', { chat_id: chatId, chunks: sentChunks });
    }

    // Read, upload, send, and archive one attachment at a time to bound peak memory
    // while keeping exact single-buffer consistency between upload and local archive.
    for (let i = 0; i < files.length; i += 1) {
      const filePath = files[i];
      let loaded;
      try {
        loaded = readValidatedUploadFile({
          filePath,
          transportMode,
          stateDir: config.stateDir,
          mediaRoot: config.mediaRoot,
          protectedPaths: config.security.protectedPaths,
          allowedUploadDirs: config.security.allowedUploadDirs,
          isArchivedMediaAllowed: params.isArchivedMediaAllowed,
        });
      } catch (error) {
        const msg = formatSdkError(error);
        throw new PartialSendError({
          chat_id: chatId,
          sent_chunks: sentChunks,
          sent_files: sentFiles,
          local_ids: localIds,
          partial_send: sentChunks > 0 || sentFiles.length > 0,
          delivery_outcome: 'pre_send_failed',
          failed_step: `read file ${i + 1}/${files.length}`,
          error: `Failed to read attachment ${i + 1}/${files.length} before send: ${msg}`,
        });
      }

      const mediaType = params.fileType ?? inferWeComMediaType(loaded.resolvedPath);
      const fileLabel = `file ${i + 1}/${files.length} (${loaded.filename})`;

      // Upload is strictly pre-send (recipient has NOT received this file if upload fails)
      let uploaded: { media_id: string };
      try {
        uploaded = await this.client.uploadMedia(loaded.buffer, {
          type: mediaType,
          filename: loaded.filename,
        });
      } catch (error) {
        const msg = formatSdkError(error);
        throw new PartialSendError({
          chat_id: chatId,
          sent_chunks: sentChunks,
          sent_files: sentFiles,
          local_ids: localIds,
          partial_send: sentChunks > 0 || sentFiles.length > 0,
          delivery_outcome: 'pre_send_failed',
          failed_step: `upload ${fileLabel}`,
          error: `Upload failed before sending ${loaded.filename}: ${msg}`,
        });
      }

      // Send media message: distinguish explicit negative ack (confirmed_rejected) from any
      // unconfirmed post-send error/cancellation/timeout (delivery_unknown)
      try {
        await this.client.sendMediaMessage(chatId, mediaType, uploaded.media_id);
      } catch (error) {
        const msg = formatSdkError(error);
        if (isConfirmedSdkRejection(error)) {
          throw new PartialSendError({
            chat_id: chatId,
            sent_chunks: sentChunks,
            sent_files: sentFiles,
            local_ids: localIds,
            partial_send: sentChunks > 0 || sentFiles.length > 0,
            delivery_outcome: 'confirmed_rejected',
            failed_step: `send ${fileLabel}`,
            error: `WeCom rejected ${fileLabel}: ${msg}`,
          });
        }
        throw new PartialSendError({
          chat_id: chatId,
          sent_chunks: sentChunks,
          sent_files: sentFiles,
          local_ids: localIds,
          partial_send: sentChunks > 0 || sentFiles.length > 0,
          delivery_outcome: 'delivery_unknown',
          failed_step: `send ${fileLabel}`,
          uncertain_step: fileLabel,
          error: `Delivery outcome unknown for ${fileLabel} (unconfirmed post-send failure — recipient may have already received it; check before retrying): ${msg}`,
        });
      }

      // Record delivery immediately at WeCom acknowledgment before local SQLite/disk archival
      const summary: SentFileSummary = {
        file: loaded.filename,
        media_type: mediaType,
        archived: false,
        local_id: null,
      };
      sentFiles.push(summary);

      const recordedAt = new Date().toISOString();
      let archivedMessageId: number;
      try {
        const archived = insertOutbound(db, {
          clientMessageId: randomUUID(),
          conversationRef: chatId,
          messageType: mediaType,
          textContent: '',
          recordedAt,
        });
        archivedMessageId = archived.messageId;
        summary.local_id = archivedMessageId;
        localIds.push(archivedMessageId);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        summary.archive_error = msg;
        throw new PartialSendError({
          chat_id: chatId,
          sent_chunks: sentChunks,
          sent_files: sentFiles,
          local_ids: localIds,
          partial_send: true,
          delivery_outcome: 'delivered_archive_failed',
          failed_step: `archive ${fileLabel} (already delivered to WeCom)`,
          error: `File ${loaded.filename} was delivered to WeCom, but local database archival failed: ${msg}`,
        });
      }

      // Archive the exact uploaded buffer (no second read from disk after network I/O)
      try {
        const copied = archiveOutboundBuffer({
          buffer: loaded.buffer,
          originalFilename: loaded.filename,
          messageId: archivedMessageId,
          mediaType,
          recordedAt,
          mediaRoot: config.mediaRoot,
        });
        insertOutboundMedia(db, archivedMessageId, copied);
        summary.archived = true;
      } catch (error) {
        const msg = formatSdkError(error);
        summary.archive_error = msg;
        try {
          insertOutboundMedia(db, archivedMessageId, {
            mediaType,
            originalName: loaded.filename,
            mimeType: null,
            relativePath: null,
            byteSize: null,
            sha256: null,
            downloadStatus: 'failed',
            errorMessage: msg,
            metadataJson: '{}',
          });
        } catch {}
        logger.error('Outbound media sent, but local archival failed', {
          local_id: archivedMessageId,
          error: msg,
        });
        throw new PartialSendError({
          chat_id: chatId,
          sent_chunks: sentChunks,
          sent_files: sentFiles,
          local_ids: localIds,
          partial_send: true,
          delivery_outcome: 'delivered_archive_failed',
          failed_step: `archive media ${fileLabel} (already delivered to WeCom)`,
          error: `File ${loaded.filename} was delivered to WeCom, but local media archival failed: ${msg}`,
        });
      }
    }

    return {
      chat_id: chatId,
      sent_chunks: sentChunks,
      sent_files: sentFiles,
      local_ids: localIds,
    };
  }

  private setState(next: ConnectionState): void {
    this._state = next;
    try {
      setRuntimeState(this.options.db, 'connection_status', next);
    } catch {}
  }
}
