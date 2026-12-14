import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export interface RelayDevice {
  deviceId: string;
  displayName: string;
}

export interface RelayBuild {
  revision: string | null;
  dirty: boolean | null;
}

export interface RelayInstance {
  device: RelayDevice;
  version: string;
  build: RelayBuild;
  startedAt: string;
}

export interface RelayActivity {
  upstream: string;
  generation: number;
  sessions: number;
  activePosts: number;
  pid: number;
}

export interface RelayStatus extends RelayInstance, RelayActivity {
  scope: 'this-relay';
  reportedDeviceCount: 1;
  capabilities: { tools: string[] };
}

const DEVICE_FILE = 'device.json';
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseDeviceName(value: unknown): string {
  if (value === undefined) return 'Desktop Relay';
  if (typeof value !== 'string') throw new Error('config.deviceName must be a string');
  const name = value.trim();
  if (!name || [...name].length > 80 || /[\p{Cc}\p{Cf}]/u.test(value)) {
    throw new Error('config.deviceName must contain 1 to 80 characters without control characters');
  }
  return name;
}

function readDeviceId(file: string): string {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 4096) {
      throw new Error('device.json must be a regular file with permissions 0600');
    }
    let value: unknown;
    try { value = JSON.parse(fs.readFileSync(descriptor, 'utf8')); }
    catch { throw new Error('device.json contains invalid JSON; preserve or deliberately replace its identity'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('device.json has an invalid identity');
    const record = value as Record<string, unknown>;
    if (record.version !== 1 || typeof record.deviceId !== 'string' || !DEVICE_ID.test(record.deviceId)) {
      throw new Error('device.json has an invalid identity');
    }
    return record.deviceId;
  } finally {
    fs.closeSync(descriptor);
  }
}

export function loadRelayDevice(directory: string, deviceName?: unknown): RelayDevice {
  if (!path.isAbsolute(directory)) throw new Error('device directory must be absolute');
  const displayName = parseDeviceName(deviceName);
  const file = path.join(directory, DEVICE_FILE);
  try { return { deviceId: readDeviceId(file), displayName }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = file + '.tmp-' + randomUUID();
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, JSON.stringify({ version: 1, deviceId: randomUUID() }) + '\n');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    // Publish a complete record without replacing another startup's identity.
    try { fs.linkSync(temporary, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
  return { deviceId: readDeviceId(file), displayName };
}

export function readRelayBuild(repositoryDirectory: string): RelayBuild {
  const unavailable: RelayBuild = { revision: null, dirty: null };
  try {
    const options = { cwd: repositoryDirectory, encoding: 'utf8' as const, timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } };
    const git = (args: string[]) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], options).trim();
    const gitRoot = git(['rev-parse', '--show-toplevel']);
    if (fs.realpathSync(gitRoot) !== fs.realpathSync(repositoryDirectory)) return unavailable;
    const revision = git(['rev-parse', '--verify', 'HEAD']);
    if (!/^[0-9a-f]{40,64}$/.test(revision)) return unavailable;
    return { revision, dirty: git(['status', '--porcelain=v1', '--untracked-files=no']) !== '' };
  } catch {
    return unavailable;
  }
}

export function relayStatus(instance: RelayInstance, activity: RelayActivity, tools: Iterable<string>): RelayStatus {
  return {
    device: { deviceId: instance.device.deviceId, displayName: instance.device.displayName },
    version: instance.version,
    build: { revision: instance.build.revision, dirty: instance.build.dirty },
    startedAt: instance.startedAt,
    upstream: activity.upstream,
    generation: activity.generation,
    sessions: activity.sessions,
    activePosts: activity.activePosts,
    pid: activity.pid,
    scope: 'this-relay',
    reportedDeviceCount: 1,
    capabilities: { tools: [...new Set(tools)].sort() },
  };
}
