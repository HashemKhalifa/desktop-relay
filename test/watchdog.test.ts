import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';

// Runs the real script against real HTTP listeners; only launchctl is replaced, by a
// recorder. Reports which services the watchdog restarted.
async function watchdog(t: TestContext, options: { local: number | 'down'; public?: number; token?: string; runs?: number }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-watchdog-'));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const config = path.join(home, '.config/desktop-relay');
  const bin = path.join(home, 'bin');
  for (const d of [config, bin, path.join(home, 'Library/Logs/desktop-relay')]) fs.mkdirSync(d, { recursive: true });
  const calls = path.join(home, 'calls');
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const listen = async (status: number) => {
    const server = http.createServer((req, res) => res.writeHead(status === 200 && req.headers.authorization !== `Bearer ${options.token}` ? 404 : status).end()).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return (server.address() as { port: number }).port;
  };
  const listenPort = await listen(options.local === 'down' ? 500 : options.local);
  const publicPort = await listen(options.public ?? 404);
  fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({ listenPort: options.local === 'down' ? 1 : listenPort, publicBaseUrl: `http://127.0.0.1:${publicPort}`, edge: { kind: 'cloudflare' } }));
  // The public URL is probed once every 15 runs.
  for (let i = 0; i < (options.runs ?? 15); i++) {
    await promisify(execFile)('bash', [path.resolve('scripts/watchdog.sh')], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, ...(options.token ? { DR_HEALTH_TOKEN: options.token } : {}) } });
  }
  const restarts = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => /desktop-relay\.(\w+)$/.exec(line)?.[1]) : [];
  return restarts;
}

test('watchdog leaves a healthy relay alone, with or without a health token', async (t) => {
  assert.deepEqual(await watchdog(t, { local: 404, public: 404 }), []);
  assert.deepEqual(await watchdog(t, { local: 200, public: 200, token: 'secret' }), []);
});

test('watchdog restarts the daemon when it stops answering', async (t) => {
  assert.deepEqual(await watchdog(t, { local: 'down', runs: 1 }), ['daemon']);
});

test('watchdog restarts the daemon when a configured health token stops working', async (t) => {
  assert.deepEqual(await watchdog(t, { local: 404, token: 'secret', runs: 1 }), ['daemon']);
});

test('watchdog restarts the tunnel when Cloudflare reports it disconnected', async (t) => {
  assert.deepEqual(await watchdog(t, { local: 404, public: 530 }), ['tunnel']);
});

test('watchdog gives up after four tunnel restarts in an hour', async (t) => {
  assert.deepEqual(await watchdog(t, { local: 404, public: 530, runs: 15 * 6 }), ['tunnel', 'tunnel', 'tunnel', 'tunnel']);
});

test('watchdog does not restart the tunnel when the provider is rate limiting', async (t) => {
  assert.deepEqual(await watchdog(t, { local: 404, public: 429 }), []);
});
