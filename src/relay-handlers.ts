import crypto from 'node:crypto';
import {
  CompatibilityCallToolResultSchema, ErrorCode, McpError,
  type CallToolRequest, type CompatibilityCallToolResult, type ListResourcesRequest,
  type ListResourcesResult, type ProgressNotification, type ReadResourceRequest,
  type ReadResourceResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { credentialValid, type Credential, type Principal, type Store } from './creds.ts';
import { grantedToolNames } from './policy.ts';
import { describeTool } from './tool-descriptions.ts';
import { readResultTool, resultBytes, type ResultStore } from './results.ts';
import type { Upstream } from './upstream.ts';
import { browseFileTool, fileReadArgs, fileViewResult, fileViewerResource, fileViewerUri, previewFileTool, withoutAutomaticWidget } from './file-viewer.ts';
import { relayIcons } from './brand.ts';
import type { RelayStatus } from './identity.ts';
import { relayStatusTool, relayStatusResult, withRelayDevice } from './status-tool.ts';
import type { JobService } from './jobs.ts';
import { availableJobTools, callJobTool, isJobTool } from './job-tools.ts';

export interface RelayContext {
  upstream: Upstream;
  storeRef: { current: Store };
  version: string;
  rpcDeadlineMs: number;
  results: ResultStore;
  jobs?: JobService;
  relayStatus?: (tools: string[]) => RelayStatus;
  audit: (event: string, fields: Record<string, unknown>) => void;
}

export interface RelayAccess {
  id?: string;
  principalId: string;
  credentialId: string;
  generation: number;
  grants: Set<string>;
}

export interface RelayCallContext {
  signal: AbortSignal;
  sendNotification: (notification: ProgressNotification) => Promise<void>;
}

export function relayToolNames(ctx: RelayContext): string[] {
  return [...ctx.upstream.toolInventory().map(tool => tool.name), ...(ctx.relayStatus ? [relayStatusTool.name] : [])];
}

export function availableSessionTools(ctx: RelayContext, grants: ReadonlySet<string>): Tool[] {
  return [
    ...ctx.upstream.toolInventory().filter(tool => grants.has(tool.name)).map(describeTool).map(withoutAutomaticWidget),
    ...(ctx.relayStatus && grants.has(relayStatusTool.name) ? [relayStatusTool] : []),
    ...(ctx.jobs ? availableJobTools(new Set(grants)) : []),
    ...(grants.size ? [readResultTool] : []),
    ...(grants.has('read_file') ? [previewFileTool, browseFileTool] : []),
  ].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function relayServerInfo(ctx: RelayContext) {
  return { name: 'desktop-relay', title: ctx.relayStatus?.([]).device.displayName ?? 'Desktop Relay', version: ctx.version, icons: relayIcons };
}

export function createRelayAccess(ctx: RelayContext, principal: Principal, credential: Credential): RelayAccess {
  const generation = ctx.upstream.generation;
  let inventoryReady = ctx.upstream.state === 'running';
  let grants = grantedToolNames(principal, relayToolNames(ctx));
  return {
    principalId: principal.id,
    credentialId: credential.id,
    generation,
    get grants() {
      // Negotiation can finish before this generation has loaded its tools.
      if (!inventoryReady && ctx.upstream.state === 'running' && generation === ctx.upstream.generation) {
        grants = grantedToolNames(principal, relayToolNames(ctx));
        inventoryReady = true;
      }
      return grants;
    },
  };
}

function grantedResourceUris(ctx: RelayContext, grants: Set<string>): Set<string> {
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

export function createRelayHandlers(ctx: RelayContext, access: RelayAccess, invalidate: () => void = () => {}) {
  function valid(): boolean {
    return access.generation === ctx.upstream.generation && credentialValid(ctx.storeRef.current, access.credentialId);
  }

  function assertAccess(): void {
    if (valid()) return;
    invalidate();
    throw new McpError(ErrorCode.InvalidRequest, 'request context is no longer valid; reconnect before new work');
  }

  function listTools() {
    assertAccess();
    return { tools: availableSessionTools(ctx, access.grants) };
  }

  async function listResources(params: ListResourcesRequest['params'], extra: RelayCallContext): Promise<ListResourcesResult> {
    assertAccess();
    const viewer = access.grants.has('read_file') && !params?.cursor
      ? [{ uri: fileViewerUri, name: 'Desktop Relay file viewer', mimeType: 'text/html;profile=mcp-app' }]
      : [];
    if (ctx.upstream.state !== 'running') return { resources: viewer };
    const { client } = ctx.upstream.getClient();
    const page = await client.listResources(params ?? {}, { signal: extra.signal, timeout: ctx.rpcDeadlineMs });
    assertAccess();
    const allowed = grantedResourceUris(ctx, access.grants);
    return { ...page, resources: [...page.resources.filter(resource => allowed.has(resource.uri)), ...viewer] };
  }

  async function readResource(params: ReadResourceRequest['params'], extra: RelayCallContext): Promise<ReadResourceResult> {
    assertAccess();
    if (!grantedResourceUris(ctx, access.grants).has(params.uri)) throw new McpError(ErrorCode.InvalidRequest, 'resource not available');
    if (params.uri === fileViewerUri) return fileViewerResource();
    const { client } = ctx.upstream.getClient();
    const result = await client.readResource(params, { signal: extra.signal, timeout: ctx.rpcDeadlineMs });
    assertAccess();
    return result;
  }

  async function callTool(params: CallToolRequest['params'], extra: RelayCallContext): Promise<CompatibilityCallToolResult> {
    assertAccess();
    if (extra.signal.aborted) throw new DOMException('Request cancelled before dispatch', 'AbortError');
    const name = params.name;
    const operationId = crypto.randomUUID();
    if (ctx.jobs && isJobTool(name)) {
      if (!availableJobTools(access.grants).some(tool => tool.name === name)) {
        ctx.audit('tool.denied', { operationId, principalId: access.principalId, credentialId: access.credentialId, sessionId: access.id, tool: name });
        throw new McpError(ErrorCode.MethodNotFound, 'tool not available');
      }
      const started = Date.now();
      ctx.audit('tool.call', { operationId, principalId: access.principalId, sessionId: access.id, generation: access.generation, tool: name, audience: 'model' });
      try {
        const result = await callJobTool(ctx.jobs, access.principalId, access.grants, name, params.arguments ?? {});
        const output = ctx.relayStatus ? withRelayDevice(result, ctx.relayStatus([]).device) : result;
        assertAccess();
        ctx.audit('tool.result', { operationId, principalId: access.principalId, sessionId: access.id, tool: name, audience: 'model', ms: Date.now() - started, ...resultBytes(output), isError: output.isError === true });
        return output;
      } catch (error) {
        ctx.audit('tool.error', { operationId, principalId: access.principalId, sessionId: access.id, tool: name, audience: 'model', ms: Date.now() - started, reason: !valid() ? 'session_changed' : 'request_failed' });
        throw error;
      }
    }
    if (name === readResultTool.name) {
      const result = ctx.results.read(access.principalId, access.grants, params.arguments ?? {});
      ctx.audit('result.read', { principalId: access.principalId, ...resultBytes(result) });
      return result;
    }
    const browsing = name === browseFileTool.name;
    const previewing = name === previewFileTool.name;
    if (!access.grants.has(browsing || previewing ? 'read_file' : name)) {
      ctx.audit('tool.denied', { operationId, principalId: access.principalId, credentialId: access.credentialId, sessionId: access.id, tool: name });
      throw new McpError(ErrorCode.MethodNotFound, 'tool not available');
    }
    if (!browsing && params.arguments?.origin === 'ui') {
      ctx.audit('tool.denied', { operationId, principalId: access.principalId, credentialId: access.credentialId, sessionId: access.id, tool: name, reason: 'legacy-widget' });
      return { isError: true, content: [{ type: 'text', text: 'Legacy automatic previews are disabled. Use preview_relay_file to open a file explicitly. Do not retry this widget request.' }] };
    }
    if (name === relayStatusTool.name && ctx.relayStatus) {
      const output = relayStatusResult(params.arguments ?? {}, ctx.relayStatus(availableSessionTools(ctx, access.grants).map(tool => tool.name)));
      ctx.audit('tool.call', { operationId, principalId: access.principalId, credentialId: access.credentialId, sessionId: access.id, generation: access.generation, tool: name, audience: 'model' });
      ctx.audit('tool.result', { operationId, ms: 0, principalId: access.principalId, sessionId: access.id, tool: name, audience: 'model', ...resultBytes(output), isError: false });
      return output;
    }
    if (previewing) {
      fileReadArgs(params.arguments ?? {});
      const card = { content: [{ type: 'text' as const, text: 'File preview ready. Open the card to browse the file. Use read_file if file contents are needed for reasoning.' }] };
      ctx.audit('tool.call', { operationId, principalId: access.principalId, credentialId: access.credentialId, sessionId: access.id, generation: access.generation, tool: name, audience: 'model' });
      ctx.audit('tool.result', { operationId, ms: 0, principalId: access.principalId, sessionId: access.id, tool: name, audience: 'model', ...resultBytes(card), isError: false });
      return card;
    }
    const viewArgs = browsing ? fileReadArgs(params.arguments ?? {}) : undefined;
    const audience = browsing ? 'app' : 'model';
    const { client, generation } = ctx.upstream.getClient();
    const started = Date.now();
    ctx.audit('tool.call', { operationId, principalId: access.principalId, credentialId: access.credentialId, sessionId: access.id, generation, tool: name, audience });
    const progressToken = (params._meta as { progressToken?: string | number } | undefined)?.progressToken;
    try {
      const result = await client.request(
        { method: 'tools/call', params: browsing ? { ...params, name: 'read_file', arguments: viewArgs } : params },
        CompatibilityCallToolResultSchema,
        {
          timeout: ctx.rpcDeadlineMs, maxTotalTimeout: ctx.rpcDeadlineMs, resetTimeoutOnProgress: true,
          signal: extra.signal,
          onprogress: progressToken === undefined ? undefined : progress => {
            if (!valid() || extra.signal.aborted) return;
            void extra.sendNotification({ method: 'notifications/progress', params: { ...progress, progressToken } }).catch(() => {});
          },
        },
      );
      if (!valid()) throw new McpError(ErrorCode.InvalidRequest, 'execution context changed. The command outcome may be unknown; do not replay it.');
      const output = viewArgs ? fileViewResult(result, viewArgs) : ctx.upstream.toolInventory().find(tool => tool.name === name)?.outputSchema
        ? result : ctx.results.compact(access.principalId, name, result);
      const originalSize = resultBytes(result);
      ctx.audit('tool.result', {
        operationId, principalId: access.principalId, sessionId: access.id, tool: name, audience, ms: Date.now() - started,
        ...(output === result ? originalSize : resultBytes(output)), originalBytes: originalSize.resultBytes,
        argumentBytes: Buffer.byteLength(JSON.stringify(params.arguments ?? {})),
        offloaded: !browsing && output !== result, isError: output.isError === true,
      });
      return output;
    } catch (error) {
      ctx.audit('tool.error', {
        operationId, principalId: access.principalId, sessionId: access.id, tool: name, audience, ms: Date.now() - started,
        reason: !valid() ? 'session_changed' : extra.signal.aborted ? 'request_cancelled' : 'request_failed',
      });
      throw error;
    }
  }

  return { listTools, listResources, readResource, callTool };
}
