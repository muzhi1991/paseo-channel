#!/usr/bin/env bun
/**
 * Local utility CLI for inspecting and managing the WeCom SQLite message archive.
 * Does not require wecom-cli.
 */
import fs from 'node:fs';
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
  openDatabase,
  renameChat,
  searchMessages,
} from './db.ts';
import { downloadAndArchive } from './media.ts';

function output(value: unknown, exitCode = 0): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  process.exitCode = exitCode;
}

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  const options: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const val = rest[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`Missing value for --${key}`);
    options[key] = val;
    i += 1;
  }
  return { command, options };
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

  const isReadOnlyCommand = ['status', 'latest', 'search', 'chats'].includes(command);
  if (isReadOnlyCommand) {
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

  ensureRuntimeDirectories(config);
  const db = openDatabase(config.databasePath);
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
