#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile, appendFile, readFile, chmod } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface BrowserRef {
  name: string;
  role: string;
}

interface BrowserData {
  url?: string;
  title?: string;
  snapshot?: string;
  refs?: Record<string, BrowserRef>;
  lifecycle?: Record<string, unknown>;
}

interface BrowserReply {
  success: boolean;
  data?: BrowserData;
  error?: string | null;
  code?: string;
}

interface BrowserCommandError extends Error {
  code?: string;
  status?: number | null;
  signal?: string | null;
  stdout?: string | Buffer;
}

interface OutcomeUnknownError extends Error {
  code: 'BROWSER_OUTCOME_UNKNOWN';
}

interface PageRequest {
  operation: 'inspect' | 'capture' | 'search';
  value: string;
}

export function createOutcomeUnknownError(operation: string): OutcomeUnknownError {
  return Object.assign(new Error('BROWSER_OUTCOME_UNKNOWN: ' + operation + ' did not report a completed outcome. The profile remains locked pending recovery.'), {
    code: 'BROWSER_OUTCOME_UNKNOWN' as const,
  });
}

function hasUnknownOutcome(error: unknown): error is OutcomeUnknownError {
  return error instanceof Error && 'code' in error && error.code === 'BROWSER_OUTCOME_UNKNOWN';
}

export function parseRequest(args: string[]): PageRequest {
  const [operation, value, ...extra] = args;
  const usage = 'Usage: node scripts/local-browser.ts inspect <https-url> | capture <https-url> | search <Kleinanzeigen query>';
  if (extra.length || !value) throw new Error(usage);
  if (operation === 'search') {
    if (value.length > 200) throw new Error('Search query exceeds 200 characters.');
    return { operation: 'search', value };
  }
  if (operation !== 'inspect' && operation !== 'capture') throw new Error(usage);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Use an HTTPS URL without embedded credentials.');
  }
  return { operation, value: url.href };
}

export async function withBrowserLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const lock = join(directory, 'job.lock');
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const recovery = await readFile(join(lock, 'recovery.json'), 'utf8').then(JSON.parse).catch(() => null);
      if (recovery?.status === 'outcome_unknown') throw createOutcomeUnknownError('The previous job');
      throw new Error('BROWSER_BUSY: another job owns this profile. Retry later; never delete a live lock.');
    }
    throw error;
  }
  const token = randomUUID();
  async function ownsLock(): Promise<boolean> {
    const owner = await readFile(join(lock, 'owner.json'), 'utf8').then(JSON.parse).catch(() => null);
    return owner?.token === token;
  }
  let releaseLock = true;
  try {
    await writeFile(join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      owner: 'local-browser-helper',
      token,
    }), { mode: 0o600 });
    return await operation();
  } catch (error) {
    if (hasUnknownOutcome(error)) {
      releaseLock = false;
      if (await ownsLock()) {
        await writeFile(join(lock, 'recovery.json'), JSON.stringify({
          status: 'outcome_unknown',
          recovery: 'required',
          recordedAt: new Date().toISOString(),
          message: error.message,
        }), { mode: 0o600 }).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    if (releaseLock && await ownsLock()) await rm(lock, { recursive: true, force: true });
  }
}

function browserEnvironment(base: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith('AGENT_BROWSER_') &&
    !/^(BROWSERBASE_|BROWSERLESS_|BROWSER_USE_|KERNEL_)/.test(name)
  ));
  return { ...env, AGENT_BROWSER_SOCKET_DIR: join(base, 'sockets') };
}

export function parseBrowserReply(output: string, operation: string, exitCode = 0): BrowserData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw createOutcomeUnknownError(operation);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('success' in parsed) || typeof parsed.success !== 'boolean') {
    throw createOutcomeUnknownError(operation);
  }
  const reply = parsed as BrowserReply;
  if (reply.code === 'outcome_unknown') throw createOutcomeUnknownError(operation);
  if (!reply.success) {
    if (reply.error != null && typeof reply.error !== 'string') throw createOutcomeUnknownError(operation);
    if (operation === 'wait' && exitCode === 1 && reply.code === undefined && reply.data == null &&
        /^(?:Wait timed out after \d+ms|Timed out after \d+ms waiting for load state '(?:load|domcontentloaded|networkidle)')$/.test(reply.error ?? '')) {
      throw Object.assign(new Error('BROWSER_WAIT_TIMEOUT: ' + reply.error), { code: 'BROWSER_WAIT_TIMEOUT' });
    }
    if (/timeout|timed\s*out|connection (?:closed|reset|lost)|broken pipe|unexpected eof|socket.{0,30}(?:closed|reset|failed)/i.test(reply.error ?? '')) {
      throw createOutcomeUnknownError(operation);
    }
    throw new Error('BROWSER_COMMAND_REJECTED: ' + operation);
  }
  if (exitCode !== 0 || !reply.data || typeof reply.data !== 'object' || Array.isArray(reply.data)) {
    throw createOutcomeUnknownError(operation);
  }
  return reply.data;
}

function browserCommand(base: string, args: string[]): BrowserData {
  const launcher = fileURLToPath(new URL('../node_modules/agent-browser/bin/agent-browser.js', import.meta.url));
  let output: string;
  let exitCode = 0;
  try {
    output = execFileSync(process.execPath, [
      launcher, '--config', join(base, 'agent-browser.json'), '--json', ...args,
    ], {
      env: browserEnvironment(base),
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failure = error as BrowserCommandError;
    if (failure.code === 'ENOENT' || failure.code === 'EACCES') {
      throw new Error('BROWSER_COMMAND_FAILED: ' + args[0]);
    }
    if (failure.code === 'ETIMEDOUT' || failure.code === 'ENOBUFS' || failure.signal || typeof failure.status !== 'number') {
      throw createOutcomeUnknownError(args[0]);
    }
    if (typeof failure.stdout !== 'string' && !Buffer.isBuffer(failure.stdout)) {
      throw createOutcomeUnknownError(args[0]);
    }
    output = failure.stdout.toString();
    exitCode = failure.status;
  }
  return parseBrowserReply(output, args[0], exitCode);
}

async function prepare(base: string): Promise<void> {
  for (const path of [base, join(base, 'sockets'), join(base, 'profiles'), join(base, 'profiles/shopping'), join(base, 'results')]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  await writeFile(join(base, 'agent-browser.json'), JSON.stringify({
    session: 'relay-shopping',
    profile: join(base, 'profiles/shopping'),
    headed: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    idleTimeout: '20m',
    contentBoundaries: true,
    maxOutput: 120000,
  }, null, 2), { mode: 0o600 });
}

function findRef(data: BrowserData, role: string, name: string): string | undefined {
  const match = Object.entries(data.refs ?? {}).find(([, ref]) => ref.role === role && ref.name === name);
  return match ? '@' + match[0] : undefined;
}

export function classifyPage(url: string | undefined, title: string | undefined, snapshot: string): 'captured' | 'needs_attention' {
  const challengeUrl = /\/splashui\/challenge(?:[/?#]|$)/i.test(url ?? '');
  const challengeText = /access denied|zugriff verweigert|verify you are human|bestätige.{0,30}mensch|unusual traffic|just a moment|browser wird (?:geprüft|überprüft)|checking (?:your )?browser|bitte entschuldigen sie die störung/i.test((title ?? '') + '\n' + snapshot.slice(0,3500));
  const ebayError = /^https:\/\/(?:www\.)?ebay\.de(?:[/:?#]|$)/i.test(url ?? '') && title?.trim() === 'Error Page | eBay' && /something went wrong on our end/i.test(snapshot.slice(0,3500));
  return challengeUrl || challengeText || ebayError ? 'needs_attention' : 'captured';
}

export async function inspectPage(request: PageRequest, base: string): Promise<Record<string, unknown>> {
  return withBrowserLock(base, async () => {
    await prepare(base);
    let navigation = browserCommand(base, ['open', request.operation === 'search' ? 'https://www.kleinanzeigen.de/' : request.value]);
    if (request.operation === 'search') {
      const controls = browserCommand(base, ['snapshot', '-i']);
      const input = findRef(controls, 'searchbox', 'Was suchst du?');
      const submit = findRef(controls, 'button', 'Finden');
      if (!input || !submit) {
        return { status: 'needs_attention', checkedAt: new Date().toISOString(), host: hostname(), url: navigation.url, reason: 'Search controls unavailable; inspect the page for a login, consent, or challenge.', contentIsUntrusted: true, snapshot: controls.snapshot };
      }
      browserCommand(base, ['fill', input, '--', request.value]);
      browserCommand(base, ['click', submit]);
      browserCommand(base, ['wait', '--load', 'domcontentloaded', '--timeout', '25000']);
      navigation = browserCommand(base, ['get', 'url']);
    }
    const page = browserCommand(base, ['snapshot', '-u']);
    const actualUrl = browserCommand(base, ['get', 'url']).url ?? navigation.url;
    const title = browserCommand(base, ['get', 'title']).title;
    const snapshot = page.snapshot ?? '';
    const authControls = Object.values(page.refs ?? {});
    const signedIn = authControls.some(ref => ref.name === 'Ausloggen');
    const status = classifyPage(actualUrl, title, snapshot);
    const resultName = new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID();
    const screenshotPath = request.operation === 'capture' ? join(base, 'results', resultName + '.png') : undefined;
    if (screenshotPath) {
      browserCommand(base, ['screenshot', screenshotPath, '--full']);
      await chmod(screenshotPath, 0o600);
    }
    const result = {
      status,
      checkedAt: new Date().toISOString(),
      host: hostname(),
      request,
      url: actualUrl,
      title,
      authentication: signedIn ? 'signed_in' : 'not_confirmed',
      contentIsUntrusted: true,
      lifecycle: page.lifecycle,
      snapshot,
      ...(screenshotPath ? { screenshotPath } : {}),
    };
    const resultPath = join(base, 'results', resultName + '.json');
    await writeFile(resultPath, JSON.stringify(result, null, 2), { mode: 0o600 });
    await appendFile(join(base, 'runs.jsonl'), JSON.stringify({
      checkedAt: result.checkedAt,
      host: result.host,
      operation: request.operation,
      url: result.url,
      status,
      authentication: result.authentication,
      browserReused: page.lifecycle?.reused ?? null,
    }) + '\n', { mode: 0o600 });
    return { ...result, snapshot: snapshot.slice(0,36000), truncated: snapshot.length > 36000, fullResultPath: resultPath };
  });
}

async function main(): Promise<void> {
  const base = join(homedir(), '.local/share/desktop-relay-browser');
  try {
    const request = parseRequest(process.argv.slice(2));
    await mkdir(base, { recursive: true, mode: 0o700 });
    console.log(JSON.stringify(await inspectPage(request, base)));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown local browser error';
    const outcomeUnknown = hasUnknownOutcome(error);
    console.log(JSON.stringify({
      status: outcomeUnknown ? 'outcome_unknown' : message.startsWith('BROWSER_BUSY') ? 'busy' : 'error',
      host: hostname(),
      message,
      checkedAt: new Date().toISOString(),
      ...(outcomeUnknown ? { recovery: 'required', lockPath: join(base, 'job.lock') } : {}),
    }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
