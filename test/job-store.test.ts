import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { acquireJobStoreLease, cleanupJobArtifacts, writeJobRecord, type ProcessState } from '../src/job-store.ts';

function directory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relay-job-store-test-'));
}

function seedClaim(store: string, fields: Record<string, unknown> = {}, name = '.writer-lock'): string {
  const claim = path.join(store, name);
  fs.mkdirSync(claim);
  fs.writeFileSync(path.join(claim, 'owner.json'), JSON.stringify({
    version: 1, pid: process.pid, host: os.hostname(), token: crypto.randomUUID(), ...fields,
  }));
  return claim;
}

test('a live writer excludes another owner and only its exact claim is released', () => {
  const store = directory();
  const first = acquireJobStoreLease(store);
  try {
    assert.throws(() => acquireJobStoreLease(store), /live writer/);
    first.assertOwned();
    assert.equal(first.release(), true);
    assert.equal(first.release(), true);
    const second = acquireJobStoreLease(store);
    assert.equal(first.release(), true);
    second.assertOwned();
    const ownerPath = path.join(store, '.writer-lock', 'owner.json');
    const changed = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    changed.token = crypto.randomUUID();
    fs.writeFileSync(ownerPath, JSON.stringify(changed));
    assert.throws(() => second.assertOwned(), /ownership was lost/);
    assert.equal(second.release(), false);
    assert.equal(second.release(), false);
    assert.equal(fs.existsSync(ownerPath), true);
  } finally { fs.rmSync(store, { recursive: true, force: true }); }
});

test('same-host confirmed-dead claims recover; live, uncertain, foreign and incomplete claims remain', () => {
  const recoveredStore = directory();
  try {
    seedClaim(recoveredStore, { pid: 2147483647 });
    const recovered = acquireJobStoreLease(recoveredStore, pid => {
      assert.equal(pid, 2147483647);
      return 'dead';
    });
    recovered.assertOwned();
    assert.equal(recovered.release(), true);
  } finally { fs.rmSync(recoveredStore, { recursive: true, force: true }); }

  const cases: { name: string; probe: ProcessState; change?: (claim: string) => void; host?: string }[] = [
    { name: 'live', probe: 'alive' },
    { name: 'uncertain', probe: 'unknown' },
    { name: 'foreign', probe: 'dead', host: 'different-host.invalid' },
    { name: 'malformed', probe: 'dead', change: claim => fs.writeFileSync(path.join(claim, 'owner.json'), '{}') },
    { name: 'incomplete', probe: 'dead', change: claim => fs.unlinkSync(path.join(claim, 'owner.json')) },
  ];
  for (const item of cases) {
    const store = directory();
    try {
      const claim = seedClaim(store, item.host ? { host: item.host } : {});
      item.change?.(claim);
      fs.utimesSync(claim, 0, 0);
      assert.throws(() => acquireJobStoreLease(store, () => item.probe), /live writer|uncertain/, item.name);
      assert.equal(fs.existsSync(claim), true);
      assert.equal(fs.existsSync(path.join(store, '.writer-claim')), false);
    } finally { fs.rmSync(store, { recursive: true, force: true }); }
  }

  const uncertainGateStore = directory();
  try {
    const gate = seedClaim(uncertainGateStore, { pid: 2147483647 }, '.writer-claim');
    assert.throws(() => acquireJobStoreLease(uncertainGateStore, () => 'dead'), /acquisition is in progress or uncertain/);
    assert.equal(fs.existsSync(gate), true);
    assert.equal(fs.existsSync(path.join(uncertainGateStore, '.writer-lock')), false);
  } finally { fs.rmSync(uncertainGateStore, { recursive: true, force: true }); }
});

function message(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    function onExit() { child.off('message', onMessage); reject(new Error('Lease fixture exited before replying')); }
    function onMessage(value: unknown) { child.off('exit', onExit); resolve(String(value)); }
    child.once('exit', onExit);
    child.once('message', onMessage);
  });
}

test('concurrent processes recovering one stale claim cannot replace the winning live writer', { timeout: 8000 }, async () => {
  const store = directory();
  seedClaim(store, { pid: 2147483647 });
  const moduleUrl = new URL('../src/job-store.ts', import.meta.url).href;
  const script = `
    import { acquireJobStoreLease } from ${JSON.stringify(moduleUrl)};
    let lease;
    process.on('message', command => {
      if (command === 'finish') { lease?.release(); process.exit(0); }
      if (command !== 'acquire') return;
      try {
        lease = acquireJobStoreLease(process.argv[1], pid => {
          if (pid === 2147483647) return 'dead';
          try { process.kill(pid, 0); return 'alive'; }
          catch (error) { return error.code === 'ESRCH' ? 'dead' : 'unknown'; }
        });
        process.send('acquired');
      } catch (error) { process.send(error.code); }
    });
    process.send('ready');
  `;
  const children = Array.from({ length: 2 }, () => spawn(process.execPath, ['--input-type=module', '-e', script, store], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  }));
  const exits = children.map(child => new Promise(resolve => child.once('exit', resolve)));
  try {
    assert.deepEqual(await Promise.all(children.map(message)), ['ready', 'ready']);
    const replies = children.map(message);
    for (const child of children) child.send('acquire');
    assert.deepEqual((await Promise.all(replies)).sort(), ['acquired', 'store_locked']);
    assert.throws(() => acquireJobStoreLease(store), /live writer/);
  } finally {
    for (const child of children) if (child.connected) child.send('finish');
    const deadline = setTimeout(() => { for (const child of children) child.kill('SIGKILL'); }, 1000);
    await Promise.all(exits);
    clearTimeout(deadline);
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('all record write failure stages clean temporary files', async t => {
  for (const operation of ['writeFileSync', 'fsyncSync', 'renameSync'] as const) {
    await t.test(operation, t => {
      const store = directory();
      const lease = acquireJobStoreLease(store);
      try {
        const fault = t.mock.method(fs, operation, () => { throw new Error('injected ' + operation); });
        assert.throws(() => writeJobRecord(store, { jobId: crypto.randomUUID() }, lease), /injected/);
        fault.mock.restore();
        assert.deepEqual(fs.readdirSync(store), ['.writer-lock']);
      } finally { t.mock.restoreAll(); lease.release(); fs.rmSync(store, { recursive: true, force: true }); }
    });
  }
});

test('artifact cleanup removes only recognized regular orphans under an owned lease', () => {
  const store = directory();
  const lease = acquireJobStoreLease(store);
  const retained = crypto.randomUUID();
  const orphan = crypto.randomUUID();
  const temporary = crypto.randomUUID() + '.json.' + crypto.randomUUID() + '.tmp';
  const linkName = crypto.randomUUID() + '.log';
  const directoryName = crypto.randomUUID() + '.json.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(path.join(store, retained + '.log'), 'kept');
    fs.writeFileSync(path.join(store, orphan + '.log'), 'old');
    fs.writeFileSync(path.join(store, temporary), 'partial');
    for (const name of ['notes.tmp', 'notes.json', 'cache.log']) fs.writeFileSync(path.join(store, name), 'unknown');
    fs.symlinkSync('cache.log', path.join(store, linkName));
    fs.mkdirSync(path.join(store, directoryName));
    assert.deepEqual(cleanupJobArtifacts(store, new Set([retained]), lease), { temporaryFiles: 1, orphanLogs: 1, bytes: 10 });
    for (const name of [retained + '.log', 'notes.tmp', 'notes.json', 'cache.log', linkName, directoryName]) {
      assert.equal(fs.existsSync(path.join(store, name)), true, name);
    }
    lease.release();
    fs.writeFileSync(path.join(store, orphan + '.log'), 'preserve');
    assert.throws(() => cleanupJobArtifacts(store, new Set(), lease), /ownership was lost/);
    assert.equal(fs.existsSync(path.join(store, orphan + '.log')), true);
  } finally { lease.release(); fs.rmSync(store, { recursive: true, force: true }); }
});
