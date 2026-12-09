import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeRelayStore } from '../runtime/claude-relay.mjs';
import { createClaudeRouting, recordClaudePresence } from '../runtime/claude-routing.mjs';
import { MemoryReceipts } from '../runtime/receipts.mjs';
import { ownerDirectory } from '../runtime/storage.mjs';

test('a queued reply waits when its recipient turns busy before dispatch and cannot be replayed to another chat', async t => {
  const base = await mkdtemp(join(tmpdir(), 'codex-relay-race-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const relay = await ClaudeRelayStore.open(join(base, 'outgoing'));
  const routing = createClaudeRouting({ owner: 'source', base, relay, receipts: new MemoryReceipts(),
    delegations: { resolve: async () => ({ owner: 'recipient' }) } });
  const setPresence = state => recordClaudePresence(ownerDirectory('recipient', base), { state, instance: 'host', turn_id: 'work' });
  await setPresence('idle');
  const message = { threadId: 'thread', ref: 'D1', delivery: 'queue', message: 'Ready for review', requestId: 'call', agentId: 'agent', turnId: 'turn' };
  const receipt = await routing.send(message);
  await setPresence('busy');
  assert.equal(await routing.claim(), null);
  await setPresence('idle');
  const job = await routing.claim();
  assert.equal(job.id, receipt.message_id);
  assert.equal(job.to, 'recipient');
  await relay.finish({ id: job.id, claimToken: job.claimToken, status: 'sent' });
  assert.deepEqual(await routing.send(message), { message_id: job.id, status: 'sent' });
  await assert.rejects(routing.send({ ...message, ref: undefined }), /different recipient/);
  assert.equal(await routing.claim(), null);
});
