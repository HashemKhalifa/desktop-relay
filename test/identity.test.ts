import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
import { loadRelayDevice, parseDeviceName, readRelayBuild, relayStatus } from '../src/identity.ts';

const run = promisify(execFile);

function temporaryDirectory(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-identity-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('device identity persists privately across restarts and display-name changes', t => {
  const directory = temporaryDirectory(t);
  const initial = loadRelayDevice(directory);
  assert.equal(initial.displayName, 'Desktop Relay');
  assert.match(initial.deviceId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(loadRelayDevice(directory), initial);
  assert.deepEqual(loadRelayDevice(directory, ' Build station '), { ...initial, displayName: 'Build station' });
  const file = path.join(directory, 'device.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, deviceId: initial.deviceId });
  assert.notEqual(loadRelayDevice(path.join(directory, 'another-installation')).deviceId, initial.deviceId);
});

test('simultaneous initializations publish one complete identity without leftover temporary files', async t => {
  const directory = temporaryDirectory(t);
  const script = 'const {loadRelayDevice}=await import(process.argv[1]); process.stdout.write(JSON.stringify(loadRelayDevice(process.argv[2])));';
  const calls = await Promise.all(Array.from({ length: 8 }, () => run(process.execPath, ['--input-type=module', '-e', script, new URL('../src/identity.ts', import.meta.url).href, directory])));
  const devices = calls.map(call => JSON.parse(call.stdout));
  assert.equal(new Set(devices.map(device => device.deviceId)).size, 1);
  assert.deepEqual(fs.readdirSync(directory), ['device.json']);
});

test('invalid or unsafe identity files are preserved and rejected rather than silently replaced', t => {
  const directory = temporaryDirectory(t);
  const file = path.join(directory, 'device.json');
  fs.writeFileSync(file, '{broken', { mode: 0o600 });
  assert.throws(() => loadRelayDevice(directory), /invalid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  fs.writeFileSync(file, JSON.stringify({ version: 1, deviceId: 'not-an-identifier' }));
  assert.throws(() => loadRelayDevice(directory), /invalid identity/);
  fs.unlinkSync(file);
  const device = loadRelayDevice(directory);
  fs.chmodSync(file, 0o644);
  assert.throws(() => loadRelayDevice(directory), /permissions 0600/);
  fs.chmodSync(file, 0o600);
  assert.deepEqual(loadRelayDevice(directory), device);
  const other = path.join(directory, 'elsewhere.json');
  fs.renameSync(file, other);
  fs.symlinkSync(other, file);
  assert.throws(() => loadRelayDevice(directory));
  assert.equal(JSON.parse(fs.readFileSync(other, 'utf8')).deviceId, device.deviceId);
});

test('device names are configurable values with a neutral default and bounded single-line input', () => {
  assert.equal(parseDeviceName(undefined), 'Desktop Relay');
  assert.equal(parseDeviceName('  Atelier  '), 'Atelier');
  assert.equal(parseDeviceName('Werkstatt — 2'), 'Werkstatt — 2');
  for (const value of [null, 42, {}, '', ' ', 'x'.repeat(81), 'build\nstation', '\tstation', 'station\u202e']) {
    assert.throws(() => parseDeviceName(value), /config.deviceName/);
  }
  assert.throws(() => loadRelayDevice('relative'), /absolute/);
});

test('build identity belongs to this checkout and records tracked state at the time it is read', t => {
  const directory = temporaryDirectory(t);
  assert.deepEqual(readRelayBuild(directory), { revision: null, dirty: null });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Relay test', '-c', 'user.email=relay-test@example.invalid', ...args], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet');
  fs.writeFileSync(path.join(directory, 'source.txt'), 'original\n');
  git('add', 'source.txt');
  git('commit', '--quiet', '-m', 'fixture');
  const original = readRelayBuild(directory);
  assert.deepEqual(original, { revision: git('rev-parse', 'HEAD'), dirty: false });
  fs.mkdirSync(path.join(directory, 'nested'));
  assert.deepEqual(readRelayBuild(path.join(directory, 'nested')), { revision: null, dirty: null });
  fs.writeFileSync(path.join(directory, 'source.txt'), 'modified\n');
  assert.deepEqual(readRelayBuild(directory), { revision: original.revision, dirty: true });
  assert.equal(original.dirty, false);
});

test('status explicitly scopes its count to one relay and does not infer a client fleet', t => {
  const device = loadRelayDevice(temporaryDirectory(t), 'Station');
  const instance = { device, version: 'test', build: { revision: null, dirty: null }, startedAt: '2026-01-01T00:00:00.000Z', internalNote: 'must not be exposed' };
  const status = relayStatus(instance, { upstream: 'running', generation: 1, sessions: 7, activePosts: 2, pid: 123 }, ['read_file', 'get_relay_status', 'read_file']);
  assert.equal(status.scope, 'this-relay');
  assert.equal(status.reportedDeviceCount, 1);
  assert.equal(status.sessions, 7);
  assert.deepEqual(status.capabilities.tools, ['get_relay_status', 'read_file']);
  assert.equal(status.device.deviceId, device.deviceId);
  assert.equal('hostname' in status, false);
  assert.equal('internalNote' in status, false);
  assert.equal('connectedMachineCount' in status, false);
});
