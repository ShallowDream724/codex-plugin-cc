import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { acquireOwnedLock, ensureDirectory, ownerDirectory, readJson, writeJson } from './storage.mjs';

const REF = /^D[1-9][0-9]{0,15}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 51;
const READ_BATCH = 16;
const ALLOCATION_TIMEOUT_MS = 5000;
const digest = value => createHash('sha256').update(value).digest('hex');
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const identity = (owner, threadId, requestId) => digest(JSON.stringify([owner, threadId, requestId]));
const summary = message => message.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  .replace(/^(.{159})..+$/u, (_, prefix) => `${prefix.trimEnd()}…`);

export function delegationThreadLabel(value) {
  if (typeof value !== 'string') return undefined;
  const label = value.replace(/[\s\p{Cc}\p{Cf}\[\]·<>`\\]+/gu, ' ').trim();
  return label.replace(/^(.{47})..+$/u, (_, prefix) => `${prefix.trimEnd()}…`) || undefined;
}

const view = record => ({ ref: record.ref, summary: record.summary, created_at_ms: record.created_at_ms });
const missingDelegation = () => Object.assign(new Error('No accepted Claude delegation matches this reference on this Codex thread.'), { code: 'delegation_not_found' });

function ordinal(ref) {
  if (typeof ref !== 'string' || !REF.test(ref)) return null;
  const value = Number(ref.slice(1));
  return Number.isSafeInteger(value) && ref === `D${value}` ? value : null;
}

function validRecord(record, threadId, ref) {
  return record?.version === 1 && record.threadId === threadId && record.ref === ref &&
    validId(record.owner) && validId(record.requestId) && Number.isSafeInteger(record.created_at_ms) &&
    record.created_at_ms >= 0 && typeof record.summary === 'string' && /^.{0,160}$/u.test(record.summary) &&
    typeof record.messageHash === 'string' && DIGEST.test(record.messageHash) &&
    record.identity === identity(record.owner, threadId, record.requestId);
}

async function entries(path) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function isDirectory(path) {
  try { return (await lstat(path)).isDirectory(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** Keep the first complete acceptance if the same action is accepted concurrently. */
async function publishAccepted(parent, record) {
  await ensureDirectory(parent);
  const candidate = await mkdtemp(join(parent, '.accept-'));
  const file = join(candidate, 'record.json');
  const slot = join(parent, record.ref);
  try {
    await writeJson(file, record);
    try { await rename(candidate, slot); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) || !await isDirectory(slot)) throw error;
    }
  } finally {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(candidate).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function prepareLock(thread) {
  await ensureDirectory(thread);
  const deadline = performance.now() + ALLOCATION_TIMEOUT_MS;
  do {
    const lock = await acquireOwnedLock(join(thread, 'prepare-lock'));
    if (lock) return lock;
    await sleep(25);
  } while (performance.now() < deadline);
  throw new Error('Could not reserve a Claude delegation reference. Retry this action.');
}

export class DelegationStore {
  constructor({ owner, base } = {}) {
    this.root = join(dirname(ownerDirectory(owner, base)), 'delegations');
    this.owner = owner;
  }

  #threadDirectory(threadId) {
    if (!validId(threadId)) throw new Error('A valid Codex thread id is required.');
    return join(this.root, digest(JSON.stringify(threadId)));
  }

  async #readAccepted(thread, threadId, ref) {
    let record;
    try { record = await readJson(join(thread, 'accepted', ref, 'record.json'), null); }
    catch (error) { if (error instanceof SyntaxError) return null; throw error; }
    return validRecord(record, threadId, ref) ? record : null;
  }

  async #readAllocations(thread, threadId) {
    const state = await readJson(join(thread, 'prepared.json'), { version: 1, threadId, records: [] });
    if (state?.version !== 1 || state.threadId !== threadId || !Array.isArray(state.records)) {
      throw new Error('Invalid Claude delegation allocations.');
    }
    return state;
  }

  async prepare({ threadId, requestId, message, threadName }) {
    const thread = this.#threadDirectory(threadId);
    if (!validId(requestId) || typeof message !== 'string' || !message.trim()) {
      throw new Error('A valid action request id and task message are required.');
    }
    const hash = identity(this.owner, threadId, requestId);
    const messageHash = digest(JSON.stringify(message));
    const lock = await prepareLock(thread);
    try {
      const state = await this.#readAllocations(thread, threadId);
      const index = state.records.findIndex(record => record?.identity === hash);
      if (index >= 0) {
        const record = state.records[index];
        if (!validRecord(record, threadId, `D${index + 1}`) || record.owner !== this.owner || record.requestId !== requestId) {
          throw new Error('Could not reserve the Claude delegation reference.');
        }
        if (record.messageHash !== messageHash) throw new Error('This action request id already identifies a different Claude delegation message.');
        return view(record);
      }
      const threadLabel = delegationThreadLabel(threadName);
      const record = {
        ref: `D${state.records.length + 1}`,
        version: 1, owner: this.owner, threadId, requestId, identity: hash, messageHash,
        summary: summary(message), created_at_ms: Date.now(),
        ...(threadLabel ? { threadLabel } : {}),
      };
      // Commit the action identity and its ordinal in one publication.
      state.records.push(record);
      await writeJson(join(thread, 'prepared.json'), state);
      return view(record);
    } finally {
      await lock.release();
    }
  }

  async accept({ threadId, ref }) {
    const thread = this.#threadDirectory(threadId);
    const sequence = ordinal(ref);
    if (!sequence) throw missingDelegation();
    const state = await this.#readAllocations(thread, threadId);
    const prepared = state.records[sequence - 1];
    if (!validRecord(prepared, threadId, ref) || prepared.owner !== this.owner) throw missingDelegation();
    await publishAccepted(join(thread, 'accepted'), prepared);
    const accepted = await this.#readAccepted(thread, threadId, ref);
    if (!isDeepStrictEqual(accepted, prepared)) throw missingDelegation();
    return view(prepared);
  }

  async resolve(threadId, ref) {
    const thread = this.#threadDirectory(threadId);
    if (!ordinal(ref)) throw missingDelegation();
    const record = await this.#readAccepted(thread, threadId, ref);
    if (!record) throw missingDelegation();
    return { owner: record.owner, ...view(record), ...(record.threadLabel ? { threadLabel: record.threadLabel } : {}) };
  }

  async list(threadId, { limit = PAGE_SIZE, before } = {}) {
    const thread = this.#threadDirectory(threadId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new Error(`Delegation list limit must be between 1 and ${MAX_PAGE_SIZE}.`);
    const cursor = before === undefined ? null : ordinal((await this.resolve(threadId, before)).ref);
    const sequences = (await entries(join(thread, 'accepted')))
      .filter(entry => entry.isDirectory()).map(entry => ordinal(entry.name))
      .filter(sequence => sequence && (!cursor || sequence < cursor)).sort((a, b) => b - a);
    const page = [];
    for (let offset = 0; offset < sequences.length && page.length < limit;) {
      const end = offset + Math.min(READ_BATCH, limit - page.length);
      const records = await Promise.all(sequences.slice(offset, end).map(sequence => this.#readAccepted(thread, threadId, `D${sequence}`)));
      page.push(...records.filter(Boolean));
      offset = end;
    }
    return page.map(view);
  }
}
