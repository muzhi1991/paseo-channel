import process from 'node:process';
import type { Database } from 'bun:sqlite';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Logger, WeComConfig } from './config.ts';
import {
  buildChannelNotification,
  createWeComMcpServer,
  shouldDeliverEvent,
} from './mcp-session.ts';
import type { WeComBridge } from './wecom-client.ts';

export interface StdioChannelHandle {
  close(): Promise<void>;
}

export async function startStdioTransport(params: {
  config: WeComConfig;
  db: Database;
  bridge: WeComBridge;
  logger: Logger;
  onClosed?: () => void;
}): Promise<StdioChannelHandle> {
  const { config, db, bridge, logger, onClosed } = params;
  const server = createWeComMcpServer({
    config,
    db,
    bridge,
    transportMode: 'stdio',
  });

  const unsubscribe = bridge.subscribe((event) => {
    if (!shouldDeliverEvent(event, config.filter)) {
      logger.debug('Inbound event archived but filtered out from stdio push', {
        local_id: event.localId,
      });
      return;
    }
    const payload = buildChannelNotification(event, config, db);
    void server
      .notification({
        method: 'notifications/claude/channel',
        params: payload,
      })
      .catch((error) => {
        logger.error('Failed to deliver stdio channel notification', {
          local_id: event.localId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  });

  let closed = false;
  const notifyClosed = () => {
    if (closed) return;
    closed = true;
    onClosed?.();
  };

  // StdioServerTransport only listens for stdin `data`/`error`; explicitly handle
  // stdin EOF/close and stdout close so a crashed parent never orphans locks/WebSocket.
  process.stdin.once('end', notifyClosed);
  process.stdin.once('close', notifyClosed);
  process.stdout.once('close', notifyClosed);

  const transport = new StdioServerTransport();
  transport.onclose = notifyClosed;

  await server.connect(transport);
  logger.info('WeCom MCP stdio transport ready', { verify_only: config.verifyOnly });

  return {
    async close() {
      closed = true;
      process.stdin.off('end', notifyClosed);
      process.stdin.off('close', notifyClosed);
      process.stdout.off('close', notifyClosed);
      unsubscribe();
      await server.close().catch(() => {});
    },
  };
}
