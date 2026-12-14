import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID = new RegExp('^' + UUID_PATTERN + '$');
export const JOB_RECORD_NAME = new RegExp('^(' + UUID_PATTERN + ')\\.json$');
const TEMPORARY_NAME = new RegExp('^' + UUID_PATTERN + '\\.json\\.' + UUID_PATTERN + '\\.tmp$');
const LOG_NAME = new RegExp('^(' + UUID_PATTERN + ')\\.log$');

interface Owner {
  version: 1;
  pid: number;
  host: string;
  token: string;
}

interface OwnedDirectory {
  path: string;
  identity: { dev: number; ino: number };
  owner: Owner;
  bytes: string;
}

export interface JobStoreLease {
  assertOwned(): void;
  release(): boolean;
}

export type ProcessState = 'alive' | 'dead' | 'unknown';

function storeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function sameFile(filename: string, expected: { dev: number; ino: number }): boolean {
  try {
    const actual = fs.lstatSync(filename);
    return actual.dev === expected.dev && actual.ino === expected.ino;
  } catch { return false; }
}

function processState(pid: number): ProcessState {
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'; }
}

function readOwner(directory: string): OwnedDirectory {
  const identity = fs.lstatSync(directory);
  const filename = path.join(directory, 'owner.json');
  const ownerFile = fs.lstatSync(filename);
  if (!identity.isDirectory() || !ownerFile.isFile() || ownerFile.size > 4096) throw new Error('Unrecognized writer claim');
  const bytes = fs.readFileSync(filename, 'utf8');
  const owner = JSON.parse(bytes) as Owner;
  if (owner.version !== 1 || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid > 2147483647
    || typeof owner.host !== 'string' || !owner.host || owner.host.length > 255 || !UUID.test(owner.token)) {
    throw new Error('Invalid writer claim');
  }
  return { path: directory, identity, owner, bytes };
}

function claimDirectory(directory: string, owner: Owner): OwnedDirectory {
  fs.mkdirSync(directory, { mode: 0o700 });
  const identity = fs.lstatSync(directory);
  const filename = path.join(directory, 'owner.json');
  const bytes = JSON.stringify(owner);
  let descriptor: number | undefined;
  let ownerIdentity: fs.Stats | undefined;
  try {
    descriptor = fs.openSync(filename, 'wx', 0o600);
    ownerIdentity = fs.fstatSync(descriptor);
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    return { path: directory, identity, owner, bytes };
  } catch (error) {
    try { if (descriptor !== undefined) fs.closeSync(descriptor); }
    finally {
      if (sameFile(directory, identity)) {
        if (ownerIdentity && sameFile(filename, ownerIdentity)) fs.unlinkSync(filename);
        if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
      }
    }
    throw error;
  }
}

function matchesClaim(claim: OwnedDirectory): boolean {
  try {
    return sameFile(claim.path, claim.identity) && readOwner(claim.path).bytes === claim.bytes;
  } catch { return false; }
}

function removeClaim(claim: OwnedDirectory): boolean {
  if (!matchesClaim(claim)) return false;
  const entries = fs.readdirSync(claim.path);
  if (entries.length !== 1 || entries[0] !== 'owner.json') return false;
  fs.unlinkSync(path.join(claim.path, 'owner.json'));
  fs.rmdirSync(claim.path);
  return true;
}

export function acquireJobStoreLease(directory: string, probe: (pid: number) => ProcessState = processState): JobStoreLease {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const owner: Owner = { version: 1, pid: process.pid, host: os.hostname(), token: crypto.randomUUID() };
  const writerPath = path.join(directory, '.writer-lock');
  let gate: OwnedDirectory;
  try { gate = claimDirectory(path.join(directory, '.writer-claim'), owner); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw storeError('store_locked', 'Managed job store acquisition is in progress or uncertain; reconcile the acquisition guard before retrying');
    }
    throw error;
  }

  let writer: OwnedDirectory | undefined;
  try {
    if (fs.existsSync(writerPath)) {
      let previous: OwnedDirectory;
      try { previous = readOwner(writerPath); }
      catch { throw storeError('store_locked', 'Managed job store writer ownership is uncertain; preserve the claim for reconciliation'); }
      const state = previous.owner.host === owner.host ? probe(previous.owner.pid) : 'unknown';
      if (state !== 'dead') {
        throw storeError('store_locked', state === 'alive' ? 'Managed job store already has a live writer'
          : 'Managed job store writer ownership is uncertain; preserve the claim for reconciliation');
      }
      if (!removeClaim(previous)) throw storeError('store_locked', 'Managed job store claim changed during recovery');
    }
    writer = claimDirectory(writerPath, owner);
    fs.chmodSync(directory, 0o700);
  } catch (error) {
    if (writer) removeClaim(writer);
    throw error;
  } finally {
    if (!removeClaim(gate)) {
      if (writer) removeClaim(writer);
      throw storeError('store_locked', 'Managed job store acquisition guard changed; ownership was not established');
    }
  }

  const claim = writer!;
  let releaseResult: boolean | undefined;
  return {
    assertOwned() {
      if (releaseResult !== undefined || !matchesClaim(claim)) throw storeError('store_ownership_lost', 'Managed job store writer ownership was lost');
    },
    release() {
      if (releaseResult !== undefined) return releaseResult;
      releaseResult = removeClaim(claim);
      return releaseResult;
    },
  };
}

export function writeJobRecord(directory: string, record: { jobId: string }, lease: JobStoreLease): void {
  if (!UUID.test(record.jobId)) throw new Error('Invalid managed job record ID');
  lease.assertOwned();
  const filename = path.join(directory, record.jobId + '.json');
  const temporary = filename + '.' + crypto.randomUUID() + '.tmp';
  let descriptor: number | undefined;
  let created = false;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    fs.writeFileSync(descriptor, JSON.stringify(record));
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    lease.assertOwned();
    fs.renameSync(temporary, filename);
    if (process.platform !== 'win32') {
      const parent = fs.openSync(directory, 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  } finally {
    try { if (descriptor !== undefined) fs.closeSync(descriptor); }
    finally {
      if (created) {
        lease.assertOwned();
        try { fs.unlinkSync(temporary); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    }
  }
}

export function cleanupJobArtifacts(directory: string, recordIds: Set<string>, lease: JobStoreLease): { temporaryFiles: number; orphanLogs: number; bytes: number } {
  lease.assertOwned();
  const result = { temporaryFiles: 0, orphanLogs: 0, bytes: 0 };
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const log = LOG_NAME.exec(entry.name);
    const temporary = TEMPORARY_NAME.test(entry.name);
    if (!entry.isFile() || (!temporary && (!log || recordIds.has(log[1])))) continue;
    lease.assertOwned();
    const filename = path.join(directory, entry.name);
    const file = fs.lstatSync(filename);
    if (!file.isFile()) continue;
    fs.unlinkSync(filename);
    result.bytes += file.size;
    if (temporary) result.temporaryFiles++;
    else result.orphanLogs++;
  }
  return result;
}
