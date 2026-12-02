import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AccessFilterConfig {
  allowUsers: string[];
  allowChats: string[];
  requireMentionInGroup: boolean;
  botMentionPatterns: string[];
}

export interface IdentityConfig {
  ownerUserIds: string[];
  ownerUserSha256: string[];
  ownerName: string;
  userNames: Record<string, string>;
}

export interface HttpServerConfig {
  host: string;
  port: number;
  token: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  sessionTtlMs: number;
}

export interface SecurityConfig {
  allowedUploadDirs: string[];
  protectedPaths: string[];
  configFilePath: string | null;
}

export interface WeComConfig {
  botId: string;
  secret: string;
  wsUrl?: string;
  stateDir: string;
  databasePath: string;
  mediaRoot: string;
  lockDir: string;
  logLevel: LogLevel;
  verifyOnly: boolean;
  http: HttpServerConfig;
  filter: AccessFilterConfig;
  identity: IdentityConfig;
  security: SecurityConfig;
}

export interface LoadConfigOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  stateDirOverride?: string;
  configFileOverride?: string;
  hostOverride?: string;
  portOverride?: number;
  tokenOverride?: string;
  allowMissingCredentials?: boolean;
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function loadEnvFile(filePath: string, tightenPermissions: boolean): Record<string, string> {
  try {
    if (tightenPermissions) {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // Ignore on filesystems that don't support chmod.
      }
    }
    return parseDotEnv(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    throw new Error(
      `Failed to read environment file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

interface LegacyJsonConfig {
  botId?: string;
  secret?: string;
  wsUrl?: string;
  databasePath?: string;
  mediaRoot?: string;
  logLevel?: string;
  paseo?: {
    trustedSenderRefs?: string[];
    trustedSenderSha256?: string[];
    botMentionPatterns?: string[];
  };
}

interface AccessFileConfig {
  allowUsers?: string[];
  allowChats?: string[];
  requireMentionInGroup?: boolean;
  botMentionPatterns?: string[];
  ownerUserIds?: string[];
  ownerUserSha256?: string[];
  ownerName?: string;
  userNames?: Record<string, string>;
  allowedUploadDirs?: string[];
}

function readOptionalJsonFile<T>(filePath: string, strict: boolean): T | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    if (strict) {
      throw new Error(
        `Cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (strict) {
      throw new Error(
        `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (strict) {
      throw new Error(`Invalid configuration in ${filePath}: expected a JSON object`);
    }
    return null;
  }
  return parsed as T;
}

function parseCsvList(value: string | undefined): string[] | null {
  if (value === undefined) return null;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseUserNames(value: string | undefined): Record<string, string> | null {
  if (value === undefined) return null;
  const map: Record<string, string> = {};
  for (const entry of value.split(/[,;]/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const sepIndex = trimmed.search(/[:=]/);
    if (sepIndex <= 0) continue;
    const userId = trimmed.slice(0, sepIndex).trim();
    const displayName = trimmed.slice(sepIndex + 1).trim();
    if (userId && displayName) map[userId] = displayName;
  }
  return map;
}

function parseBool(value: string | undefined): boolean | null {
  if (value === undefined || !value.trim()) return null;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`Invalid boolean value: ${value}`);
}

function parsePort(value: string | number | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid HTTP port: ${value}`);
  }
  return num;
}

function parseInteger(
  value: string | number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${label}: expected integer in [${min}, ${max}]`);
  }
  return num;
}

function validateStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`Invalid access.json field ${fieldName}: expected array of strings`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function isPlaceholder(value: string): boolean {
  return /填写|your-|replace-me/i.test(value);
}

/**
 * Resolves the default Paseo plugin-data state directory for WeCom.
 * If PASEO_HOME is unset (e.g. stripped by a restricted stdio environment),
 * detects when this service runs from `<paseoHome>/plugin-data/paseo-channel/services/<name>`
 * and resolves the sibling `state/wecom` directory automatically.
 */
export function defaultStateDir(
  env: Record<string, string | undefined> = process.env,
  serviceRoot: string = packageRoot,
): string {
  const explicitPaseoHome = env.PASEO_HOME?.trim();
  if (explicitPaseoHome) {
    return path.join(explicitPaseoHome, 'plugin-data', 'paseo-channel', 'state', 'wecom');
  }

  const servicesDir = path.dirname(serviceRoot);
  const pluginDataDir = path.dirname(servicesDir);
  const pluginDataRoot = path.dirname(pluginDataDir);
  if (
    path.basename(servicesDir) === 'services' &&
    path.basename(pluginDataDir) === 'paseo-channel' &&
    path.basename(pluginDataRoot) === 'plugin-data'
  ) {
    return path.join(pluginDataDir, 'state', 'wecom');
  }

  return path.join(os.homedir(), '.paseo', 'plugin-data', 'paseo-channel', 'state', 'wecom');
}

export function loadConfig(options: LoadConfigOptions = {}): WeComConfig {
  const rawEnv = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  const verifyOnly = rawEnv.PASEO_CHANNEL_VERIFY_ONLY === '1';
  const explicitStateDir = options.stateDirOverride?.trim() || rawEnv.WECOM_STATE_DIR?.trim() || '';
  let stateDir = explicitStateDir ? path.resolve(cwd, explicitStateDir) : defaultStateDir(rawEnv);

  const envFilePath = path.join(stateDir, '.env');
  const envFromFile = loadEnvFile(envFilePath, !verifyOnly);
  const getEnv = (key: string): string | undefined => {
    const direct = rawEnv[key];
    if (direct !== undefined && direct !== '') return direct;
    const fromFile = envFromFile[key];
    if (fromFile !== undefined && fromFile !== '') return fromFile;
    return undefined;
  };

  let botId = getEnv('WECOM_BOT_ID')?.trim() ?? '';
  let secret = getEnv('WECOM_BOT_SECRET')?.trim() ?? '';
  let wsUrl = getEnv('WECOM_WS_URL')?.trim() || undefined;
  let fallbackConfig: LegacyJsonConfig | null = null;
  let fallbackConfigDir = cwd;
  let configFilePath: string | null = null;

  const explicitConfigFile = options.configFileOverride?.trim() || getEnv('WECOM_CONFIG_FILE')?.trim() || '';
  const candidateConfigPaths = explicitConfigFile
    ? [path.resolve(cwd, explicitConfigFile)]
    : [path.join(cwd, 'config.json'), path.join(packageRoot, 'config.json')];

  if (!botId || !secret || explicitConfigFile) {
    for (const candidate of candidateConfigPaths) {
      const parsed = readOptionalJsonFile<LegacyJsonConfig>(candidate, Boolean(explicitConfigFile));
      if (parsed) {
        fallbackConfig = parsed;
        fallbackConfigDir = path.dirname(candidate);
        configFilePath = candidate;
        break;
      }
    }
    if (explicitConfigFile && !fallbackConfig) {
      throw new Error(`Configured config file not found: ${candidateConfigPaths[0]}`);
    }
  }

  let usedFallbackPaths = false;
  if (fallbackConfig) {
    if (!botId && typeof fallbackConfig.botId === 'string') botId = fallbackConfig.botId.trim();
    if (!secret && typeof fallbackConfig.secret === 'string') secret = fallbackConfig.secret.trim();
    if (!wsUrl && typeof fallbackConfig.wsUrl === 'string' && fallbackConfig.wsUrl.trim()) {
      wsUrl = fallbackConfig.wsUrl.trim();
    }
    if (!explicitStateDir && !rawEnv.WECOM_BOT_ID && !envFromFile.WECOM_BOT_ID && fallbackConfig.databasePath) {
      usedFallbackPaths = true;
    }
  }

  if (!options.allowMissingCredentials) {
    if (!botId || !secret) {
      throw new Error(
        `Missing WeCom credentials: set WECOM_BOT_ID and WECOM_BOT_SECRET in environment, ${envFilePath}, or config.json`,
      );
    }
    if (isPlaceholder(botId) || isPlaceholder(secret)) {
      throw new Error('WeCom credentials still contain placeholder values');
    }
  }

  let databasePath: string;
  let mediaRoot: string;

  if (usedFallbackPaths && fallbackConfig?.databasePath) {
    databasePath = path.resolve(fallbackConfigDir, fallbackConfig.databasePath);
    stateDir = path.dirname(databasePath);
    mediaRoot = fallbackConfig.mediaRoot
      ? path.resolve(fallbackConfigDir, fallbackConfig.mediaRoot)
      : path.join(stateDir, 'media');
  } else {
    databasePath = path.join(stateDir, 'messages.sqlite3');
    mediaRoot = path.join(stateDir, 'media');
  }

  const dbPathOverride = getEnv('WECOM_DB_PATH')?.trim();
  if (dbPathOverride) databasePath = path.resolve(cwd, dbPathOverride);
  const mediaRootOverride = getEnv('WECOM_MEDIA_ROOT')?.trim();
  if (mediaRootOverride) mediaRoot = path.resolve(cwd, mediaRootOverride);

  const lockDirEnv = getEnv('WECOM_LOCK_DIR')?.trim();
  const lockDir = lockDirEnv
    ? path.resolve(cwd, lockDirEnv)
    : path.join(os.homedir(), '.cache', 'paseo-channel', 'wecom');

  // Strict parsing for access.json: missing file is optional, but a malformed or unreadable
  // existing policy file MUST fail closed instead of silently widening access.
  const accessFilePath = path.join(stateDir, 'access.json');
  const accessFile = readOptionalJsonFile<AccessFileConfig>(accessFilePath, true) ?? {};

  const allowUsers =
    parseCsvList(getEnv('WECOM_ALLOW_USERS')) ?? validateStringArray(accessFile.allowUsers, 'allowUsers');

  const allowChats =
    parseCsvList(getEnv('WECOM_ALLOW_CHATS')) ?? validateStringArray(accessFile.allowChats, 'allowChats');

  if (
    accessFile.requireMentionInGroup !== undefined &&
    typeof accessFile.requireMentionInGroup !== 'boolean'
  ) {
    throw new Error('Invalid access.json field requireMentionInGroup: expected boolean');
  }
  const requireMentionInGroup =
    parseBool(getEnv('WECOM_REQUIRE_MENTION')) ??
    (typeof accessFile.requireMentionInGroup === 'boolean' ? accessFile.requireMentionInGroup : false);

  const botMentionPatterns =
    parseCsvList(getEnv('WECOM_BOT_MENTION_PATTERNS')) ??
    (accessFile.botMentionPatterns !== undefined
      ? validateStringArray(accessFile.botMentionPatterns, 'botMentionPatterns')
      : Array.isArray(fallbackConfig?.paseo?.botMentionPatterns)
      ? fallbackConfig.paseo.botMentionPatterns.map((s) => String(s).trim()).filter(Boolean)
      : []);

  if (requireMentionInGroup && botMentionPatterns.length === 0) {
    throw new Error(
      'Invalid configuration: requireMentionInGroup is enabled but botMentionPatterns is empty',
    );
  }

  const ownerUserIds =
    parseCsvList(getEnv('WECOM_OWNER_USER_IDS') ?? getEnv('WECOM_OWNER_USER_ID')) ??
    validateStringArray(accessFile.ownerUserIds, 'ownerUserIds');

  const rawOwnerSha256 =
    parseCsvList(getEnv('WECOM_OWNER_SHA256')) ??
    (accessFile.ownerUserSha256 !== undefined
      ? validateStringArray(accessFile.ownerUserSha256, 'ownerUserSha256')
      : Array.isArray(fallbackConfig?.paseo?.trustedSenderSha256)
      ? fallbackConfig.paseo.trustedSenderSha256.map((s) => String(s).trim()).filter(Boolean)
      : []);

  const ownerUserSha256 = rawOwnerSha256.map((digest) => {
    const lower = digest.toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(lower)) {
      throw new Error('Invalid owner SHA-256 digest in configuration');
    }
    return lower;
  });

  if (accessFile.ownerName !== undefined && typeof accessFile.ownerName !== 'string') {
    throw new Error('Invalid access.json field ownerName: expected string');
  }
  const ownerName =
    getEnv('WECOM_OWNER_NAME')?.trim() ||
    (typeof accessFile.ownerName === 'string' ? accessFile.ownerName.trim() : '');

  const fileUserNames: Record<string, string> = {};
  if (accessFile.userNames !== undefined) {
    if (!accessFile.userNames || typeof accessFile.userNames !== 'object' || Array.isArray(accessFile.userNames)) {
      throw new Error('Invalid access.json field userNames: expected object');
    }
    for (const [key, val] of Object.entries(accessFile.userNames)) {
      if (typeof val !== 'string') {
        throw new Error(`Invalid access.json field userNames.${key}: expected string`);
      }
      if (key.trim() && val.trim()) fileUserNames[key.trim()] = val.trim();
    }
  }
  const userNames = {
    ...fileUserNames,
    ...(parseUserNames(getEnv('WECOM_USER_NAMES')) ?? {}),
  };

  const allowedUploadDirs = (
    parseCsvList(getEnv('WECOM_ALLOWED_UPLOAD_DIRS')) ??
    validateStringArray(accessFile.allowedUploadDirs, 'allowedUploadDirs')
  ).map((dir) => path.resolve(cwd, dir));

  // Protect every candidate credential/config path regardless of credential precedence
  // (e.g., legacy config.json in cwd or packageRoot even when env vars were supplied).
  const allCandidateCredentialPaths = [
    path.join(cwd, 'config.json'),
    path.join(packageRoot, 'config.json'),
    path.join(cwd, '.env'),
    path.join(packageRoot, '.env'),
    ...candidateConfigPaths,
    ...(configFilePath ? [configFilePath] : []),
  ];

  const protectedPaths = Array.from(
    new Set([
      stateDir,
      envFilePath,
      path.join(stateDir, '.env'),
      accessFilePath,
      databasePath,
      `${databasePath}-wal`,
      `${databasePath}-shm`,
      lockDir,
      ...allCandidateCredentialPaths,
    ]),
  );

  const rawLogLevel = (getEnv('WECOM_LOG_LEVEL') ?? fallbackConfig?.logLevel ?? 'info').toLowerCase();
  const logLevel: LogLevel =
    rawLogLevel === 'debug' || rawLogLevel === 'info' || rawLogLevel === 'warn' || rawLogLevel === 'error'
      ? rawLogLevel
      : 'info';

  const host = options.hostOverride?.trim() || getEnv('WECOM_HTTP_HOST')?.trim() || '127.0.0.1';
  const port = parsePort(options.portOverride ?? getEnv('WECOM_HTTP_PORT'), 8790);
  const token = options.tokenOverride ?? getEnv('WECOM_HTTP_TOKEN')?.trim() ?? '';
  const allowedHosts = parseCsvList(getEnv('WECOM_HTTP_ALLOWED_HOSTS')) ?? [];
  const allowedOrigins = parseCsvList(getEnv('WECOM_HTTP_ALLOWED_ORIGINS')) ?? [];
  const sessionTtlMs = parseInteger(
    getEnv('WECOM_HTTP_SESSION_TTL_MS'),
    10 * 60 * 1000,
    100,
    24 * 60 * 60 * 1000,
    'WECOM_HTTP_SESSION_TTL_MS',
  );

  return {
    botId,
    secret,
    wsUrl,
    stateDir,
    databasePath,
    mediaRoot,
    lockDir,
    logLevel,
    verifyOnly,
    http: { host, port, token, allowedHosts, allowedOrigins, sessionTtlMs },
    filter: {
      allowUsers,
      allowChats,
      requireMentionInGroup,
      botMentionPatterns,
    },
    identity: {
      ownerUserIds,
      ownerUserSha256,
      ownerName,
      userNames,
    },
    security: {
      allowedUploadDirs,
      protectedPaths,
      configFilePath,
    },
  };
}

export function ensureRuntimeDirectories(config: Pick<WeComConfig, 'stateDir' | 'databasePath' | 'mediaRoot'>): void {
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(config.databasePath), { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.mediaRoot, { recursive: true, mode: 0o700 });
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function redactLogText(input: string): string {
  return input
    .replace(/(?:https?|wss?):\/\/\S+/gi, '[url]')
    .replace(/(aeskey|aes_key|secret|token|authorization)\s*[:=]\s*["']?[^\s"',}]+["']?/gi, '$1=[redacted]')
    .replace(/(?<![/A-Za-z0-9_.-])[A-Za-z0-9+_-]{40,}={0,2}(?![/A-Za-z0-9_.-])/g, '[redacted-token]');
}

function safeLogValue(value: unknown): unknown {
  if (value instanceof Error) return redactLogText(value.message);
  if (typeof value === 'string') return redactLogText(value);
  return value;
}

export function createLogger(level: LogLevel = 'info'): Logger {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (name: LogLevel, message: string, ...args: unknown[]) => {
    if (LEVELS[name] < threshold) return;
    const candidate = args.find(
      (value): value is Record<string, unknown> =>
        Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Error),
    );
    const fields = candidate ?? {};
    const safeFields = Object.fromEntries(
      Object.entries(fields)
        .filter(([key]) => !/(secret|aes|token|authorization|password|credential|url|content|body)/i.test(key))
        .map(([key, value]) => [key, safeLogValue(value)]),
    );
    process.stderr.write(
      `${JSON.stringify({ time: new Date().toISOString(), level: name, message: safeLogValue(message), ...safeFields })}\n`,
    );
  };
  return {
    debug: (message, ...args) => write('debug', message, ...args),
    info: (message, ...args) => write('info', message, ...args),
    warn: (message, ...args) => write('warn', message, ...args),
    error: (message, ...args) => write('error', message, ...args),
  };
}
