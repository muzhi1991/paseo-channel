import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type WeComMediaKind = 'file' | 'image' | 'voice' | 'video';

export const MAX_MARKDOWN_BYTES = 20_480;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 10;

const EXTENSION_BY_TYPE: Record<string, string> = {
  image: '.img',
  file: '',
  voice: '.amr',
  video: '.mp4',
};

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

export function inferWeComMediaType(filePath: string): WeComMediaKind {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (ext === '.amr') return 'voice';
  if (ext === '.mp4') return 'video';
  return 'file';
}

export function sanitizeFilename(value: string | null | undefined, fallback = 'media'): string {
  const basename = path
    .basename(String(value || fallback))
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.\.+/g, '_')
    .trim();
  const safe = basename && basename !== '.' && basename !== '..' ? basename : fallback;
  if (Buffer.byteLength(safe) <= 160) return safe;
  const ext = path.extname(safe).slice(0, 20);
  let stem = path.basename(safe, ext);
  while (Buffer.byteLength(`${stem}${ext}`) > 160) stem = stem.slice(0, -1);
  return `${stem}${ext}`;
}

export function archiveDate(
  platformCreatedAt: string | null | undefined,
  recordedAt: string = new Date().toISOString(),
): string {
  const date = new Date(platformCreatedAt ?? recordedAt);
  if (Number.isNaN(date.getTime())) throw new Error('Invalid media archive date');
  const parts = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }).formatToParts(date);
  const get = (type: string) => parts.find((item) => item.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function archiveName(params: {
  sourceMessageId: string;
  platformCreatedAt?: string | null;
  recordedAt: string;
  originalName?: string | null;
  mediaType: string;
  contentHash: string;
}): string {
  const date = new Date(params.platformCreatedAt ?? params.recordedAt);
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((value) => String(value).padStart(2, '0'))
    .join('');
  const shortId = createHash('sha256').update(String(params.sourceMessageId)).digest('hex').slice(0, 10);
  const fallback = `${params.mediaType}${EXTENSION_BY_TYPE[params.mediaType] ?? ''}`;
  const clean = sanitizeFilename(params.originalName, fallback);
  const ext = path.extname(clean);
  const stem = path.basename(clean, ext);
  return `${time}-${shortId}-${stem}-${params.contentHash.slice(0, 8)}${ext}`;
}

function writeAtomic(destination: string, buffer: Buffer): void {
  const part = `${destination}.${process.pid}.${Date.now()}.part`;
  fs.writeFileSync(part, buffer, { flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(part, destination);
  } catch (error) {
    try {
      fs.unlinkSync(part);
    } catch {}
    throw error;
  }
}

function isContainedIn(targetPath: string, rootPath: string): boolean {
  return targetPath === rootPath || targetPath.startsWith(rootPath + path.sep);
}

function canonicalizeIfExists(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

export interface DownloadedFileResult {
  originalName: string | null;
  mimeType: string | null;
  relativePath: string;
  absolutePath: string;
  byteSize: number;
  sha256: string;
}

export interface MediaDownloader {
  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>;
}

export async function downloadAndArchive(params: {
  client: MediaDownloader;
  item: {
    downloadUrl?: string | null;
    download_url?: string | null;
    aesKey?: string | null;
    aes_key?: string | null;
    originalName?: string | null;
    original_name?: string | null;
    mimeType?: string | null;
    mime_type?: string | null;
    mediaType?: string;
    media_type?: string;
    sourceMessageId?: string | null;
    source_message_id?: string | null;
    platformCreatedAt?: string | null;
    platform_created_at?: string | null;
    recordedAt?: string;
    recorded_at?: string;
  };
  mediaRoot: string;
}): Promise<DownloadedFileResult> {
  const { client, item, mediaRoot } = params;
  const url = item.download_url ?? item.downloadUrl;
  if (!url) throw new Error('Media download URL is unavailable or expired');
  const aesKey = item.aes_key ?? item.aesKey ?? undefined;
  const downloaded = await client.downloadFile(url, aesKey || undefined);
  const buffer = downloaded.buffer;
  if (!Buffer.isBuffer(buffer)) throw new Error('SDK returned invalid media data');

  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const platformCreatedAt = item.platform_created_at ?? item.platformCreatedAt ?? null;
  const recordedAt = item.recorded_at ?? item.recordedAt ?? new Date().toISOString();
  const date = archiveDate(platformCreatedAt, recordedAt);
  const directory = path.join(mediaRoot, date);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  const originalName = downloaded.filename ?? item.original_name ?? item.originalName ?? null;
  const filename = archiveName({
    sourceMessageId: item.source_message_id ?? item.sourceMessageId ?? 'inbound',
    platformCreatedAt,
    recordedAt,
    originalName,
    mediaType: item.media_type ?? item.mediaType ?? 'file',
    contentHash: sha256,
  });
  const destination = path.join(directory, filename);
  if (!fs.existsSync(destination)) writeAtomic(destination, buffer);

  return {
    originalName: originalName ? sanitizeFilename(originalName) : null,
    mimeType: item.mime_type ?? item.mimeType ?? null,
    relativePath: path.relative(mediaRoot, destination),
    absolutePath: destination,
    byteSize: buffer.length,
    sha256,
  };
}

export interface ArchivedOutboundMedia {
  mediaType: string;
  originalName: string;
  mimeType: string | null;
  relativePath: string;
  absolutePath: string;
  byteSize: number;
  sha256: string;
  downloadStatus: 'copied';
  errorMessage: null;
  metadataJson: string;
}

/**
 * Archives the exact Buffer uploaded to WeCom so local records match what the recipient received.
 */
export function archiveOutboundBuffer(params: {
  buffer: Buffer;
  originalFilename: string;
  messageId: number | string;
  mediaType: string;
  recordedAt: string;
  mediaRoot: string;
}): ArchivedOutboundMedia {
  const sha256 = createHash('sha256').update(params.buffer).digest('hex');
  const date = archiveDate(params.recordedAt, params.recordedAt);
  const directory = path.join(params.mediaRoot, date);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  const filename = archiveName({
    sourceMessageId: `outbound-${params.messageId}`,
    recordedAt: params.recordedAt,
    originalName: params.originalFilename,
    mediaType: params.mediaType,
    contentHash: sha256,
  });
  const destination = path.join(directory, filename);
  if (!fs.existsSync(destination)) writeAtomic(destination, params.buffer);

  return {
    mediaType: params.mediaType,
    originalName: sanitizeFilename(params.originalFilename),
    mimeType: null,
    relativePath: path.relative(params.mediaRoot, destination),
    absolutePath: destination,
    byteSize: params.buffer.length,
    sha256,
    downloadStatus: 'copied',
    errorMessage: null,
    metadataJson: '{}',
  };
}

/**
 * Resolves a stored media relative_path safely within `mediaRoot`.
 * Strips the legacy `var/media/` prefix if present, requires canonical containment
 * inside `mediaRoot`, and returns `null` when missing or escaping the archive root.
 */
export function resolveMediaAbsolutePath(
  mediaRoot: string,
  relativePath: string | null | undefined,
): string | null {
  if (!relativePath) return null;
  const realRoot = canonicalizeIfExists(mediaRoot);
  if (!realRoot) return null;

  const candidates: string[] = [];
  if (path.isAbsolute(relativePath)) {
    candidates.push(relativePath);
  } else {
    const stripped = relativePath.replace(/^(?:\.\/)?var\/media\//, '');
    candidates.push(path.resolve(realRoot, relativePath));
    if (stripped !== relativePath) {
      candidates.push(path.resolve(realRoot, stripped));
    }
  }

  for (const candidate of candidates) {
    const realCandidate = canonicalizeIfExists(candidate);
    if (!realCandidate) continue;
    if (!realCandidate.startsWith(realRoot + path.sep)) continue;
    try {
      if (fs.statSync(realCandidate).isFile()) {
        return realCandidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export interface SendableCheckOptions {
  filePath: string;
  transportMode: 'stdio' | 'http';
  stateDir: string;
  mediaRoot: string;
  protectedPaths: string[];
  allowedUploadDirs: string[];
  /**
   * Optional ownership predicate enforced whenever the resolved file lies inside `mediaRoot`
   * (prevents a route-scoped agent from exporting another chat's archived attachment).
   */
  isArchivedMediaAllowed?: (resolvedPath: string) => boolean;
}

export interface ValidatedUploadFileMeta {
  resolvedPath: string;
  filename: string;
  byteSize: number;
}

export interface ValidatedUploadFile {
  resolvedPath: string;
  filename: string;
  buffer: Buffer;
}

function assertUploadPathAuthorized(
  realFile: string,
  options: SendableCheckOptions,
  openedStat?: fs.Stats,
): void {
  const { filePath, transportMode, stateDir, mediaRoot, protectedPaths, allowedUploadDirs } = options;
  const realMedia = canonicalizeIfExists(mediaRoot) ?? path.resolve(mediaRoot);
  const realState = canonicalizeIfExists(stateDir) ?? path.resolve(stateDir);
  const inMedia = isContainedIn(realFile, realMedia);

  // Always block protected paths (DB files, .env, access.json, legacy config.json, locks, stateDir outside mediaRoot)
  for (const rawProtected of protectedPaths) {
    if (!rawProtected) continue;
    const realProtected = canonicalizeIfExists(rawProtected) ?? path.resolve(rawProtected);
    const isStateRoot = realProtected === realState;
    if (isStateRoot) {
      if (isContainedIn(realFile, realState) && !inMedia) {
        throw new Error(`Refusing to send internal channel state file: ${filePath}`);
      }
    } else {
      if (isContainedIn(realFile, realProtected)) {
        throw new Error(`Refusing to send protected channel file: ${filePath}`);
      }
      // Also block hardlinks to existing protected files via (dev, ino) comparison
      if (openedStat) {
        try {
          const protectedStat = fs.statSync(realProtected);
          if (
            protectedStat.isFile() &&
            protectedStat.dev === openedStat.dev &&
            protectedStat.ino === openedStat.ino
          ) {
            throw new Error(`Refusing to send hardlinked protected channel file: ${filePath}`);
          }
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Refusing to send')) throw error;
        }
      }
    }
  }

  // Enforce explicit export roots in HTTP mode (or whenever allowedUploadDirs is configured)
  const mustMatchExportRoot = transportMode === 'http' || allowedUploadDirs.length > 0;
  if (mustMatchExportRoot) {
    const allowedRoots = [realMedia];
    for (const dir of allowedUploadDirs) {
      const realDir = canonicalizeIfExists(dir);
      if (realDir) allowedRoots.push(realDir);
    }
    const allowed = allowedRoots.some((root) => isContainedIn(realFile, root));
    if (!allowed) {
      throw new Error(
        `Attachment path is outside allowed upload directories (configure WECOM_ALLOWED_UPLOAD_DIRS to permit additional directories): ${filePath}`,
      );
    }
  }

  // Enforce chat ownership for archived attachments inside shared mediaRoot on scoped sessions,
  // and reject multiply linked files outside mediaRoot on scoped sessions so a hard-link alias
  // inside an export directory can never bypass cross-chat archive ownership checks.
  if (options.isArchivedMediaAllowed) {
    if (inMedia) {
      if (!options.isArchivedMediaAllowed(realFile)) {
        throw new Error(`Refusing to send archived media outside this session's permitted chats: ${filePath}`);
      }
    } else if (openedStat && openedStat.nlink > 1) {
      throw new Error(
        `Refusing to send multiply linked file from a route-scoped session: ${filePath}`,
      );
    }
  }
}

function openVerifiedUploadDescriptor(options: SendableCheckOptions): {
  fd: number;
  realFile: string;
  stat: fs.Stats;
} {
  const { filePath } = options;
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('Attachment file path must be a non-empty string');
  }

  let realFile: string;
  try {
    realFile = fs.realpathSync(path.resolve(filePath));
  } catch {
    throw new Error(`Attachment file cannot be accessed: ${filePath}`);
  }

  assertUploadPathAuthorized(realFile, options);

  // Open non-blocking (so FIFOs/pipes never block the event loop) and without following a
  // swapped symlink, then verify the opened inode identity matches the authorized pathname.
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(realFile, openFlags);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`Attachment is not a regular file: ${filePath}`);
    }
    if (fdStat.size === 0) {
      throw new Error(`Attachment is empty: ${filePath}`);
    }
    if (fdStat.size > MAX_UPLOAD_BYTES) {
      throw new Error(
        `Attachment too large (${(fdStat.size / 1024 / 1024).toFixed(1)}MB, max 50MB): ${filePath}`,
      );
    }

    const realAfter = fs.realpathSync(path.resolve(filePath));
    const pathStat = fs.lstatSync(realAfter);
    if (realAfter !== realFile || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
      throw new Error(`Attachment path changed concurrently during validation: ${filePath}`);
    }

    assertUploadPathAuthorized(realAfter, options, fdStat);
    return { fd, realFile, stat: fdStat };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/**
 * Validates path authorization, inode identity, file type, and size without allocating file bytes.
 */
export function validateUploadFileMeta(options: SendableCheckOptions): ValidatedUploadFileMeta {
  const { fd, realFile, stat } = openVerifiedUploadDescriptor(options);
  fs.closeSync(fd);
  return {
    resolvedPath: realFile,
    filename: path.basename(realFile),
    byteSize: stat.size,
  };
}

/**
 * Fails closed on canonicalization errors, blocks protected credentials/DB/state files (including hardlinks),
 * enforces explicit export roots and chat media ownership, verifies opened inode identity, and reads from
 * the exact same open file descriptor.
 */
export function readValidatedUploadFile(options: SendableCheckOptions): ValidatedUploadFile {
  const { fd, realFile } = openVerifiedUploadDescriptor(options);
  try {
    const buffer = fs.readFileSync(fd);
    if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
      throw new Error(`Attachment size changed out of bounds while reading: ${options.filePath}`);
    }
    return {
      resolvedPath: realFile,
      filename: path.basename(realFile),
      buffer,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Splits UTF-8 text so each chunk fits within maxBytes (WeCom Markdown cap is 20480 UTF-8 bytes),
 * preferring paragraph or newline boundaries without breaking surrogate pairs.
 */
export function chunkUtf8(text: string, maxBytes: number = MAX_MARKDOWN_BYTES): string[] {
  if (!text) return [];
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];

  const chunks: string[] = [];
  let rest = text;

  while (rest.length > 0) {
    if (Buffer.byteLength(rest, 'utf8') <= maxBytes) {
      chunks.push(rest);
      break;
    }

    let lo = 1;
    let hi = rest.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(rest.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    let cut = lo;
    if (cut > 0 && cut < rest.length) {
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    if (cut <= 0) cut = 1;

    const candidate = rest.slice(0, cut);
    const para = candidate.lastIndexOf('\n\n');
    const line = candidate.lastIndexOf('\n');
    const space = candidate.lastIndexOf(' ');
    if (para > cut / 2) cut = para;
    else if (line > cut / 2) cut = line;
    else if (space > cut / 2) cut = space;

    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }

  return chunks;
}
