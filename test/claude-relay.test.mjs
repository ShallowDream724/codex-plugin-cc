import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeRelayStore, hasQueuedClaudeRelays } from '../runtime/claude-relay.mjs';

async function temporary(t) {
  const base = await mkdtemp(join(tmpdir(), 'codex-claude-relay-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return join(base, 'relay');
}

function job(id, fields = {}) {
  return {
    id, threadId: 'codex-thread', ref: 'delegation-ref', to: 'claude-target', message: 'An update for the recipient.',
    delivery: 'queue', agentId: 'codex-agent', turnId: 'codex-turn', ...fields,
  };
}

test('duplicates keep the original job and its scoped status across service opens', async t => {
  const directory = await temporary(t);
  assert.equal(await hasQueuedClaudeRelays(directory), false);
  assert.deepEqual(await readdir(join(directory, '..')), []);
  let store = await ClaudeRelayStore.open(directory);
  const input = job('same-id');
  const queued = { id: input.id, status: 'queued' };
  const results = await Promise.all([store.enqueue(input), store.enqueue(input), store.enqueue(input)]);
  assert.deepEqual(results, [queued, queued, queued]);
  await assert.rejects(store.enqueue({ ...input, message: 'Different message.' }), { code: 'relay_id_conflict' });
  assert.equal(await store.status(input.id, { threadId: 'other-thread' }), null);
  assert.equal(await hasQueuedClaudeRelays(directory), true);

  const [queuedName] = await readdir(join(directory, 'queued'));
  const queuedPath = join(directory, 'queued', queuedName);
  const storedRecord = JSON.parse(await readFile(queuedPath, 'utf8'));
  storedRecord.job.legacyField = 'claude-turn';
  await writeFile(queuedPath, JSON.stringify(storedRecord));
  store = await ClaudeRelayStore.open(directory);
  assert.equal(store.hasPending(), true);
  assert.deepEqual(await store.status(input.id, { threadId: input.threadId }), queued);
  const [claim, duplicateClaim] = await Promise.all([store.claim(), store.claim()]);
  const { claimToken, ...claimedJob } = claim;
  assert.equal(typeof claimToken, 'string');
  assert.deepEqual(claimedJob, input);
  assert.equal(duplicateClaim, null);
  assert.deepEqual(await store.enqueue(input), { id: input.id, status: 'dispatching' });
  assert.equal(await hasQueuedClaudeRelays(directory), false);
  assert.equal(store.hasPending(), true);

  const sent = { id: input.id, status: 'sent' };
  assert.deepEqual(await store.finish({ ...sent, claimToken }), sent);
  assert.deepEqual(await store.finish({ id: input.id, claimToken, status: 'not_delivered' }), sent);
  assert.equal(store.hasPending(), false);
  assert.deepEqual(await readdir(join(directory, 'dispatching')), []);
  store = await ClaudeRelayStore.open(directory);
  assert.deepEqual(await store.enqueue(input), sent);
  assert.deepEqual(await store.status(input.id, { threadId: input.threadId }), sent);
  assert.equal(await store.status(input.id, { threadId: 'other-thread' }), null);
  await assert.rejects(store.enqueue({ ...input, to: 'other-recipient' }), { code: 'relay_id_conflict' });
  assert.equal(await store.claim(), null);
});

test('interrupted dispatches become unknown while queued jobs and saved outcomes survive', async t => {
  const directory = await temporary(t);
  let store = await ClaudeRelayStore.open(directory);
  await store.enqueue(job('saved'));
  const saved = await store.claim();
  const dispatching = join(directory, 'dispatching');
  const [name] = await readdir(dispatching);
  const pendingFile = join(dispatching, name);
  const record = await readFile(pendingFile);
  const undelivered = { id: saved.id, status: 'not_delivered', reason: 'The recipient closed.' };
  await store.finish({ ...undelivered, claimToken: saved.claimToken });
  // Simulate a service death after publishing the receipt and before unlinking the claim.
  await writeFile(pendingFile, record);

  const interrupted = job('interrupted');
  await store.enqueue(interrupted);
  const abandoned = await store.claim();
  await store.enqueue(job('next'));
  store = await ClaudeRelayStore.open(directory);
  assert.deepEqual(await readdir(dispatching), []);
  assert.deepEqual(await store.status(saved.id), undelivered);
  const uncertain = await store.status(interrupted.id, { threadId: interrupted.threadId });
  assert.equal(uncertain.status, 'unknown');
  assert.match(uncertain.reason, /interrupted/);
  assert.deepEqual(await store.enqueue(interrupted), uncertain);
  assert.deepEqual(await store.finish({ id: abandoned.id, claimToken: abandoned.claimToken, status: 'sent' }), uncertain);
  assert.equal((await store.claim()).id, 'next');
  assert.equal(await store.claim(), null);
});

test('a held queue item allows steering and a deferred claim keeps its original position', async t => {
  const store = await ClaudeRelayStore.open(await temporary(t));
  await store.enqueue(job('held'));
  await store.enqueue(job('steer', { delivery: 'steer' }));
  const steer = await store.claim(async candidate => candidate.delivery === 'steer');
  assert.equal(steer.id, 'steer');
  assert.equal(await store.claim(async () => false), null);
  await store.finish({ id: steer.id, claimToken: steer.claimToken, status: 'sent' });

  const held = await store.claim();
  await store.enqueue(job('other'));
  const deferred = { id: held.id, claimToken: held.claimToken, status: 'defer' };
  assert.deepEqual(await store.finish(deferred), { id: held.id, status: 'queued' });
  assert.deepEqual(await store.finish(deferred), { id: held.id, status: 'queued' });
  const reclaimed = await store.claim();
  assert.equal(reclaimed.id, held.id);
  assert.notEqual(reclaimed.claimToken, held.claimToken);
  await assert.rejects(store.finish(deferred), { code: 'relay_claim_expired' });
  await assert.rejects(store.finish({ ...deferred, status: 'sent' }), { code: 'relay_claim_expired' });
  assert.deepEqual(await store.status(held.id), { id: held.id, status: 'dispatching' });
  await store.finish({ id: reclaimed.id, claimToken: reclaimed.claimToken, status: 'sent' });
  assert.equal((await store.claim()).id, 'other');
});

test('a bounded wait returns the current receipt or wakes on a final result', async t => {
  const store = await ClaudeRelayStore.open(await temporary(t));
  const input = job('wait');
  assert.equal(await store.waitForResult('missing', 1), null);
  await store.enqueue(input);
  assert.deepEqual(await store.waitForResult(input.id, 1), { id: input.id, status: 'queued' });
  const claim = await store.claim();
  assert.deepEqual(await store.waitForResult(input.id, 1), { id: input.id, status: 'dispatching' });
  const waits = [store.waitForResult(input.id, 5000), store.waitForResult(input.id, 5000)];
  const outcome = { id: input.id, status: 'sent' };
  await store.finish({ ...outcome, claimToken: claim.claimToken });
  assert.deepEqual(await Promise.all(waits), [outcome, outcome]);
  assert.deepEqual(await store.waitForResult(input.id, 0), outcome);
});
