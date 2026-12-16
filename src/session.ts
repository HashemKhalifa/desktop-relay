import crypto from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Credential, Principal } from './creds.ts';
import { relayStatusTool } from './status-tool.ts';
import { createRelayAccess, createRelayHandlers, relayServerInfo, type RelayAccess, type RelayContext } from './relay-handlers.ts';

export { availableSessionTools, relayToolNames } from './relay-handlers.ts';

export interface Session extends RelayAccess {
  id: string | undefined;
  transport: StreamableHTTPServerTransport;
  server: Server;
  createdAt: number;
  lastActivity: number;
  activeRequests: number;
}

export interface SessionCtx extends RelayContext {
  sessions: Map<string, Session>;
  maxSessions: number;
}

// A protocol session owns only its v1 transport. Tools/resources use the same
// authorization, auditing and result handling as the modern per-request path.
export function createSession(ctx: SessionCtx, principal: Principal, credential: Credential): Session | null {
  const access = createRelayAccess(ctx, principal, credential);
  if (ctx.upstream.state !== 'running' && !access.grants.has(relayStatusTool.name)) return null;
  if (ctx.sessions.size >= ctx.maxSessions) {
    const idle = [...ctx.sessions.values()]
      .filter(session => session.activeRequests === 0 && Date.now() - session.lastActivity >= 60_000)
      .sort((a, b) => a.lastActivity - b.lastActivity)[0];
    if (!idle) return null;
    ctx.audit('session.evict', { sessionId: idle.id, reason: 'capacity' });
    closeSession(ctx, idle);
  }

  const session: Session = Object.assign(access, {
    id: undefined,
    transport: undefined as unknown as StreamableHTTPServerTransport,
    server: undefined as unknown as Server,
    createdAt: Date.now(), lastActivity: Date.now(), activeRequests: 0,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(), keepAliveMs: 30_000,
    onsessioninitialized: id => {
      session.id = id;
      ctx.sessions.set(id, session);
      ctx.audit('session.open', { principalId: principal.id, credentialId: credential.id, sessionId: id, generation: session.generation });
    },
    onsessionclosed: id => {
      ctx.sessions.delete(id);
      ctx.audit('session.close', { sessionId: id });
    },
  });
  const server = new Server(relayServerInfo(ctx), { capabilities: { tools: {}, resources: {} } });
  const handlers = createRelayHandlers(ctx, session, () => closeSession(ctx, session));
  server.setRequestHandler(ListToolsRequestSchema, () => handlers.listTools());
  server.setRequestHandler(ListResourcesRequestSchema, (request, extra) => handlers.listResources(request.params, extra));
  server.setRequestHandler(ReadResourceRequestSchema, (request, extra) => handlers.readResource(request.params, extra));
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => handlers.callTool(request.params, extra));
  session.transport = transport;
  session.server = server;
  void server.connect(transport);
  return session;
}

export function closeSession(ctx: SessionCtx, session: Session): void {
  if (session.id !== undefined) ctx.sessions.delete(session.id);
  void session.transport.close().catch(() => {});
  void session.server.close().catch(() => {});
}
