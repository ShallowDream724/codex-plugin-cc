import { requestBridge } from './bridge.js';

export function startRelayHost($, relayHost) {
  const instance = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const initial = { state: 'idle', turn_id: null, instance };
  const host = relayHost.session = { instance, initial, current: initial, pending: Promise.resolve() };
  return writePresence($, host);
}

export function activateRelayHost($, relayHost) {
  const host = relayHost.session;
  if (!host) return;
  if (host.registered !== true) {
    host.registered = true;
    return writePresence($, host);
  }
  return host.pending;
}

export function endRelayHost($, relayHost) {
  const pending = publishRelayPresence($, relayHost, 'ended', relayHost.session?.current?.turn_id);
  relayHost.session = undefined;
  return pending;
}

export function publishRelayPresence($, relayHost, state, turnId = null) {
  const host = relayHost.session;
  if (!host) return;
  host.current = { state, turn_id: turnId, instance: host.instance };
  if (host.registered !== false) return writePresence($, host);
}

function writePresence($, host) {
  const presence = host.writing = host.current;
  const checkRegistration = presence === host.initial && host.registered === undefined;
  // Publish transitions in hook order, including if two hooks overlap.
  host.pending = host.pending.then(async () => {
    const result = await requestBridge($, 'relay_presence', checkRegistration ? { ...presence, check_registration: true } : presence);
    if (result && !result.error && !result.offline) {
      host.published = presence;
      if (checkRegistration && host.registered === undefined) host.registered = result.registered !== false;
    }
  }).catch(() => {}).finally(() => { if (host.writing === presence) host.writing = undefined; });
  return host.pending;
}

async function finishRelay($, receipts, id, entry) {
  if (!entry.receipt || entry.reporting) return;
  entry.reporting = true;
  try {
    const result = await requestBridge($, 'relay_finish', { id, claimToken: entry.claimToken, ...entry.receipt });
    const reported = result && !result.error && !result.offline;
    const superseded = entry.receipt.status === 'defer' && result?.error?.code === 'relay_claim_expired';
    if ((reported || superseded) && receipts.get(id) === entry) receipts.delete(id);
  } catch { /* Retry reporting the same receipt, without sending again. */ }
  finally { entry.reporting = false; }
}

export function retryRelayWrites($, relayHost) {
  const host = relayHost.session;
  if (host && host.registered !== false && !host.writing && host.current !== host.published) void writePresence($, host);
  for (const [id, entry] of relayHost.receipts) void finishRelay($, relayHost.receipts, id, entry);
}

export async function dispatchRelay($, relayHost, relay, host, paused) {
  const { receipts } = relayHost;
  const previous = receipts.get(relay.id);
  // A defer proves this host never called the transport. Only then may a
  // newer claim of the same message replace the saved completion attempt.
  if (previous && (previous.claimToken === relay.claimToken || previous.receipt?.status !== 'defer')) return;
  const entry = { claimToken: relay.claimToken };
  receipts.set(relay.id, entry);
  let outcome = { status: 'defer' };
  if (host && relayHost.session === host && !paused) {
    outcome = { status: 'unknown' };
    try {
      const receipt = await $.session.send({ to: { sessionId: relay.to }, text: relay.message });
      if (receipt?.isDelivered === true) outcome = { status: 'sent' };
      else if (receipt?.isDelivered === false) outcome = { status: 'not_delivered', ...(typeof receipt.reason === 'string' ? { reason: receipt.reason } : {}) };
    } catch { /* An ambiguous native result must not trigger a second send. */ }
  }
  entry.receipt = outcome;
  await finishRelay($, receipts, relay.id, entry);
}
