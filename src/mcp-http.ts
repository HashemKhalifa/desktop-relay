import type http from 'node:http';
import { createMcpHandler, isLegacyRequest, INVALID_REQUEST, ProtocolError, Server, type McpHttpHandler, type ServerContext } from '@modelcontextprotocol/server';
import { toNodeHandler, toWebRequest } from '@modelcontextprotocol/node';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { credentialValid, type Credential, type Principal } from './creds.ts';
import { closeSession, createSession, type Session, type SessionCtx } from './session.ts';
import { createRelayAccess, createRelayHandlers, relayServerInfo, type RelayAccess } from './relay-handlers.ts';

interface ModernExchange {
  access: RelayAccess;
  abort: AbortController;
}

function send(res: http.ServerResponse, status: number, message?: string): void {
  res.writeHead(status, message ? { 'content-type': 'application/json' } : undefined);
  res.end(message ? JSON.stringify({ error: message }) : undefined);
}

function hasInitialize(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(message => message && typeof message === 'object' && (message as { method?: string }).method === 'initialize');
}

async function modernResult<T>(run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof McpError) throw new ProtocolError(error.code, error.message, error.data);
    throw error;
  }
}

function requestContext(context: ServerContext) {
  return { signal: context.mcpReq.signal, sendNotification: (notification: Parameters<ServerContext['mcpReq']['notify']>[0]) => context.mcpReq.notify(notification) };
}

export function createMcpDispatcher(ctx: SessionCtx) {
  const activeModern = new Map<McpHttpHandler, ModernExchange>();
  let closed = false;

  function ownedSession(principal: Principal, id: string | undefined): Session | undefined {
    const session = id === undefined ? undefined : ctx.sessions.get(id);
    if (!session || session.principalId !== principal.id) return;
    if (session.generation !== ctx.upstream.generation || !credentialValid(ctx.storeRef.current, session.credentialId)) {
      closeSession(ctx, session);
      return;
    }
    return session;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, body: unknown, principal: Principal, credential: Credential): Promise<void> {
    if (closed) { send(res, 503); return; }
    if (credential.principalId !== principal.id || !credentialValid(ctx.storeRef.current, credential.id)) { send(res, 404); return; }
    const header = req.headers['mcp-session-id'];
    const sessionId = typeof header === 'string' ? header : undefined;
    if (req.method === 'DELETE') {
      const session = ownedSession(principal, sessionId);
      if (!session) { send(res, 404); return; }
      await session.transport.handleRequest(req, res);
      return;
    }
    if (req.method !== 'POST') { send(res, 405); return; }

    const webRequest = await toWebRequest(req, body);
    const legacy = await isLegacyRequest(webRequest, body);
    if (closed) { send(res, 503); return; }
    if (!credentialValid(ctx.storeRef.current, credential.id)) { send(res, 404); return; }
    if (!legacy) {
      if (sessionId !== undefined) { send(res, 400, 'Modern MCP requests do not use protocol session IDs'); return; }
      const access = createRelayAccess(ctx, principal, credential);
      const handlers = createRelayHandlers(ctx, access);
      // Own cancellation before the SDK registers its per-request server.
      const abort = new AbortController();
      function assertRequestAccess(): void {
        if (closed || abort.signal.aborted || access.generation !== ctx.upstream.generation || !credentialValid(ctx.storeRef.current, access.credentialId)) {
          throw new ProtocolError(INVALID_REQUEST, 'request context is no longer valid; reconnect before new work');
        }
      }
      const modern = createMcpHandler(() => {
        assertRequestAccess();
        const info = relayServerInfo(ctx);
        assertRequestAccess();
        const server = new Server(info, { capabilities: { tools: {}, resources: {} } });
        server.setRequestHandler('tools/list', () => modernResult(() => ({ ...handlers.listTools(), ttlMs: 0, cacheScope: 'private' as const })));
        server.setRequestHandler('resources/list', (request, context) => modernResult(async () => ({
          ...await handlers.listResources(request.params, requestContext(context)), ttlMs: 0, cacheScope: 'private' as const,
        })));
        server.setRequestHandler('resources/read', (request, context) => modernResult(async () => ({
          ...await handlers.readResource(request.params, requestContext(context)), ttlMs: 0, cacheScope: 'private' as const,
        })));
        server.setRequestHandler('tools/call', (request, context) => modernResult(() => handlers.callTool(request.params, requestContext(context))));
        return server;
      }, {
        legacy: 'reject',
        onerror(error) { ctx.audit('protocol.error', { protocol: '2026-07-28', code: error instanceof ProtocolError ? error.code : 'handler_error' }); },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      });
      activeModern.set(modern, { access, abort });
      const nodeHandler = toNodeHandler({
        fetch(request, options) {
          const signal = AbortSignal.any([request.signal, abort.signal]);
          return modern.fetch(new Request(request, { signal }), options);
        },
      }, { onerror() { ctx.audit('protocol.error', { protocol: '2026-07-28', code: 'http_adapter_error' }); } });
      try { await nodeHandler(req, res, body); }
      finally { activeModern.delete(modern); await modern.close(); }
      return;
    }

    let session: Session | undefined;
    if (sessionId !== undefined) {
      session = ownedSession(principal, sessionId);
      if (!session) { send(res, 404); return; }
    } else {
      if (!hasInitialize(body)) { send(res, 400); return; }
      session = createSession(ctx, principal, credential) ?? undefined;
      if (!session) { send(res, 503); return; }
    }
    session.activeRequests++;
    session.lastActivity = Date.now();
    try { await session.transport.handleRequest(req, res, body); }
    finally { session.activeRequests--; session.lastActivity = Date.now(); }
  }

  function closeInvalidRequests(): void {
    for (const [handler, { access, abort }] of activeModern) {
      if (access.generation === ctx.upstream.generation && credentialValid(ctx.storeRef.current, access.credentialId)) continue;
      abort.abort();
      void handler.close().catch(() => ctx.audit('protocol.error', { protocol: '2026-07-28', code: 'close_error' }));
    }
  }

  async function close(): Promise<void> {
    closed = true;
    const exchanges = [...activeModern];
    for (const [, { abort }] of exchanges) abort.abort();
    await Promise.all(exchanges.map(([handler]) => handler.close()));
  }

  return { handle, close, closeInvalidRequests };
}
