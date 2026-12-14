import { join } from 'node:path';
import { delegationThreadLabel } from './delegations.mjs';
import { ownerDirectory, ensureDirectory, readJson, writeJson } from './storage.mjs';
import { requestFingerprint } from './receipts.mjs';
import { performance } from 'node:perf_hooks';

const presenceFile = dir => join(dir, 'claude-presence.json');
const readPresence = dir => readJson(presenceFile(dir), null);
const busyToken = presence => presence?.state === 'busy' ? JSON.stringify([presence.instance, presence.turn_id]) : null;

function relayMessage(job) {
  const label = delegationThreadLabel(job.threadLabel) ?? delegationThreadLabel(job.threadId.slice(0, 8)) ?? 'Codex thread';
  const ref = delegationThreadLabel(job.ref);
  const threadId = job.threadId.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
    `\\u{${character.codePointAt(0).toString(16)}}`);
  return `[Codex · ${label}${ref ? ` · ${ref}` : ''}]\nthread_id: ${threadId}\n\n${job.message}`;
}

// Only lifecycle hooks change state. A delayed observation must never rewrite
// a completed turn. Heartbeats use a separate file keyed to that exact turn.
export async function recordClaudePresence(directory, presence, heartbeat = false) {
  const { state, instance, turn_id: turnId } = presence ?? {};
  if (!['busy', 'idle', 'ended'].includes(state) || typeof instance !== 'string' || !instance || instance.length > 256
    || (state === 'busy' && (typeof turnId !== 'string' || !turnId || turnId.length > 256))) return;
  const record = { state, instance, turn_id: turnId ?? null, at: Date.now() };
  if (heartbeat) {
    if (state !== 'busy') return;
    const current = await readPresence(directory);
    if (busyToken(current) !== busyToken(record)) return;
    const path = join(directory, 'claude-heartbeat.json'), prior = await readJson(path, null);
    if (busyToken(prior) === busyToken(record) && record.at - prior.at < 20000) return;
    await writeJson(path, record);
    return;
  }
  await ensureDirectory(directory);
  const previous = await readPresence(directory);
  if (previous && previous.instance !== instance && state === 'ended') return;
  await writeJson(presenceFile(directory), record);
}

export function createClaudeRouting({ owner, base, delegations, relay, receipts, controller }) {
  const inflight = new Map();
  const staleSince = new Map();
  const publicStatus = result => {
    if (!result) return { status: 'unknown', reason: 'No receipt for this message on this thread.' };
    return { message_id: result.id, status: result.status === 'dispatching' ? 'queued' : result.status, ...(result.reason ? { reason: result.reason } : {}) };
  };
  async function status({ threadId, id }) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return publicStatus(null);
    const local = await receipts.get(id);
    if (local?.threadId === threadId) {
      const ack = await receipts.get('ack-' + id);
      return publicStatus({ id, status: ack ? 'sent' : local.status === 'done' ? 'queued' : 'unknown' });
    }
    return publicStatus(await relay.status(id, { threadId }));
  }
  async function send({ threadId, ref, delivery = 'queue', message, requestId, agentId, turnId }) {
    if (typeof requestId !== 'string' || !requestId || typeof message !== 'string' || !message.trim() ||
      !['steer', 'queue'].includes(delivery)) throw new Error('Invalid Codex message or delivery mode.');
    const id = requestFingerprint('claude-message', { owner, threadId, turnId, requestId });
    const fingerprint = requestFingerprint('note', { ref, delivery, message });
    if (inflight.has(id)) {
      const action = inflight.get(id);
      if (action.fingerprint !== fingerprint) throw new Error('Message ID already used with different content.');
      return action.result;
    }
    const result = (async () => {
      const prior = await receipts.get(id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error('Message ID already used with different content.');
        return status({ threadId, id });
      }
      const delegation = ref ? await delegations.resolve(threadId, ref) : { owner };
      const recipient = delegation.owner;
      const peerReceipt = await relay.status(id, { threadId });
      if (recipient !== owner) {
        if (!peerReceipt && delivery === 'queue' && !await readPresence(ownerDirectory(recipient, base))) {
          return { status: 'unavailable', reason: 'The receiving Claude session has not reported its current turn. No message was sent.' };
        }
        // enqueue verifies content even when replaying an existing receipt.
        const record = await relay.enqueue({ id, threadId, ref, to: recipient, message, delivery, agentId, turnId, threadLabel: delegation.threadLabel });
        if (delivery === 'steer' && record.status === 'queued') return publicStatus(await relay.waitForResult(id, 1000));
        return publicStatus(record);
      }
      if (peerReceipt) throw new Error('Message ID already used with a different recipient.');
      // Record intent before publishing to the local journal, so that a
      // transport retry cannot republish a note whose confirmation was lost.
      await receipts.put(id, { status: 'inflight', threadId, fingerprint });
      const agents = controller();
      const agent = agents.find(agentId);
      agents.enqueueParentEvent({ agent_id: agentId, name: agent.name ?? null, turn_id: turnId, kind: 'message', message, delivery_mode: delivery, coordination_id: id });
      await agents.persist();
      await receipts.put(id, { status: 'done', threadId, fingerprint });
      return publicStatus({ id, status: 'queued' });
    })();
    inflight.set(id, { result, fingerprint });
    try { return await result; } finally { inflight.delete(id); }
  }
  async function claim() {
    while (relay.hasPending()) {
      let abandoned;
      const job = await relay.claim(async candidate => {
        if (candidate.delivery === 'steer') return true;
        const dir = ownerDirectory(candidate.to, base), current = await readPresence(dir);
        if (current && current.state !== 'busy') return true;
        const pulse = await readJson(join(dir, 'claude-heartbeat.json'), null);
        const seen = Math.max(current?.at || 0, pulse && busyToken(pulse) === busyToken(current) ? pulse.at : 0);
        if (Date.now() - seen < 120000) { staleSince.delete(candidate.id); return false; }
        // Sleep can suspend both hosts. Allow the recipient to publish its
        // current turn before treating this locally queued job as unsent.
        const now = performance.now(), previous = staleSince.get(candidate.id);
        if (previous === undefined) staleSince.set(candidate.id, now);
        if (previous === undefined || now - previous < 30000) return false;
        abandoned = candidate.id;
        return true;
      });
      if (!job) return null;
      staleSince.delete(job.id);
      if (abandoned === job.id) {
        await relay.finish({ id: job.id, claimToken: job.claimToken, status: 'not_delivered', reason: 'The plugin could not confirm that the receiving Claude turn ended. No native send was attempted.' });
        continue;
      }
      return { id: job.id, claimToken: job.claimToken, to: job.to, delivery: job.delivery, ref: job.ref, message: relayMessage(job) };
    }
    return null;
  }
  const retained = id => receipts.put('ack-' + id, { status: 'done' });
  return { send, status, claim, retained };
}
