import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyPage, createOutcomeUnknownError, parseBrowserReply, parseRequest, withBrowserLock } from '../scripts/local-browser.ts';

test('overlapping jobs cannot enter or remove the current owner lock', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-browser-overlap-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let overlapEntered = false;
  const first = withBrowserLock(directory, async () => {
    entered.resolve();
    await release.promise;
    return 'first result';
  });
  await entered.promise;
  try {
    const ownerBefore = await readFile(join(directory, 'job.lock/owner.json'), 'utf8');
    await assert.rejects(withBrowserLock(directory, async () => {
      overlapEntered = true;
    }), /BROWSER_BUSY/);
    assert.equal(overlapEntered, false);
    assert.equal(await readFile(join(directory, 'job.lock/owner.json'), 'utf8'), ownerBefore);
  } finally {
    release.resolve();
    assert.equal(await first, 'first result');
  }
  assert.equal(await withBrowserLock(directory, async () => 'next result'), 'next result');
});

test('operation failures release the lock and preserve the original error', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-browser-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const failure = new Error('simulated browser failure');
  await assert.rejects(withBrowserLock(directory, async () => {
    throw failure;
  }), (error) => error === failure);
  assert.equal(await withBrowserLock(directory, async () => 'recovered'), 'recovered');
});

test('an uncertain command outcome retains the lock and refuses later jobs until recovery', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-browser-uncertain-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const failure = createOutcomeUnknownError('open');
  await assert.rejects(withBrowserLock(directory, async () => {
    throw failure;
  }), (error) => error === failure);
  const ownerBefore = await readFile(join(directory, 'job.lock/owner.json'), 'utf8');
  const recovery = JSON.parse(await readFile(join(directory, 'job.lock/recovery.json'), 'utf8'));
  assert.equal(recovery.status, 'outcome_unknown');
  assert.equal(recovery.recovery, 'required');
  let nextJobEntered = false;
  await assert.rejects(withBrowserLock(directory, async () => {
    nextJobEntered = true;
  }), /BROWSER_OUTCOME_UNKNOWN/);
  assert.equal(nextJobEntered, false);
  assert.equal(await readFile(join(directory, 'job.lock/owner.json'), 'utf8'), ownerBefore);
});

test('a completed JSON command rejection releases the profile for the next job', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-browser-rejected-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(withBrowserLock(directory, async () => parseBrowserReply(
    JSON.stringify({ success: false, error: 'Element was not found' }), 'click', 1,
  )), /BROWSER_COMMAND_REJECTED/);
  assert.equal(await withBrowserLock(directory, async () => 'available'), 'available');
});

test('protocol loss and timeout replies remain uncertain while valid completed output is accepted', () => {
  assert.deepEqual(parseBrowserReply(JSON.stringify({ success: true, data: { url: 'https://example.com/' } }), 'open'), {
    url: 'https://example.com/',
  });
  assert.throws(() => parseBrowserReply('{"success":', 'open'), /BROWSER_OUTCOME_UNKNOWN/);
  assert.throws(() => parseBrowserReply(JSON.stringify({ success: false, error: 'Timed out waiting for daemon response' }), 'open', 1), /BROWSER_OUTCOME_UNKNOWN/);
  assert.throws(() => parseBrowserReply(JSON.stringify({ success: true, data: {} }), 'open', 1), /BROWSER_OUTCOME_UNKNOWN/);
});

test('inspection and capture accept normalized HTTPS URLs and preserve literal search data', () => {
  assert.deepEqual(parseRequest(['inspect', 'https://www.kleinanzeigen.de/s-test?k=hello%20world']), {
    operation: 'inspect',
    value: 'https://www.kleinanzeigen.de/s-test?k=hello%20world',
  });
  assert.deepEqual(parseRequest(['capture', 'https://EXAMPLE.COM']), {
    operation: 'capture', value: 'https://example.com/',
  });
  const query = 'iPhone 17 Pro Max; $(echo never-execute) `literal` & more';
  assert.deepEqual(parseRequest(['search', query]), { operation: 'search', value: query });
  assert.deepEqual(parseRequest(['search', '--json']), { operation: 'search', value: '--json' });
});

test('inspection and capture reject unsafe schemes, credentials and invalid command shapes', () => {
  for (const operation of ['inspect', 'capture']) {
    for (const url of [
      'http://example.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hello',
      'https://user:password@example.com/',
      'https://user@example.com/',
      'not a URL',
      '--provider=browserbase',
    ]) {
      assert.throws(() => parseRequest([operation, url]), undefined, url);
    }
  }
  for (const args of [[], ['inspect'], ['capture'], ['search'], ['open', 'https://example.com/'], ['inspect', 'https://example.com/', '--provider=remote']]) {
    assert.throws(() => parseRequest(args));
  }
  assert.throws(() => parseRequest(['search', 'x'.repeat(201)]), /200 characters/);
  assert.equal(parseRequest(['search', 'x'.repeat(200)]).value.length, 200);
});

test('the observed eBay browser-check interstitial is not classified as listing evidence', () => {
  const title = 'Bitte entschuldigen Sie die Störung...';
  const snapshot = 'Ihr Browser wird geprüft, bevor Sie auf eBay zugreifen können.\nSie werden von Ihrem Browser gleich zum gewünschten Inhalt weitergeleitet. Bitte warten...';
  assert.equal(classifyPage('https://www.ebay.de/splashui/challenge?redirect=listing', '', ''), 'needs_attention');
  assert.equal(classifyPage('https://www.ebay.de/itm/123', title, snapshot), 'needs_attention');
  assert.equal(classifyPage('https://www.ebay.de/itm/123', 'iPhone 17 Pro Max', 'Artikelbeschreibung und Fotos'), 'captured');
});

test('native outcome_unknown replies preserve the lock for EAGAIN and EOF responses', async (t) => {
  const suffix = ' (the command reached the daemon but no response came back; it may or may not have run, so it was not retried)';
  for (const diagnostic of [
    'Failed to read: Resource temporarily unavailable (os error 35)',
    'Invalid response: EOF while parsing a value at line 1 column 0',
  ]) {
    const directory = await mkdtemp(join(tmpdir(), 'relay-browser-native-uncertain-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = JSON.stringify({ success: false, data: null, code: 'outcome_unknown', error: diagnostic + suffix });
    await assert.rejects(withBrowserLock(directory, async () => parseBrowserReply(output, 'click', 1)), /BROWSER_OUTCOME_UNKNOWN/);
    const recovery = JSON.parse(await readFile(join(directory, 'job.lock/recovery.json'), 'utf8'));
    assert.equal(recovery.status, 'outcome_unknown');
    assert.equal(recovery.recovery, 'required');
    let nextJobEntered = false;
    await assert.rejects(withBrowserLock(directory, async () => {
      nextJobEntered = true;
    }), /BROWSER_OUTCOME_UNKNOWN/);
    assert.equal(nextJobEntered, false);
  }
});

test('the observed eBay error page requires attention without treating matching prose elsewhere as an error', () => {
  const snapshot = 'SORRY\nSomething went wrong on our end\nPlease go back and try again.';
  assert.equal(classifyPage('https://www.ebay.de/itm/123', 'Error Page | eBay', snapshot), 'needs_attention');
  assert.equal(classifyPage('https://www.ebay.de/itm/123', 'iPhone 17 Pro Max', snapshot), 'captured');
  assert.equal(classifyPage('https://example.com/', 'Error Page | eBay', snapshot), 'captured');
});

test('completed native wait deadlines fail the job without blocking the next job', async (t) => {
  for (const diagnostic of [
    'Wait timed out after 150ms',
    "Timed out after 25000ms waiting for load state 'domcontentloaded'",
    "Timed out after 150ms waiting for load state 'load'",
    "Timed out after 150ms waiting for load state 'networkidle'",
  ]) {
    const directory = await mkdtemp(join(tmpdir(), 'relay-browser-wait-deadline-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = JSON.stringify({ success: false, data: null, error: diagnostic });
    await assert.rejects(withBrowserLock(directory, async () => parseBrowserReply(output, 'wait', 1)), {
      code: 'BROWSER_WAIT_TIMEOUT',
      message: 'BROWSER_WAIT_TIMEOUT: ' + diagnostic,
    });
    await assert.rejects(readFile(join(directory, 'job.lock/recovery.json')), { code: 'ENOENT' });
    assert.equal(await withBrowserLock(directory, async () => 'next check completed'), 'next check completed');
  }
});

test('ambiguous waits and non-wait timeouts still fence every later browser job', async (t) => {
  const waitReply = { success: false, data: null, error: 'Wait timed out after 150ms' };
  const cases = [
    { operation: 'click', exitCode: 1, reply: waitReply },
    { operation: 'open', exitCode: 1, reply: waitReply },
    { operation: 'wait', exitCode: 0, reply: waitReply },
    { operation: 'wait', exitCode: 2, reply: waitReply },
    { operation: 'wait', exitCode: 1, reply: { ...waitReply, code: 'outcome_unknown' } },
    { operation: 'wait', exitCode: 1, reply: { ...waitReply, code: 'unexpected_native_code' } },
    { operation: 'wait', exitCode: 1, reply: { ...waitReply, data: {} } },
    { operation: 'wait', exitCode: 1, reply: { ...waitReply, error: 'Wait timed out after 150ms; connection reset' } },
    { operation: 'wait', exitCode: 1, reply: { ...waitReply, error: 'Timed out waiting for daemon response' } },
    { operation: 'wait', exitCode: 1, reply: { ...waitReply, error: "Timed out after 150ms waiting for load state 'domcontentloaded'; socket closed" } },
  ];
  for (const { operation, exitCode, reply } of cases) {
    const directory = await mkdtemp(join(tmpdir(), 'relay-browser-wait-uncertain-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await assert.rejects(withBrowserLock(directory, async () => parseBrowserReply(
      JSON.stringify(reply), operation, exitCode,
    )), /BROWSER_OUTCOME_UNKNOWN/);
    const recovery = JSON.parse(await readFile(join(directory, 'job.lock/recovery.json'), 'utf8'));
    assert.equal(recovery.status, 'outcome_unknown');
    let entered = false;
    await assert.rejects(withBrowserLock(directory, async () => { entered = true; }), /BROWSER_OUTCOME_UNKNOWN/);
    assert.equal(entered, false);
  }
});

test('a completed helper never removes a replacement owner claim', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-browser-owner-change-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ownerPath = join(directory, 'job.lock/owner.json');
  const replacement = JSON.stringify({ owner: 'another-job', token: 'replacement-claim' });
  assert.equal(await withBrowserLock(directory, async () => {
    const owner = JSON.parse(await readFile(ownerPath, 'utf8'));
    assert.equal(owner.owner, 'local-browser-helper');
    assert.equal(typeof owner.token, 'string');
    assert.ok(owner.token.length > 0);
    await writeFile(ownerPath, replacement);
    return 'finished';
  }), 'finished');
  assert.equal(await readFile(ownerPath, 'utf8'), replacement);
  await assert.rejects(withBrowserLock(directory, async () => 'must not enter'), /BROWSER_BUSY/);
});

test('an uncertain helper never writes recovery into a replacement owner claim', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-browser-recovery-owner-change-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ownerPath = join(directory, 'job.lock/owner.json');
  const replacement = JSON.stringify({ owner: 'another-job', token: 'replacement-claim' });
  await assert.rejects(withBrowserLock(directory, async () => {
    await writeFile(ownerPath, replacement);
    throw createOutcomeUnknownError('wait');
  }), /BROWSER_OUTCOME_UNKNOWN/);
  assert.equal(await readFile(ownerPath, 'utf8'), replacement);
  await assert.rejects(readFile(join(directory, 'job.lock/recovery.json')), { code: 'ENOENT' });
});
