import { createHash, randomUUID } from 'node:crypto';
import { opendir, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDirectory, readJson, writeJson } from './storage.mjs';

const terminalStates = new Set(['sent', 'not_delivered', 'unknown']);
const recordName = /^[a-f0-9]{64}\.json$/;
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const digest = value => createHash('sha256').update(value).digest('hex');
const filename = id => {
  if (!validId(id)) throw new Error('A valid Claude relay ID is required.');
  return `${digest(id)}.json`;
};

function relayJob({ id, threadId, ref, to, message, delivery, agentId, turnId, threadLabel }) {
  if (![id, threadId, ref, to, agentId, turnId].every(validId) || typeof message !== 'string' || !message.trim() ||
      !['steer', 'queue'].includes(delivery)) {
    throw new Error('Invalid Claude relay job.');
  }
  return { id, threadId, ref, to, message, delivery, agentId, turnId,
    ...(typeof threadLabel === 'string' && threadLabel.length <= 96 ? { threadLabel } : {}) };
}

function fingerprint({ id, threadId, ref, to, message, delivery, agentId, turnId }) {
  // The display label is a snapshot. Its presence does not change a queued message's identity.
  return digest(JSON.stringify([id, threadId, ref, to, message, delivery, agentId, turnId]));
}

function result(id, status, reason) {
  return { id, status, ...(reason === undefined ? {} : { reason }) };
}

function isRecord(entry) {
  return entry.isFile() && recordName.test(entry.name);
}

export async function hasQueuedClaudeRelays(directory) {
  let entries;
  try { entries = await opendir(join(directory, 'queued')); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  for await (const entry of entries) if (isRecord(entry)) return true;
  return false;
}

// Only the service holding the source owner's service lock opens the spool.
// A claim moves its file before returning the job to the Claude host. A dead
// service cannot tell whether a claimed job reached Claude, so it stays final.
export class ClaudeRelayStore {
  #queued = new Map();
  #dispatching = new Map();
  #waiters = new Map();
  #tail = Promise.resolve();
  #order = 0;

  constructor(directory) {
    this.queuedDirectory = join(directory, 'queued');
    this.dispatchingDirectory = join(directory, 'dispatching');
    this.outcomesDirectory = join(directory, 'outcomes');
  }

  static async open(directory) {
    const store = new ClaudeRelayStore(directory);
    await Promise.all([store.queuedDirectory, store.dispatchingDirectory, store.outcomesDirectory].map(ensureDirectory));
    const interrupted = await store.#readSpool(store.dispatchingDirectory);
    for (const record of interrupted) {
      const outcome = await store.#readOutcome(record.job.id);
      if (outcome && outcome.fingerprint !== record.fingerprint) throw new Error('Invalid Claude relay outcome.');
      if (!outcome) await store.#writeOutcome(record, 'unknown', 'Claude delivery was interrupted during dispatch.');
      await store.#removeDispatching(record.job.id);
    }
    const queued = await store.#readSpool(store.queuedDirectory);
    for (const record of queued.sort((a, b) => a.order - b.order)) {
      store.#queued.set(record.job.id, record);
      store.#order = record.order;
    }
    return store;
  }

  #serialize(operation) {
    const pending = this.#tail.then(operation);
    this.#tail = pending.catch(() => {});
    return pending;
  }

  async #readSpool(directory) {
    const records = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!isRecord(entry)) continue;
      const record = await readJson(join(directory, entry.name), null);
      if (!record?.job || !Number.isSafeInteger(record.order) || record.order < 1) throw new Error('Invalid Claude relay spool record.');
      const job = relayJob(record.job);
      if (filename(job.id) !== entry.name || fingerprint(job) !== record.fingerprint) throw new Error('Invalid Claude relay spool record.');
      records.push({ ...record, job });
    }
    return records;
  }

  async #readOutcome(id) {
    const outcome = await readJson(join(this.outcomesDirectory, filename(id)), null);
    if (outcome === null) return null;
    if (outcome.id !== id || !validId(outcome.threadId) || !terminalStates.has(outcome.status) || !/^[a-f0-9]{64}$/.test(outcome.fingerprint) ||
        !(outcome.reason === undefined || typeof outcome.reason === 'string')) {
      throw new Error('Invalid Claude relay outcome.');
    }
    return outcome;
  }

  async #writeOutcome(record, status, reason) {
    const outcome = result(record.job.id, status, reason);
    await writeJson(join(this.outcomesDirectory, filename(outcome.id)), {
      ...outcome, threadId: record.job.threadId, fingerprint: record.fingerprint,
    });
    return outcome;
  }

  async #removeDispatching(id) {
    await unlink(join(this.dispatchingDirectory, filename(id))).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async #find(id) {
    const queued = this.#queued.get(id);
    if (queued) return { status: 'queued', threadId: queued.job.threadId, fingerprint: queued.fingerprint };
    const dispatching = this.#dispatching.get(id);
    if (dispatching) return { status: 'dispatching', threadId: dispatching.job.threadId, fingerprint: dispatching.fingerprint };
    return this.#readOutcome(id);
  }

  async enqueue(input) {
    const job = relayJob(input);
    const hash = fingerprint(job);
    return this.#serialize(async () => {
      const existing = await this.#find(job.id);
      if (existing) {
        if (existing.fingerprint !== hash) {
          throw Object.assign(new Error('This Claude relay ID already identifies a different message.'), { code: 'relay_id_conflict' });
        }
        return result(job.id, existing.status, existing.reason);
      }
      const record = { job, fingerprint: hash, order: this.#order + 1 };
      await writeJson(join(this.queuedDirectory, filename(job.id)), record);
      this.#order = record.order;
      this.#queued.set(job.id, record);
      return result(job.id, 'queued');
    });
  }

  claim(eligible = () => true) {
    return this.#serialize(async () => {
      for (const [id, record] of this.#queued) {
        if (!await eligible({ ...record.job })) continue;
        const claimToken = randomUUID();
        const name = filename(id);
        await rename(join(this.queuedDirectory, name), join(this.dispatchingDirectory, name));
        this.#queued.delete(id);
        this.#dispatching.set(id, { ...record, claimToken });
        return { ...record.job, claimToken };
      }
      return null;
    });
  }

  async finish({ id, status, reason, claimToken }) {
    if (!(terminalStates.has(status) || status === 'defer') || !(reason === undefined || typeof reason === 'string')) {
      throw new Error('Invalid Claude relay outcome.');
    }
    return this.#serialize(async () => {
      const record = this.#dispatching.get(id);
      if (!record) {
        if (status === 'defer' && this.#queued.has(id)) return result(id, 'queued');
        const outcome = await this.#readOutcome(id);
        if (!outcome) throw new Error('This Claude relay has not been claimed.');
        return result(id, outcome.status, outcome.reason);
      }
      if (claimToken !== record.claimToken) {
        throw Object.assign(new Error('A newer claim is dispatching this Claude relay.'), { code: 'relay_claim_expired' });
      }
      if (status === 'defer') {
        const name = filename(id);
        await rename(join(this.dispatchingDirectory, name), join(this.queuedDirectory, name));
        this.#dispatching.delete(id);
        this.#queued.set(id, record);
        this.#queued = new Map([...this.#queued].sort(([, a], [, b]) => a.order - b.order));
        return result(id, 'queued');
      }
      const outcome = await this.#writeOutcome(record, status, reason);
      this.#dispatching.delete(id);
      for (const notify of this.#waiters.get(id) ?? []) notify({ ...outcome });
      await this.#removeDispatching(id);
      return outcome;
    });
  }

  status(id, { threadId } = {}) {
    return this.#serialize(async () => {
      const existing = await this.#find(id);
      if (!existing || threadId !== undefined && existing.threadId !== threadId) return null;
      return result(id, existing.status, existing.reason);
    });
  }

  async waitForResult(id, timeoutMs) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2 ** 31 - 1) throw new Error('Invalid Claude relay wait duration.');
    const { receipt, wait } = await this.#serialize(async () => {
      const existing = await this.#find(id);
      if (!existing) return { receipt: null };
      if (timeoutMs === 0 || terminalStates.has(existing.status)) return { receipt: result(id, existing.status, existing.reason) };
      let listeners = this.#waiters.get(id);
      if (!listeners) this.#waiters.set(id, listeners = new Set());
      const wait = new Promise(resolve => {
        const notify = outcome => {
          clearTimeout(timer);
          listeners.delete(notify);
          if (!listeners.size) this.#waiters.delete(id);
          resolve(outcome);
        };
        listeners.add(notify);
        const timer = setTimeout(() => notify(result(id, this.#dispatching.has(id) ? 'dispatching' : 'queued')), timeoutMs);
      });
      return { wait };
    });
    return wait ?? receipt;
  }

  hasPending() { return this.#queued.size > 0 || this.#dispatching.size > 0; }
}
