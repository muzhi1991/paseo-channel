import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Database } from 'bun:sqlite';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isLoopbackHost, type Logger, type WeComConfig } from './config.ts';
import { getArchiveStatus } from './db.ts';
import {
  buildChannelNotification,
  createWeComMcpServer,
  shouldDeliverEvent,
  type ChannelNotificationPayload,
  type SessionRouteFilter,
} from './mcp-session.ts';
import type { WeComBridge } from './wecom-client.ts';

const MAX_PENDING_PER_SESSION = 100;
const ALLOWED_ROUTE_PARAMS = new Set(['chat_id', 'chat_type', 'chat_name']);

interface ActiveHttpSession {
  id: string;
  server: Server;
  transport: StreamableHTTPServerTransport;
  filter: SessionRouteFilter;
  sseConnected: boolean;
  sseGeneration: number;
  flushing: boolean;
  lastSeenAt: number;
  pendingQueue: ChannelNotificationPayload[];
}

export interface HttpChannelHandle {
  url: string;
  port: number;
  host: string;
  sessionCount(): number;
  close(): Promise<void>;
}

function parseRouteFilterStrict(url: URL): SessionRouteFilter {
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_ROUTE_PARAMS.has(key)) {
      throw new Error(`Unsupported route query parameter: "${key}" (allowed: chat_id, chat_type, chat_name)`);
    }
  }

  const splitStrict = (key: string): string[] => {
    const rawValues = url.searchParams.getAll(key);
    if (rawValues.length === 0) return [];
    const items = rawValues
      .flatMap((value) => value.split(','))
      .map((item) => item.trim())
      .filter(Boolean);
    if (items.length === 0) {
      throw new Error(`Query parameter "${key}" must not be empty`);
    }
    return items;
  };

  const chatIds = splitStrict('chat_id');
  const chatNames = splitStrict('chat_name');
  const rawChatTypes = splitStrict('chat_type');
  const chatTypes: Array<'single' | 'group'> = [];
  for (const value of rawChatTypes) {
    if (value !== 'single' && value !== 'group') {
      throw new Error(`Invalid chat_type "${value}" (expected "single" or "group")`);
    }
    chatTypes.push(value);
  }

  return {
    ...(chatIds.length > 0 ? { chatIds } : {}),
    ...(chatTypes.length > 0 ? { chatTypes } : {}),
    ...(chatNames.length > 0 ? { chatNames } : {}),
  };
}

function checkBearerAuth(req: IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const expected = `Bearer ${expectedToken}`;
  const a = createHash('sha256').update(header).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function normalizeAuthority(value: string): string {
  return value.trim().toLowerCase();
}

function buildAllowedAuthorities(boundHost: string, port: number, extraHosts: string[]): Set<string> {
  const allowed = new Set<string>();
  const addHost = (h: string) => {
    const clean = normalizeAuthority(h);
    if (!clean) return;
    if (clean.includes(':') && !clean.startsWith('[')) {
      // Bare IPv6 or host:port
      if (/^[0-9a-f:]+$/i.test(clean)) {
        allowed.add(`[${clean}]:${port}`);
        allowed.add(`[${clean}]`);
      } else {
        allowed.add(clean);
      }
      return;
    }
    allowed.add(clean);
    if (!clean.match(/:\d+$/)) {
      allowed.add(`${clean}:${port}`);
    }
  };

  addHost(boundHost);
  if (isLoopbackHost(boundHost)) {
    addHost('127.0.0.1');
    addHost('localhost');
    addHost('[::1]');
  }
  for (const extra of extraHosts) {
    addHost(extra);
  }
  return allowed;
}

function validateRequestOriginAndHost(
  req: IncomingMessage,
  allowedAuthorities: Set<string>,
  allowedOrigins: string[],
): string | null {
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== 'string' || !allowedAuthorities.has(normalizeAuthority(hostHeader))) {
    return 'Forbidden Host header';
  }
  const originHeader = req.headers.origin;
  if (originHeader !== undefined) {
    const normalizedAllowed = allowedOrigins.map((o) => o.trim().toLowerCase());
    if (
      typeof originHeader !== 'string' ||
      !normalizedAllowed.includes(originHeader.trim().toLowerCase())
    ) {
      return 'Forbidden Origin header';
    }
  }
  return null;
}

export async function startHttpTransport(params: {
  config: WeComConfig;
  db: Database;
  bridge: WeComBridge;
  logger: Logger;
}): Promise<HttpChannelHandle> {
  const { config, db, bridge, logger } = params;

  if (!isLoopbackHost(config.http.host) && !config.http.token) {
    throw new Error(
      `Refusing to bind WeCom HTTP daemon to non-loopback host "${config.http.host}" without WECOM_HTTP_TOKEN`,
    );
  }

  const sessions = new Map<string, ActiveHttpSession>();
  let allowedAuthorities = new Set<string>();

  const flushSessionQueue = async (session: ActiveHttpSession) => {
    if (session.flushing) return;
    session.flushing = true;
    try {
      while (session.sseConnected && session.pendingQueue.length > 0) {
        const next = session.pendingQueue[0];
        try {
          await session.server.notification({
            method: 'notifications/claude/channel',
            params: next,
          });
          session.pendingQueue.shift();
          session.lastSeenAt = Date.now();
        } catch (error) {
          session.sseConnected = false;
          session.lastSeenAt = Date.now();
          logger.error('Failed to push HTTP channel notification; retaining in queue', {
            session_id: session.id.slice(0, 8),
            error: error instanceof Error ? error.message : String(error),
          });
          break;
        }
      }
    } finally {
      session.flushing = false;
    }
  };

  const enqueueAndDeliver = (session: ActiveHttpSession, payload: ChannelNotificationPayload) => {
    if (session.pendingQueue.length >= MAX_PENDING_PER_SESSION) {
      session.pendingQueue.shift();
      logger.warn('HTTP session notification queue full; dropped oldest event', {
        session_id: session.id.slice(0, 8),
      });
    }
    session.pendingQueue.push(payload);
    if (session.sseConnected) {
      void flushSessionQueue(session);
    }
  };

  const unsubscribe = bridge.subscribe((event) => {
    for (const session of sessions.values()) {
      if (!shouldDeliverEvent(event, config.filter, session.filter)) continue;
      const payload = buildChannelNotification(event, config, db);
      enqueueAndDeliver(session, payload);
    }
  });

  const reaperIntervalMs = Math.min(30_000, Math.max(50, Math.floor(config.http.sessionTtlMs / 2)));
  const reaperTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (!session.sseConnected && now - session.lastSeenAt >= config.http.sessionTtlMs) {
        sessions.delete(id);
        void session.transport.close().catch(() => {});
        void session.server.close().catch(() => {});
        logger.info('Expired idle HTTP MCP session', {
          session_id: id.slice(0, 8),
          active_sessions: sessions.size,
        });
      }
    }
  }, reaperIntervalMs);
  reaperTimer.unref?.();

  const handleMcpRequest = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (!checkBearerAuth(req, config.http.token)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const sessionIdHeader = req.headers['mcp-session-id'];
    const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader : undefined;

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'MCP session not found' }));
        return;
      }
      existing.lastSeenAt = Date.now();

      if (req.method === 'GET') {
        let ownedGen: number | null = null;
        res.once('close', () => {
          if (ownedGen !== null && existing.sseGeneration === ownedGen) {
            existing.sseConnected = false;
            existing.lastSeenAt = Date.now();
          }
        });
        const handlePromise = existing.transport.handleRequest(req, res);
        // Assign SSE stream ownership ONLY after the SDK accepts this GET as an open
        // 200 text/event-stream (so a 409-rejected duplicate GET never disables a healthy stream).
        setImmediate(() => {
          const contentType = String(res.getHeader('content-type') ?? '').toLowerCase();
          if (
            !res.writableEnded &&
            !res.destroyed &&
            res.statusCode === 200 &&
            contentType.includes('text/event-stream') &&
            sessions.get(sessionId) === existing
          ) {
            ownedGen = ++existing.sseGeneration;
            existing.sseConnected = true;
            existing.lastSeenAt = Date.now();
            void flushSessionQueue(existing);
          }
        });
        await handlePromise;
        return;
      }

      await existing.transport.handleRequest(req, res);
      if (req.method === 'DELETE') {
        existing.sseConnected = false;
        sessions.delete(sessionId);
        void existing.server.close().catch(() => {});
      }
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing mcp-session-id header' }));
      return;
    }

    let filter: SessionRouteFilter;
    try {
      filter = parseRouteFilterStrict(url);
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : 'Invalid route query parameters',
        }),
      );
      return;
    }

    const server = createWeComMcpServer({
      config,
      db,
      bridge,
      transportMode: 'http',
      sessionFilter: filter,
      getActiveSessionCount: () => sessions.size,
    });

    let registeredId: string | null = null;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        registeredId = id;
        sessions.set(id, {
          id,
          server,
          transport,
          filter,
          sseConnected: false,
          sseGeneration: 0,
          flushing: false,
          lastSeenAt: Date.now(),
          pendingQueue: [],
        });
        logger.info('HTTP MCP channel session initialized', {
          session_id: id.slice(0, 8),
          active_sessions: sessions.size,
        });
      },
      onsessionclosed: (id) => {
        const s = sessions.get(id);
        if (s) s.sseConnected = false;
        sessions.delete(id);
        logger.info('HTTP MCP channel session closed', {
          session_id: id.slice(0, 8),
          active_sessions: sessions.size,
        });
      },
    });

    transport.onclose = () => {
      if (registeredId) {
        const s = sessions.get(registeredId);
        if (s) s.sseConnected = false;
        sessions.delete(registeredId);
        registeredId = null;
      }
      void server.close().catch(() => {});
    };

    await server.connect(transport);
    await transport.handleRequest(req, res);
  };

  const httpServer = createServer((req, res) => {
    const rejection = validateRequestOriginAndHost(
      req,
      allowedAuthorities,
      config.http.allowedOrigins,
    );
    if (rejection) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: rejection }));
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://wecom.local');
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Malformed request URL' }));
      return;
    }

    if (url.pathname === '/healthz' && req.method === 'GET') {
      const wantsDetail = url.searchParams.get('detail') === '1';
      if (!wantsDetail) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (!config.http.token) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Detailed health endpoint requires WECOM_HTTP_TOKEN' }));
        return;
      }
      if (!checkBearerAuth(req, config.http.token)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const archive = getArchiveStatus(db);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          connection: bridge.state,
          active_sessions: sessions.size,
          message_count: archive.message_count,
          chat_count: archive.chat_count,
          failed_media_count: archive.failed_media_count,
        }),
      );
      return;
    }

    if (url.pathname === '/mcp' || url.pathname === '/') {
      void handleMcpRequest(req, res, url).catch((error) => {
        logger.error('HTTP MCP request error', {
          method: req.method,
          error: error instanceof Error ? error.message : String(error),
        });
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal MCP server error' }));
        } else {
          res.end();
        }
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.http.port, config.http.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const displayHost = addr.address === '::' ? '127.0.0.1' : addr.address;
  allowedAuthorities = buildAllowedAuthorities(config.http.host, addr.port, config.http.allowedHosts);
  const endpointUrl = `http://${displayHost}:${addr.port}/mcp`;

  logger.info('WeCom MCP Streamable HTTP daemon ready', {
    host: displayHost,
    port: addr.port,
    path: '/mcp',
    auth_enabled: Boolean(config.http.token),
    state_dir: config.stateDir,
  });

  return {
    url: endpointUrl,
    port: addr.port,
    host: displayHost,
    sessionCount: () => sessions.size,
    async close() {
      clearInterval(reaperTimer);
      unsubscribe();
      const closing = [...sessions.values()].map(async (session) => {
        session.sseConnected = false;
        await session.transport.close().catch(() => {});
        await session.server.close().catch(() => {});
      });
      sessions.clear();
      await Promise.allSettled(closing);
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
