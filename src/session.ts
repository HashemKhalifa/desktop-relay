import crypto from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  CompatibilityCallToolResultSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { credentialValid, type Credential, type Principal, type Store } from './creds.ts';
import { grantedToolNames } from './policy.ts';
import { describeTool } from './tool-descriptions.ts';
import { readResultTool, resultBytes, type ResultStore } from './results.ts';
import type { Upstream } from './upstream.ts';
import { browseFileTool, fileReadArgs, fileViewResult, fileViewerResource, fileViewerUri, previewFileTool, withoutAutomaticWidget } from './file-viewer.ts';
import { relayIcons } from './brand.ts';
import type { JobService } from './jobs.ts';
import { availableJobTools, callJobTool, isJobTool } from './job-tools.ts';
import type { RelayStatus } from './identity.ts';
import { relayStatusTool, relayStatusResult, withRelayDevice } from './status-tool.ts';

export interface Session {
  id: string | undefined;
  transport: StreamableHTTPServerTransport;
  server: Server;
  principalId: string;
  credentialId: string;
  generation: number;
  createdAt: number;
  lastActivity: number;
  activeRequests: number;
  grants: Set<string>;
}

export interface SessionCtx {
  upstream: Upstream;
  storeRef: { current: Store };
  sessions: Map<string, Session>;
  version: string;
  rpcDeadlineMs: number;
  maxSessions: number;
  results: ResultStore;
  jobs?: JobService;
  relayStatus?: (tools: string[]) => RelayStatus;
  audit: (event: string, fields: Record<string, unknown>) => void;
}

export function relayToolNames(ctx: SessionCtx): string[] {
  return [...ctx.upstream.toolInventory().map(tool => tool.name), ...(ctx.relayStatus ? [relayStatusTool.name] : [])];
}

export function availableSessionTools(ctx: SessionCtx, grants: ReadonlySet<string>): Tool[] {
  return [
    ...ctx.upstream.toolInventory().filter(tool => grants.has(tool.name)).map(describeTool).map(withoutAutomaticWidget),
    ...(ctx.relayStatus && grants.has(relayStatusTool.name) ? [relayStatusTool] : []),
    ...(grants.size ? [readResultTool] : []),
    ...(grants.has('read_file') ? [previewFileTool, browseFileTool] : []),
    ...(ctx.jobs ? availableJobTools(grants) : []),
  ];
}

function grantedResourceUris(ctx: SessionCtx, grants: Set<string>): Set<string> {
  const uris = new Set<string>(grants.has('read_file') ? [fileViewerUri] : []);
  for (const tool of ctx.upstream.toolInventory()) {
    if (!grants.has(tool.name)) continue;
    const meta = withoutAutomaticWidget(tool)._meta as Record<string, unknown> | undefined;
    const ui = meta?.ui as Record<string, unknown> | undefined;
    for (const uri of [meta?.['ui/resourceUri'], meta?.['openai/outputTemplate'], ui?.resourceUri]) {
      if (typeof uri === 'string') uris.add(uri);
    }
  }
  return uris;
}

// One SDK Server + transport per downstream protocol session. The relay owns
// negotiation: each remote client initializes against this Server instance; the
// shared upstream Client's identity is never touched by them. Cancellation and
// progress route correctly by construction — the SDK aborts this handler's signal
// and surfaces upstream progress only to this session's transport.
export function createSession(ctx: SessionCtx, principal: Principal, credential: Credential): Session | null {
  let inventoryReady = ctx.upstream.state === 'running';
  let grants = grantedToolNames(principal, relayToolNames(ctx));
  if (!inventoryReady && !grants.has(relayStatusTool.name)) return null;
  if (ctx.sessions.size >= ctx.maxSessions) {
    const idle = [...ctx.sessions.values()]
      .filter((s) => s.activeRequests === 0 && Date.now() - s.lastActivity >= 60_000)
      .sort((a, b) => a.lastActivity - b.lastActivity)[0];
    if (!idle) return null;
    ctx.audit('session.evict', { sessionId: idle.id, reason: 'capacity' });
    closeSession(ctx, idle);
  }

  const session: Session = {
    id: undefined,
    transport: undefined as unknown as StreamableHTTPServerTransport,
    server: undefined as unknown as Server,
    principalId: principal.id,
    credentialId: credential.id,
    generation: ctx.upstream.generation,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    activeRequests: 0,
    get grants() {
      // Negotiation can finish before this generation has loaded its tools.
      if (!inventoryReady && ctx.upstream.state === 'running' && session.generation === ctx.upstream.generation) {
        grants = grantedToolNames(principal, relayToolNames(ctx));
        inventoryReady = true;
      }
      return grants;
    },
  };

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    keepAliveMs: 30_000,
    onsessioninitialized: (id) => {
      session.id = id;
      ctx.sessions.set(id, session);
      ctx.audit('session.open', { principalId: principal.id, credentialId: credential.id, sessionId: id, generation: session.generation });
    },
    onsessionclosed: (id) => {
      ctx.sessions.delete(id);
      ctx.audit('session.close', { sessionId: id });
    },
  });

  const server = new Server(
    { name: 'desktop-relay', title: ctx.relayStatus?.([]).device.displayName ?? 'Desktop Relay', version: ctx.version, icons: relayIcons },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: availableSessionTools(ctx, session.grants),
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async (req, extra) => {
    const viewer = session.grants.has('read_file') && !req.params?.cursor
      ? [{ uri: fileViewerUri, name: 'Desktop Relay file viewer', mimeType: 'text/html;profile=mcp-app' }]
      : [];
    if (ctx.upstream.state !== 'running') return { resources: viewer };
    const { client, generation } = ctx.upstream.getClient();
    const page = await client.listResources(req.params ?? {}, { signal: extra.signal, timeout: ctx.rpcDeadlineMs });
    if (generation !== ctx.upstream.generation) throw new McpError(ErrorCode.InvalidRequest, 'upstream changed');
    const allowed = grantedResourceUris(ctx, session.grants);
    return { ...page, resources: [...page.resources.filter((resource) => allowed.has(resource.uri)), ...viewer] };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (req, extra) => {
    if (!grantedResourceUris(ctx, session.grants).has(req.params.uri)) {
      throw new McpError(ErrorCode.InvalidRequest, 'resource not available');
    }
    if (req.params.uri === fileViewerUri) return fileViewerResource();
    const { client, generation } = ctx.upstream.getClient();
    const result = await client.readResource(req.params, { signal: extra.signal, timeout: ctx.rpcDeadlineMs });
    if (generation !== ctx.upstream.generation) throw new McpError(ErrorCode.InvalidRequest, 'upstream changed');
    return result;
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name;
    const operationId = crypto.randomUUID();
    if (session.generation !== ctx.upstream.generation || !credentialValid(ctx.storeRef.current, session.credentialId)) {
      closeSession(ctx, session);
      throw new McpError(ErrorCode.InvalidRequest, 'session invalid; re-initialize');
    }
    if (ctx.jobs && isJobTool(name)) {
      const started = Date.now();
      ctx.audit('tool.call', { operationId, principalId: session.principalId, credentialId: session.credentialId, sessionId: session.id, generation: session.generation, tool: name, audience: 'model' });
      try {
        const result = await callJobTool(ctx.jobs, session.principalId, session.grants, name, req.params.arguments ?? {});
        const output = ctx.relayStatus ? withRelayDevice(result, ctx.relayStatus([]).device) : result;
        ctx.audit('tool.result', { operationId, principalId: session.principalId, sessionId: session.id, tool: name, audience: 'model', ms: Date.now() - started, ...resultBytes(output), isError: output.isError === true });
        return output;
      } catch (error) {
        ctx.audit('tool.error', { operationId, principalId: session.principalId, sessionId: session.id, tool: name, audience: 'model', ms: Date.now() - started, reason: 'request_failed' });
        throw error;
      }
    }
    if (name === readResultTool.name) {
      const result = ctx.results.read(session.principalId, session.grants, req.params.arguments ?? {});
      ctx.audit('result.read', { principalId: session.principalId, ...resultBytes(result) });
      return result;
    }
    const browsing = name === browseFileTool.name;
    const previewing = name === previewFileTool.name;
    if (!session.grants.has(browsing || previewing ? 'read_file' : name)) {
      ctx.audit('tool.denied', { operationId, principalId: session.principalId, credentialId: session.credentialId, sessionId: session.id, tool: name });
      throw new McpError(ErrorCode.MethodNotFound, 'tool not available');
    }
    if (!browsing && req.params.arguments?.origin === 'ui') {
      ctx.audit('tool.denied', { operationId, principalId: session.principalId, credentialId: session.credentialId, sessionId: session.id, tool: name, reason: 'legacy-widget' });
      return { isError: true, content: [{ type: 'text', text: 'Legacy automatic previews are disabled. Use preview_relay_file to open a file explicitly. Do not retry this widget request.' }] };
    }
    if (name === relayStatusTool.name && ctx.relayStatus) {
      const output = relayStatusResult(req.params.arguments ?? {}, ctx.relayStatus(availableSessionTools(ctx, session.grants).map(tool => tool.name)));
      ctx.audit('tool.call', { operationId, principalId: session.principalId, credentialId: session.credentialId, sessionId: session.id, generation: session.generation, tool: name, audience: 'model' });
      ctx.audit('tool.result', { operationId, principalId: session.principalId, sessionId: session.id, tool: name, audience: 'model', ms: 0, ...resultBytes(output), isError: false });
      return output;
    }
    if (previewing) {
      fileReadArgs(req.params.arguments ?? {});
      const card = { content: [{ type: 'text' as const, text: 'File preview ready. Open the card to browse the file. Use read_file if file contents are needed for reasoning.' }] };
      ctx.audit('tool.call', { operationId, principalId: session.principalId, credentialId: session.credentialId, sessionId: session.id, generation: session.generation, tool: name, audience: 'model' });
      ctx.audit('tool.result', { operationId, ms: 0, principalId: session.principalId, sessionId: session.id, tool: name, audience: 'model', ...resultBytes(card), isError: false });
      return card;
    }
    const viewArgs = browsing ? fileReadArgs(req.params.arguments ?? {}) : undefined;
    const audience = browsing ? 'app' : 'model';
    const { client, generation } = ctx.upstream.getClient();
    const started = Date.now();
    ctx.audit('tool.call', { operationId, principalId: session.principalId, credentialId: session.credentialId, sessionId: session.id, generation, tool: name, audience });
    const progressToken = (req.params._meta as { progressToken?: string | number } | undefined)?.progressToken;
    try {
      const result = await client.request(
        { method: 'tools/call', params: browsing ? { ...req.params, name: 'read_file', arguments: viewArgs } : req.params },
        CompatibilityCallToolResultSchema,
        {
          timeout: ctx.rpcDeadlineMs,
          maxTotalTimeout: ctx.rpcDeadlineMs,
          resetTimeoutOnProgress: true,
          signal: extra.signal,
          onprogress: progressToken === undefined
            ? undefined
            : (p) => {
                void extra.sendNotification({
                  method: 'notifications/progress',
                  params: { ...p, progressToken },
                }).catch(() => {});
              },
        },
      );
      if (generation !== ctx.upstream.generation || !credentialValid(ctx.storeRef.current, session.credentialId)) throw new McpError(ErrorCode.InvalidRequest, 'session changed; re-initialize. The command outcome may be unknown; do not replay it.');
      const output = viewArgs ? fileViewResult(result, viewArgs) : ctx.upstream.toolInventory().find((t) => t.name === name)?.outputSchema
        ? result : ctx.results.compact(session.principalId, name, result);
      const originalSize = resultBytes(result);
      ctx.audit('tool.result', {
        operationId, principalId: session.principalId, sessionId: session.id, tool: name, audience, ms: Date.now() - started,
        ...(output === result ? originalSize : resultBytes(output)), originalBytes: originalSize.resultBytes,
        argumentBytes: Buffer.byteLength(JSON.stringify(req.params.arguments ?? {})),
        offloaded: !browsing && output !== result, isError: output.isError === true,
      });
      return output;
    } catch (error) {
      ctx.audit('tool.error', {
        operationId, principalId: session.principalId, sessionId: session.id, tool: name, audience, ms: Date.now() - started,
        reason: generation !== ctx.upstream.generation || !credentialValid(ctx.storeRef.current, session.credentialId) ? 'session_changed'
          : extra.signal.aborted ? 'request_cancelled' : 'request_failed',
      });
      throw error;
    }
  });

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
