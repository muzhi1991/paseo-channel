#!/usr/bin/env bun
/**
 * WeCom (Enterprise WeChat) AI Bot channel server for Paseo Channel & Claude Code.
 *
 * Dual transport over one shared core (WebSocket SDK + SQLite history + media archival):
 *   - Default (stdio): spawned per bound Agent via `.mcp.json` (Claude Channel standard).
 *   - Daemon (`--http` / WECOM_TRANSPORT=http): persistent background process holding the
 *     single WeCom WebSocket 24x7 and serving Streamable HTTP MCP (with optional per-session
 *     chat routing via `?chat_id=...&chat_type=single|group&chat_name=...`).
 */
import fs from 'node:fs';
import process from 'node:process';
import {
  createLogger,
  ensureRuntimeDirectories,
  loadConfig,
  type LoadConfigOptions,
} from './src/config.ts';
import { openDatabase, SCHEMA_VERSION } from './src/db.ts';
import { acquireWeComLock, assertNoPendingMigration } from './src/lock.ts';
import { startHttpTransport } from './src/transport-http.ts';
import { startStdioTransport } from './src/transport-stdio.ts';
import { WeComBridge } from './src/wecom-client.ts';

export const DISPLACED_EXIT_CODE = 49;

interface CliFlags {
  mode: 'stdio' | 'http';
  help: boolean;
  stateDir?: string;
  configFile?: string;
  host?: string;
  port?: number;
  token?: string;
}

function parseCliArgs(argv: string[]): CliFlags {
  let mode: 'stdio' | 'http' =
    process.env.WECOM_TRANSPORT?.trim().toLowerCase() === 'http' ? 'http' : 'stdio';
  let help = false;
  let stateDir: string | undefined;
  let configFile: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let token: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--http' || arg === '--daemon') {
      mode = 'http';
    } else if (arg === '--stdio') {
      mode = 'stdio';
    } else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = argv[++i];
    } else if (arg === '--config' && argv[i + 1]) {
      configFile = argv[++i];
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return { mode, help, stateDir, configFile, host, port, token };
}

function printHelp(): void {
  process.stderr.write(
    [
      'WeCom AI Bot Claude Channel MCP Server',
      '',
      'Usage:',
      '  bun server.ts                    Run in stdio MCP mode (default, for Paseo Channel / Claude Code)',
      '  bun server.ts --http [options]   Run in persistent Streamable HTTP daemon mode',
      '',
      'Options:',
      '  --http / --daemon        Start persistent HTTP MCP server (default http://127.0.0.1:8790/mcp)',
      '  --host <host>            HTTP bind host (env: WECOM_HTTP_HOST, default: 127.0.0.1)',
      '  --port <port>            HTTP bind port (env: WECOM_HTTP_PORT, default: 8790)',
      '  --token <token>          Bearer token (env: WECOM_HTTP_TOKEN; required for non-loopback binds)',
      '  --state-dir <path>       State/DB/media directory (env: WECOM_STATE_DIR)',
      '  --config <path>          Optional fallback JSON config file (env: WECOM_CONFIG_FILE)',
      '',
      'Required credentials (env, <state-dir>/.env, or config.json):',
      '  WECOM_BOT_ID, WECOM_BOT_SECRET',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const flags = parseCliArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }

  const configOptions: LoadConfigOptions = {
    stateDirOverride: flags.stateDir,
    configFileOverride: flags.configFile,
    hostOverride: flags.host,
    portOverride: flags.port,
    tokenOverride: flags.token,
  };
  const config = loadConfig(configOptions);
  const logger = createLogger(config.logLevel);

  // In verify-only mode, avoid mutating stateDir (no lock files, no DB creation/migration).
  const lock = config.verifyOnly
    ? { release() {} }
    : acquireWeComLock(config.stateDir, config.botId, config.lockDir);

  // In verify-only mode, never mutate or migrate an existing production database:
  // open existing DB strictly read-only, or use an isolated in-memory DB if none exists yet.
  let db;
  try {
    if (config.verifyOnly) {
      db = fs.existsSync(config.databasePath)
        ? openDatabase(config.databasePath, { readOnly: true })
        : openDatabase(':memory:');
    } else {
      assertNoPendingMigration(config.stateDir);
      ensureRuntimeDirectories(config);
      db = openDatabase(config.databasePath);
    }
  } catch (error) {
    lock.release();
    throw error;
  }

  let shuttingDown = false;
  let transportClose: (() => Promise<void>) | null = null;

  const bridge = new WeComBridge({
    config,
    db,
    logger,
    transportMode: flags.mode,
    onDisplaced: (reason) => {
      // Exit with a dedicated terminal code (49) after closing DB and releasing locks so
      // Paseo Channel's supervisor enters a terminal displaced state instead of respawning
      // a takeover loop.
      logger.error('WeCom connection displaced by another client; stopping without auto-reconnect', {
        reason,
        mode: flags.mode,
      });
      void shutdown('displaced', DISPLACED_EXIT_CODE);
    },
  });

  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('WeCom channel server stopping', { signal, mode: flags.mode });
    try {
      await transportClose?.();
    } catch {}
    try {
      bridge.stop();
    } catch {}
    try {
      db.close();
    } catch {}
    try {
      lock.release();
    } catch {}
    logger.info('WeCom channel server stopped');
    process.exit(exitCode);
  };

  process.once('SIGINT', () => void shutdown('SIGINT', 0));
  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('unhandledRejection', (error) => {
    logger.error('Unhandled rejection', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', { error: error.message });
    void shutdown('uncaughtException', 1);
  });

  logger.info('WeCom channel server starting', {
    pid: process.pid,
    mode: flags.mode,
    schema_version: SCHEMA_VERSION,
    state_dir: config.stateDir,
    verify_only: config.verifyOnly,
  });

  try {
    if (flags.mode === 'http') {
      bridge.start();
      const handle = await startHttpTransport({ config, db, bridge, logger });
      transportClose = () => handle.close();
    } else {
      const handle = await startStdioTransport({
        config,
        db,
        bridge,
        logger,
        onClosed: () => void shutdown('stdio-closed', 0),
      });
      transportClose = () => handle.close();
      bridge.start();
    }
  } catch (error) {
    logger.error('WeCom channel server failed to start', {
      error: error instanceof Error ? error.message : String(error),
    });
    await shutdown('startup-error', 1);
  }
}

void main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({
      time: new Date().toISOString(),
      level: 'error',
      message: error instanceof Error ? error.message : String(error),
    })}\n`,
  );
  process.exit(1);
});
