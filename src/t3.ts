import { execFile } from 'node:child_process';
import os from 'node:os';
import { ErrorCode, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';

// T3 Code tools, backed by the local `t3` CLI. The CLI finds the running T3 Code
// server and authenticates to it as this OS user, so the relay holds no T3 secret.
// Advertised only when config.t3Cmd is set. Calls never wait for an agent to finish:
// start or send returns at once, and t3_read_thread shows progress.

const CLI_TIMEOUT_MS = 60_000;
const string = (description: string) => ({ type: 'string', minLength: 1, description });
const project = string('T3 Code project id, or an absolute path inside the project.');
const threadId = string('Thread id from t3_list_threads or t3_start_thread.');
const reads = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
// The agent a thread runs can execute commands, so these are as open as start_process.
const runs = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

export const t3Tools: Tool[] = [
  {
    name: 't3_list_threads',
    description: 'List a T3 Code project\'s coding-agent threads, newest first, with id, title, status, and model.',
    inputSchema: { type: 'object', properties: { project, limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20.' } }, required: ['project'], additionalProperties: false },
    annotations: { title: 'List T3 Code threads', ...reads },
  },
  {
    name: 't3_read_thread',
    description: 'Read a T3 Code thread\'s status and latest messages. Use it to check an agent\'s progress or reply; a running thread has not finished. pendingRequestCount above 0 means the agent is blocked on a question or approval: stop polling and ask the user to answer it in T3 Code at link. A message sent meanwhile waits behind it.',
    inputSchema: { type: 'object', properties: { threadId, messages: { type: 'integer', minimum: 1, maximum: 50, description: 'How many of the latest messages. Default 5.' } }, required: ['threadId'], additionalProperties: false },
    annotations: { title: 'Read T3 Code thread', ...reads },
  },
  {
    name: 't3_start_thread',
    description: 'Start a new T3 Code thread, which runs a coding agent on the connected Mac with the user\'s permissions and model allowance. Use only when the user asks for a T3 Code agent. Returns at once with a thread id; read the reply later with t3_read_thread. Never retry after a timeout without checking t3_list_threads.',
    inputSchema: { type: 'object', properties: {
      project,
      message: string('Full instructions for the agent. It sees none of this conversation.'),
      title: string('Thread title. Defaults to the first line of message.'),
      worktree: string('Run in a new git worktree based on this branch, tag, or commit instead of the project folder.'),
      branch: string('Branch name for the new worktree. Needs worktree.'),
      provider: string('Provider instance id. Pass with model.'),
      model: string('Model slug. Defaults to the project\'s model.'),
    }, required: ['project', 'message'], additionalProperties: false },
    annotations: { title: 'Start T3 Code thread', ...runs },
  },
  {
    name: 't3_send_message',
    description: 'Send a message to an existing T3 Code thread. A busy thread takes it as its next turn. Returns at once; read the reply later with t3_read_thread. Never retry after a timeout without checking t3_read_thread.',
    inputSchema: { type: 'object', properties: { threadId, message: string('Message for the agent.') }, required: ['threadId', 'message'], additionalProperties: false },
    annotations: { title: 'Message T3 Code thread', ...runs },
  },
];

export const isT3Tool = (name: string) => t3Tools.some((t) => t.name === name);

type Args = Record<string, unknown>;
interface T3Invocation { argv: string[]; stdin?: string }

function validate(name: string, args: Args): void {
  const schema = t3Tools.find((t) => t.name === name)!.inputSchema;
  const properties = schema.properties as Record<string, { type: string; minimum?: number; maximum?: number }>;
  const bad = (key: string) => new McpError(ErrorCode.InvalidParams, `invalid ${key}`);
  for (const key of schema.required ?? []) if (args[key] === undefined) throw bad(key);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw bad(key);
    const { type, minimum, maximum } = properties[key];
    if (type === 'string' && (typeof value !== 'string' || value.trim() === '' || value.includes('\0'))) throw bad(key);
    if (type === 'integer' && (!Number.isSafeInteger(value) || (value as number) < minimum! || (value as number) > maximum!)) throw bad(key);
  }
  // A relative path would resolve against the daemon's own directory.
  if (typeof args.project === 'string' && /^\.|^~/.test(args.project)) throw new McpError(ErrorCode.InvalidParams, 'project must be an id or an absolute path');
  if (args.branch !== undefined && args.worktree === undefined) throw new McpError(ErrorCode.InvalidParams, 'branch needs worktree');
  if (args.provider !== undefined && args.model === undefined) throw new McpError(ErrorCode.InvalidParams, 'provider needs model');
}

// Remote values reach the CLI only as --flag=value, after `--`, or on stdin, so none
// can be parsed as a flag. Messages use stdin, which also keeps them out of `ps`.
function t3Invocation(name: string, args: Args): T3Invocation {
  validate(name, args);
  const flags = (...keys: string[]) => keys.filter((k) => args[k] !== undefined).map((k) => `--${k}=${args[k]}`);
  switch (name) {
    case 't3_list_threads': return { argv: ['thread', 'list', '--json', ...flags('project')] };
    case 't3_read_thread': return { argv: ['thread', 'show', '--json', `--messages=${args.messages ?? 5}`, '--', String(args.threadId)] };
    case 't3_start_thread': return { argv: ['thread', 'start', '--json', ...flags('title', 'worktree', 'branch', 'provider', 'model'), '--', String(args.project), '-'], stdin: String(args.message) };
    case 't3_send_message': return { argv: ['thread', 'send', '--json', '--', String(args.threadId), '-'], stdin: String(args.message) };
    default: throw new McpError(ErrorCode.MethodNotFound, 'tool not available');
  }
}

const summary = (t: Args) => Object.fromEntries(
  ['threadId', 'title', 'status', 'pendingRequestCount', 'providerInstanceId', 'model', 'branch', 'worktreePath', 'link', 'updatedAt'].filter((k) => t[k] !== undefined).map((k) => [k, t[k]]),
);

function shape(name: string, args: Args, output: any): unknown {
  if (name === 't3_list_threads' && Array.isArray(output)) return output.slice(0, Number(args.limit ?? 20)).map(summary);
  if (name === 't3_read_thread' && output?.thread) return { thread: summary(output.thread), error: output.error ?? null, messages: output.messages };
  return output;
}

export function callT3(command: string[], name: string, args: Args, deadlineMs: number): Promise<CallToolResult> {
  const { argv, stdin } = t3Invocation(name, args);
  return new Promise((resolve) => {
    const reply = (text: string, isError = false) => resolve({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
    const child = execFile(command[0], [...command.slice(1), ...argv], {
      cwd: os.homedir(), timeout: Math.min(CLI_TIMEOUT_MS, deadlineMs), maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error?.killed) return reply(`T3 Code did not answer in time.${stdin === undefined ? '' : ' The request may have gone through; check before sending it again.'}`, true);
      if (error) return reply(stderr.trim().slice(0, 2000) || `t3 failed (${error.code})`, true);
      try { reply(JSON.stringify(shape(name, args, JSON.parse(stdout)), null, 1)); } catch { reply(stdout); }
    });
    child.stdin?.on('error', () => {}); // the CLI may exit before reading its input
    child.stdin?.end(stdin ?? '');
  });
}
