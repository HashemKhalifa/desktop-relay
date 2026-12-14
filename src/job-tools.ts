import { ErrorCode, McpError, type CompatibilityCallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { JobLogPage, JobService } from './jobs.ts';

const READ_GRANTS = ['read_process_output', 'list_sessions'];
const START_GRANTS = ['start_process', ...READ_GRANTS];
const CANCEL_GRANTS = ['force_terminate', ...READ_GRANTS];

interface JobTool {
  tool: Tool;
  requires: string[];
}

const jobIdProperty = { type: 'string', description: 'Opaque job ID returned by this relay.' };
const requestKeyProperty = { type: 'string', minLength: 1, maxLength: 160, pattern: '^[A-Za-z0-9._:/-]+$',
  description: 'Caller-created submission key, scoped to this authenticated principal and retained job history.' };

const DEFINITIONS: JobTool[] = [
  {
    requires: START_GRANTS,
    tool: {
      name: 'start_relay_job',
      description: 'Reserve a named local job and submit its shell command once through Desktop Commander. Returns a stable jobId promptly; use get_relay_job and read_relay_job_log afterward. Reusing the same requestKey returns the retained job; a different command conflicts. After a lost response, look up requestKey instead of using a new key. Commands retain existing upstream checks. Relay/Commander restarts lose execution tracking; they never replay jobs. This is not a scheduler.',
      inputSchema: { type: 'object', properties: {
        label: { type: 'string', minLength: 1, maxLength: 120 },
        command: { type: 'string', minLength: 1, maxLength: 131072 },
        shell: { type: 'string', description: 'Optional absolute shell executable path; otherwise use Desktop Commander configuration.' },
        requestKey: requestKeyProperty,
      }, required: ['label', 'command', 'requestKey'], additionalProperties: false },
      annotations: { title: 'Start a managed job', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
  },
  {
    requires: READ_GRANTS,
    tool: {
      name: 'get_relay_job',
      description: 'Read this principal’s saved job status by jobId or requestKey. Does not launch, replay or refresh a command. Unknown/tracking_lost does not mean the command failed or stopped.',
      inputSchema: { type: 'object', properties: { jobId: jobIdProperty, requestKey: requestKeyProperty },
        oneOf: [{ required: ['jobId'] }, { required: ['requestKey'] }], additionalProperties: false },
      annotations: { title: 'Read managed job status', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
  },
  {
    requires: READ_GRANTS,
    tool: {
      name: 'list_relay_jobs',
      description: 'List up to 50 newest saved jobs owned by this authenticated principal, with the total retained count. Does not read process output or consume any log cursor.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List managed jobs', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
  },
  {
    requires: READ_GRANTS,
    tool: {
      name: 'read_relay_job_log',
      description: 'Read saved collected output with an independent UTF-8 byte cursor (start at 0, then follow nextCursor). Two readers using the same cursor see the same saved bytes. Reading does not consume output. Logs are bounded; inspect job.log.limited and hasGaps. These are collected upstream output, not a full stdout archive or proof the job is still running.',
      inputSchema: { type: 'object', properties: {
        jobId: jobIdProperty, cursor: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 4, maximum: 12288 },
      }, required: ['jobId'], additionalProperties: false },
      annotations: { title: 'Read managed job log', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
  },
  {
    requires: CANCEL_GRANTS,
    tool: {
      name: 'cancel_relay_job',
      description: 'Request explicit termination of this principal’s managed job through Desktop Commander. Verifies the current process generation and observed start identity before termination. Returns cancelled only after a confirmed upstream termination; missing identity or ambiguous outcomes remain unknown. Canceling an MCP request alone does not stop a job.',
      inputSchema: { type: 'object', properties: { jobId: jobIdProperty }, required: ['jobId'], additionalProperties: false },
      annotations: { title: 'Cancel a managed job', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
  },
];

export function availableJobTools(grants: Set<string>): Tool[] {
  return DEFINITIONS.filter(definition => definition.requires.every(name => grants.has(name))).map(definition => definition.tool);
}

export function isJobTool(name: string): boolean {
  return DEFINITIONS.some(definition => definition.tool.name === name);
}

function argumentsFor(args: Record<string, unknown>, fields: string[]): void {
  if (Object.keys(args).some(key => !fields.includes(key))) throw new McpError(ErrorCode.InvalidParams, 'Unknown managed job argument');
}

function requiredString(args: Record<string, unknown>, key: string): string {
  if (typeof args[key] !== 'string' || !args[key]) throw new McpError(ErrorCode.InvalidParams, key + ' must be a nonempty string');
  return args[key];
}

export async function callJobTool(service: JobService, principalId: string, grants: Set<string>, name: string, args: Record<string, unknown>): Promise<CompatibilityCallToolResult> {
  const definition = DEFINITIONS.find(candidate => candidate.tool.name === name);
  if (!definition || !definition.requires.every(grant => grants.has(grant))) throw new McpError(ErrorCode.MethodNotFound, 'tool not available');
  let value: unknown;
  try {
    switch (name) {
      case 'start_relay_job':
        argumentsFor(args, ['label', 'command', 'shell', 'requestKey']);
        if (args.shell !== undefined && typeof args.shell !== 'string') throw new McpError(ErrorCode.InvalidParams, 'shell must be a string');
        value = service.start(principalId, { label: requiredString(args, 'label'), command: requiredString(args, 'command'),
          requestKey: requiredString(args, 'requestKey'), ...(args.shell === undefined ? {} : { shell: args.shell as string }) });
        break;
      case 'get_relay_job':
        argumentsFor(args, ['jobId', 'requestKey']);
        if (Object.keys(args).length !== 1) throw new McpError(ErrorCode.InvalidParams, 'Provide exactly one jobId or requestKey');
        value = service.get(principalId, 'jobId' in args ? { jobId: requiredString(args, 'jobId') } : { requestKey: requiredString(args, 'requestKey') });
        break;
      case 'list_relay_jobs':
        argumentsFor(args, []);
        value = service.list(principalId);
        break;
      case 'read_relay_job_log':
        argumentsFor(args, ['jobId', 'cursor', 'maxBytes']);
        if (args.cursor !== undefined && !Number.isSafeInteger(args.cursor)) throw new McpError(ErrorCode.InvalidParams, 'cursor must be an integer');
        if (args.maxBytes !== undefined && !Number.isSafeInteger(args.maxBytes)) throw new McpError(ErrorCode.InvalidParams, 'maxBytes must be an integer');
        value = service.readLog(principalId, requiredString(args, 'jobId'), args.cursor as number | undefined, args.maxBytes as number | undefined);
        break;
      case 'cancel_relay_job':
        argumentsFor(args, ['jobId']);
        value = await service.cancel(principalId, requiredString(args, 'jobId'));
        break;
      default:
        throw new McpError(ErrorCode.MethodNotFound, 'tool not available');
    }
    if (name === 'read_relay_job_log') {
      const { text, ...page } = value as JobLogPage;
      return { content: [{ type: 'text', text }], structuredContent: { ...page, bytesReturned: Buffer.byteLength(text) } };
    }
    const structuredContent = name === 'list_relay_jobs' ? value as Record<string, unknown> : { job: value };
    return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
  } catch (error) {
    if (error instanceof McpError) throw error;
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      return { isError: true, content: [{ type: 'text', text: error.message }], structuredContent: { code: error.code, message: error.message } };
    }
    throw new McpError(ErrorCode.InternalError, 'Managed job storage or observation failed; look up the submission key before retrying');
  }
}
