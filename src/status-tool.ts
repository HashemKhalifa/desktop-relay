import { ErrorCode, McpError, type CompatibilityCallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { RelayDevice, RelayStatus } from './identity.ts';

export const relayStatusTool: Tool = {
  name: 'get_relay_status',
  description: 'Read this Relay installation\'s stable device ID, configured display name, version and build at startup, runtime status, and tools available to this caller. reportedDeviceCount is always 1 and scope is this-relay: this is not a count of the client\'s other connections or physical machines. Clients can count distinct device IDs they actually contacted. No peer discovery or work is started.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: {
      scope: { type: 'string', const: 'this-relay' },
      reportedDeviceCount: { type: 'integer', const: 1 },
      device: {
        type: 'object',
        properties: { deviceId: { type: 'string' }, displayName: { type: 'string' } },
        required: ['deviceId', 'displayName'],
        additionalProperties: false,
      },
      version: { type: 'string' },
      build: {
        type: 'object',
        properties: { revision: { type: ['string', 'null'] }, dirty: { type: ['boolean', 'null'] } },
        required: ['revision', 'dirty'],
        additionalProperties: false,
      },
      startedAt: { type: 'string' },
      upstream: { type: 'string' },
      generation: { type: 'integer' },
      sessions: { type: 'integer' },
      activePosts: { type: 'integer' },
      pid: { type: 'integer' },
      capabilities: {
        type: 'object',
        properties: { tools: { type: 'array', items: { type: 'string' } } },
        required: ['tools'],
        additionalProperties: false,
      },
    },
    required: ['scope', 'reportedDeviceCount', 'device', 'version', 'build', 'startedAt', 'upstream', 'generation', 'sessions', 'activePosts', 'pid', 'capabilities'],
    additionalProperties: false,
  },
  annotations: { title: 'Read Relay status', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export function relayStatusResult(args: Record<string, unknown>, status: RelayStatus) {
  if (Object.keys(args).length !== 0) throw new McpError(ErrorCode.InvalidParams, 'get_relay_status takes no arguments');
  return { content: [{ type: 'text' as const, text: JSON.stringify(status) }], structuredContent: { ...status } };
}

export function withRelayDevice(result: CompatibilityCallToolResult, device: RelayDevice): CompatibilityCallToolResult {
  return { ...result, structuredContent: { ...result.structuredContent, device: { ...device } } };
}
