import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DeliveryStore, formatDeliveryEvent } from '../runtime/delivery.mjs';
import { DiskReceipts, MemoryReceipts, requestFingerprint } from '../runtime/receipts.mjs';
import { writeJson } from '../runtime/storage.mjs';

function controller(count = 3) {
  return { events: Array.from({ length: count }, (_, i) => ({ seq: i + 1, agent_id: 'agent-' + i, kind: 'completed', result: 'result-' + i })),
    eventsAfter() { return structuredClone(this.events); },
    async ackSequences(sequences) { this.events = this.events.filter(event => !sequences.includes(event.seq)); } };
}
async function temp(t) { const dir = await mkdtemp(join(tmpdir(), 'codex-delivery-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }

test('direct user sends have no parent delivery representation', () => {
  const original = { seq: 3, agent_id: 'a', name: 'terra-nested-test', kind: 'message', origin: 'user', action: 'send', phase: 'delivered', delivery_status: 'started', message: 'Add another line; do not delegate.' };
  assert.equal(formatDeliveryEvent(original), null);
  assert.equal(original.kind, 'message'); assert.equal(original.message, 'Add another line; do not delegate.');
  for (const event of [{ ...original, origin: 'codex' }, { seq: 4, agent_id: 'a', kind: 'message', message: 'Agent update' }, { ...original, action: 'answer' }]) {
    assert.equal(formatDeliveryEvent(event), event);
  }
  assert.equal(formatDeliveryEvent({ ...original, phase: 'failed', delivery_status: 'unconfirmed' }), null);
  assert.equal(formatDeliveryEvent({ ...original, kind: 'user_action_receipt', quoted_user_message: original.message }), null);
});

test('compaction status stays out of parent deliveries, including legacy queued events', async () => {
  for (const channel of ['prompt', 'wait']) {
    const c = controller(0);
    c.events = [
      { seq: 1, agent_id: 'agent', kind: 'compacting' },
      { seq: 2, agent_id: 'agent', kind: 'compacted' },
      ...['question', 'approval', 'failed', 'completed', 'message', 'future_event'].map((kind, i) => ({ seq: i + 3, agent_id: 'agent', kind })),
    ];
    assert.equal(formatDeliveryEvent(c.events[0]), null);
    assert.equal(formatDeliveryEvent(c.events[1]), null);
    const store = new DeliveryStore({ controller: c });
    const batch = await store.claim({ channel });
    assert.deepEqual(batch.events.map(e => e.kind), ['question', 'approval', 'failed', 'completed', 'message', 'future_event']);
    assert.deepEqual(c.events.map(e => e.seq), [3, 4, 5, 6, 7, 8]);
  }
});

test('an old lease containing only compaction does not block the next useful notification', async () => {
  const c = controller(0);
  c.events = [{ seq: 1, agent_id: 'agent', kind: 'compacting' }];
  const records = new MemoryReceipts({ old: { status: 'issued', sequences: [1], acknowledged: [] } });
  const store = new DeliveryStore({ controller: c, records, now: () => 10 });
  store.lease = { id: 'old', expiresAt: 1000 };
  assert.deepEqual(await store.claim({ channel: 'prompt' }), { events: [] });
  assert.equal(store.lease, null); assert.deepEqual(c.events, []);
  c.events.push({ seq: 2, agent_id: 'agent', kind: 'completed', result: 'done' });
  assert.deepEqual((await store.claim()).events, c.events);
});

test('legacy pause phases and matching interrupted turn yield just the outcome, retaining independent work', async () => {
  const base = { seq: 1, agent_id: 'a', name: 'worker', kind: 'message', origin: 'user', action: 'interrupt', message: 'Stop status detail' };
  const c = controller(0);
  c.events = [
    { ...base, turn_id: 'stopped', phase: 'requested' },
    { agent_id: 'a', seq: 2, turn_id: 'stopped', kind: 'interrupted' },
    { ...base, seq: 3, turn_id: 'stopped', phase: 'confirmed' },
    { agent_id: 'a', seq: 4, turn_id: 'other', kind: 'interrupted' },
  ];
  const { events } = await new DeliveryStore({ controller: c }).claim();
  assert.deepEqual(events.map(e => [e.seq, e.kind]), [[3, 'user_action_receipt'], [4, 'interrupted']]);
  assert.equal(events[0].summary, '用户暂停了 Codex 代理 worker 及其所有子代理。');
  assert.equal(events[0].phase, 'confirmed');
  assert.equal(events[0].message, undefined);
});

test('parent wire omits native routing IDs while preserving names, business fields and original journal', async () => {
  const c = controller(0);
  const raw = { seq: 1, agent_id: 'agent', name: 'worker', kind: 'question', turn_id: 'turn', turnId: 'native-turn',
    thread_id: 'thread', threadId: 'native-thread', source_thread_id: 'child-thread', item_id: 'item', itemId: 'native-item',
    request_id: 'question-1', method: 'item/tool/requestUserInput',
    questions: [{ id: 'choice', header: 'Choose', question: 'Which?', options: [{ label: 'Continue', description: 'Continue work.' }] }],
    reply_format: { answers: { choice: { answers: ['<answer>'] } } },
    future_business_field: { threadId: 'business value', content: 'Keep this whole value' }, status: null };
  c.events = [raw];
  const store = new DeliveryStore({ controller: c }); const batch = await store.claim();
  const { turn_id, turnId, thread_id, threadId, source_thread_id, item_id, itemId, ...expected } = raw;
  assert.deepEqual(batch.events, [expected]); assert.deepEqual(c.events, [raw]);
  assert.equal(batch.events[0].name, 'worker'); assert.equal(batch.events[0].request_id, 'question-1');
  const record = await store.records.get(batch.delivery_id);
  assert.equal(record.hashes[1], requestFingerprint('event', expected));
  assert.notEqual(record.hashes[1], requestFingerprint('event', raw));
});

test('projected wire confirms only exact retained business content and supports partial acknowledgements', async () => {
  const c = controller(0);
  c.events = [
    { seq: 1, agent_id: 'agent', name: 'worker', turn_id: 'turn-1', kind: 'message', message: 'Coordination message' },
    { seq: 2, agent_id: 'agent', name: 'worker', turn_id: 'turn-2', kind: 'completed', result: 'Complete business result' },
  ];
  const store = new DeliveryStore({ controller: c }); const batch = await store.claim();
  const changed = { ...batch.events[0], message: 'Rewritten message' };
  const first = await store.confirm({ observations: [{ delivery_id: batch.delivery_id, sequences: [1, 2], events: [changed, batch.events[1]] }] });
  assert.deepEqual(first.rejected, [{ delivery_id: batch.delivery_id, sequences: [1] }]);
  assert.deepEqual(c.events.map(event => event.seq), [1]); assert.equal(c.events[0].turn_id, 'turn-1');
  await store.confirm({ observations: [{ delivery_id: batch.delivery_id, sequences: [1], events: [batch.events[0]] }] });
  assert.deepEqual(c.events, []);
});

test('only deliverable model failures gain diagnostics and expired batches keep their exact confirmation hashes', async () => {
  const c = controller(0);
  const failure = { seq: 1, agent_id: 'a', kind: 'failed', code: 'agent_model_unavailable', turn_id: 'failed-turn', available_models: [] };
  const empty = { ...failure, seq: 3, recovery_choices: [] };
  c.events = [failure, { ...failure, seq: 2, turn_origin: 'user' }, empty];
  let now = 0, catalog = ['new-model'];
  const reads = [];
  c.enrichModelFailureEvent = async event => {
    reads.push(event.seq);
    return { ...event, available_models: catalog, recovery_choices: catalog.map(model => ({ model, target: `choice-${model}` })) };
  };
  const store = new DeliveryStore({ controller: c, leaseMs: 10, now: () => now });
  const first = await store.claim({ channel: 'prompt' });
  assert.deepEqual(first.events.map(event => event.seq), [1, 3]);
  assert.deepEqual(first.events[0].available_models, ['new-model']);
  assert.equal(first.events[0].turn_id, undefined);
  assert.deepEqual(reads, [1]);
  assert.deepEqual(c.events, [failure, empty]);
  assert.equal((await store.claim()).busy, true);
  assert.deepEqual(reads, [1]);

  now = 11;
  catalog = ['another-model'];
  const replay = await store.claim();
  assert.deepEqual(replay.events[0].available_models, ['another-model']);
  const confirm = events => store.confirm({ observations: [{ delivery_id: first.delivery_id, sequences: [1], events }] });
  assert.deepEqual((await confirm(replay.events)).rejected, [{ delivery_id: first.delivery_id, sequences: [1] }]);
  await confirm(first.events);
  assert.deepEqual(c.events, [empty]);
});

test('closing an agent during diagnostic enrichment retires its event before delivery', async () => {
  const c = controller(1);
  c.events.push({ seq: 2, agent_id: 'closing', kind: 'failed', code: 'agent_model_unavailable' });
  const entered = Promise.withResolvers(), catalog = Promise.withResolvers();
  c.enrichModelFailureEvent = async event => {
    entered.resolve();
    return { ...event, available_models: await catalog.promise };
  };
  const store = new DeliveryStore({ controller: c });
  const claiming = store.claim();
  await entered.promise;
  await c.ackSequences([2]);
  catalog.resolve(['another-model']);
  const batch = await claiming;
  assert.deepEqual(batch.events.map(event => event.seq), [1]);
  assert.deepEqual((await store.records.get(batch.delivery_id)).sequences, [1]);
});

test('old full-event receipt hashes still require and confirm the exact old wire without migration', async () => {
  const c = controller(0);
  const old = { seq: 1, agent_id: 'agent', name: 'worker', turn_id: 'old-turn', kind: 'message', message: 'Old retained message' };
  c.events = [old];
  const records = new MemoryReceipts({ old: { status: 'issued', sequences: [1], hashes: { 1: requestFingerprint('event', old) }, acknowledged: [] } });
  const store = new DeliveryStore({ controller: c, records });
  const { turn_id, ...projected } = old;
  const rejected = await store.confirm({ observations: [{ delivery_id: 'old', sequences: [1], events: [projected] }] });
  assert.deepEqual(rejected.rejected, [{ delivery_id: 'old', sequences: [1] }]); assert.deepEqual(c.events, [old]);
  await store.confirm({ observations: [{ delivery_id: 'old', sequences: [1], events: [old] }] });
  assert.deepEqual(c.events, []);
});

test('legacy send receipts and their exact-turn automatic results are retired before delivery', async () => {
  const c = controller(0);
  const raw = { seq: 3, agent_id: 'a', turn_id: 'private', name: 'worker', kind: 'message', origin: 'user', action: 'send', phase: 'delivered', message: 'Add another line.' };
  const safe = { seq: 4, agent_id: 'a', turn_id: 'public', kind: 'completed', result: 'parent result' };
  c.events = [{ seq: 1, agent_id: 'a', turn_id: 'private', kind: 'completed', result: 'private result' }, raw,
    { ...raw, seq: 2, kind: 'user_action_receipt', quoted_user_message: raw.message }, safe,
    { seq: 5, agent_id: 'a', turn_id: 'private', kind: 'message', message: 'explicit notify_parent' }];
  const store = new DeliveryStore({ controller: c });
  const first = await store.claim({ channel: 'prompt' });
  assert.deepEqual(first.events.map(e => e.seq), [4, 5]);
  assert.deepEqual(c.events.map(e => e.seq), [4, 5]);
  await store.confirm({ delivery_ids: [first.delivery_id] });
  assert.deepEqual(c.events, []);
});

test('delivery survives restart, confirms exact retained results and never trusts another owner', async t => {
  const dir = await temp(t), c = controller();
  const first = await DeliveryStore.open({ directory: dir, controller: c });
  const batch = await first.claim({ channel: 'wait', toolUseId: 'call-1' });
  assert.equal((await first.claim()).busy, true);
  const restarted = await DeliveryStore.open({ directory: dir, controller: c });
  const foreign = new DeliveryStore({ controller: c });
  assert.deepEqual((await foreign.confirm({ delivery_ids: [batch.delivery_id] })).unknown, [batch.delivery_id]);
  assert.equal(c.events.length, 3);
  await restarted.confirm({ observations: [{ delivery_id: batch.delivery_id, sequences: [1, 2, 3], events: batch.events }] });
  assert.equal(c.events.length, 0);
  assert.deepEqual((await restarted.claim()).events, []);
  assert.deepEqual((await restarted.confirm({ delivery_ids: [batch.delivery_id] })).confirmed, [batch.delivery_id]);
});

test('event delivery waits for durable publication and excludes arrivals beyond its barrier', async () => {
  const c = controller(1); let release, stored = false;
  c.persist = () => new Promise(resolve => { release = () => { stored = true; resolve(); }; });
  const store = new DeliveryStore({ controller: c }); let settled = false;
  const claimed = store.claim().then(value => { settled = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false); assert.equal(stored, false);
  c.events.push({ seq: 2, agent_id: 'later', kind: 'completed', result: 'later' });
  release();
  assert.deepEqual((await claimed).events.map(event => event.seq), [1]);
});

test('an undelivered note identical to its own final answer is represented once by that answer', async () => {
  const c = controller(0);
  const note = { seq: 1, kind: 'message', agent_id: 'a', turn_id: 't', message: 'Report saved.' };
  c.events = [note, { ...note, seq: 2, turn_id: 'different-turn' }, { ...note, seq: 3, agent_id: 'other' },
    { ...note, seq: 4, code: 'separate_fact' }, { ...note, seq: 5, message: 'Please choose a filename.' },
    { seq: 6, kind: 'completed', agent_id: 'a', turn_id: 't', result: note.message }];
  const store = new DeliveryStore({ controller: c });
  const batch = await store.claim({ channel: 'prompt' });
  assert.deepEqual(batch.events.map(e => e.seq), [2, 3, 4, 5, 6]);
  assert.equal(batch.more, false);
  await store.release(batch.delivery_id);
  assert.deepEqual((await store.claim()).events, batch.events);
});

test('merged note receipts require the exact retained final across release, restart and partial confirmation', async t => {
  const directory = await temp(t), c = controller(0), retained = [];
  const note = { kind: 'message', agent_id: 'a', turn_id: 't', message: 'Report saved.' };
  c.events = [
    { ...note, seq: 1, delivery_mode: 'queue', coordination_id: 'queued-note' },
    { ...note, seq: 2, delivery_mode: 'steer', coordination_id: 'steered-note' },
    { ...note, seq: 3, message: 'A separate update.', delivery_mode: 'steer', coordination_id: 'separate-note' },
    { seq: 4, kind: 'completed', agent_id: 'a', turn_id: 't', result: note.message },
  ];
  const options = { directory, controller: c, onRetained: id => retained.push(id) };
  const idle = { channel: 'prompt', includeQueued: true };
  const first = await DeliveryStore.open(options);
  const batch = await first.claim(idle);
  assert.deepEqual(batch.events.map(event => event.seq), [3, 4]);
  assert.equal(batch.more, false);
  assert.deepEqual(c.events.map(event => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(retained, []);
  await first.release(batch.delivery_id);

  const restarted = await DeliveryStore.open(options);
  const replay = await restarted.claim(idle);
  assert.deepEqual(replay.events, batch.events);
  await assert.rejects(restarted.confirm({ observations: [{ delivery_id: replay.delivery_id, sequences: [1] }] }), /outside its delivery/);
  const [separate, final] = replay.events;
  const partial = await restarted.confirm({ observations: [{ delivery_id: replay.delivery_id, events: [separate, { ...final, result: 'Rewritten answer.' }] }] });
  assert.deepEqual(partial.rejected, [{ delivery_id: replay.delivery_id, sequences: [4] }]);
  assert.deepEqual(retained, ['separate-note']);
  assert.deepEqual(c.events.map(event => event.seq), [1, 2, 4]);

  const reopened = await DeliveryStore.open(options);
  await reopened.confirm({ observations: [{ delivery_id: replay.delivery_id, sequences: [4], events: [final] }] });
  assert.deepEqual(retained.sort(), ['queued-note', 'separate-note', 'steered-note']);
  assert.deepEqual(c.events, []);
  assert.deepEqual((await reopened.claim(idle)).events, []);
});

test('an ineligible queued note keeps its own idle delivery after a matching final is retained by a wait', async () => {
  const c = controller(0), retained = [];
  c.events = [
    { seq: 1, kind: 'message', agent_id: 'a', turn_id: 't', message: 'Report saved.', delivery_mode: 'queue', coordination_id: 'queued-note' },
    { seq: 2, kind: 'completed', agent_id: 'a', turn_id: 't', result: 'Report saved.' },
  ];
  const store = new DeliveryStore({ controller: c, onRetained: id => retained.push(id) });
  const waiting = await store.claim({ channel: 'wait' });
  assert.deepEqual(waiting.events.map(event => event.seq), [2]);
  await store.confirm({ observations: [{ delivery_id: waiting.delivery_id, events: waiting.events }] });
  assert.deepEqual(retained, []);
  const idle = await store.claim({ channel: 'prompt', includeQueued: true });
  assert.deepEqual(idle.events.map(event => event.seq), [1]);
  await store.confirm({ observations: [{ delivery_id: idle.delivery_id, events: idle.events }] });
  assert.deepEqual(retained, ['queued-note']);
});

test('a note and its matching final on different pages retain independent deliveries', async () => {
  const c = controller(0), retained = [], message = 'x'.repeat(70000);
  c.events = [
    { seq: 1, kind: 'message', agent_id: 'a', turn_id: 't', message, delivery_mode: 'steer', coordination_id: 'note' },
    { seq: 2, kind: 'completed', agent_id: 'a', turn_id: 't', result: message },
  ];
  const store = new DeliveryStore({ controller: c, onRetained: id => retained.push(id) });
  const first = await store.claim();
  assert.deepEqual(first.events.map(event => event.seq), [1]);
  assert.equal(first.more, true);
  await store.confirm({ observations: [{ delivery_id: first.delivery_id, events: first.events }] });
  assert.deepEqual(retained, ['note']);
  const second = await store.claim();
  assert.deepEqual(second.events.map(event => event.seq), [2]);
  assert.equal(second.more, false);
});

test('partial or rewritten host results cannot erase unrelated events', async () => {
  const c = controller(), store = new DeliveryStore({ controller: c });
  const batch = await store.claim();
  const changed = { ...batch.events[1], result: 'changed' };
  const result = await store.confirm({ observations: [{ delivery_id: batch.delivery_id, sequences: [1, 2], events: [batch.events[0], changed] }] });
  assert.deepEqual(result.rejected[0].sequences, [2]);
  assert.deepEqual(c.events.map(e => e.seq), [2, 3]);
  assert.deepEqual((await store.claim()).events.map(e => e.seq), [2, 3]);
});

test('cancel/release and expired lease replay unconfirmed events, with whole-event paging', async () => {
  const c = controller(70); let now = 0;
  for (const event of c.events) event.result = 'x'.repeat(60000);
  const store = new DeliveryStore({ controller: c, now: () => now, leaseMs: 10 });
  const first = await store.claim(); assert.equal(first.events.length, 2); assert.equal(first.more, true);
  await store.release(first.delivery_id);
  const second = await store.claim(); assert.deepEqual(second.events, first.events);
  now = 9; await store.renew(second.delivery_id); now = 11;
  assert.equal((await store.claim()).busy, true);
  now = 20;
  const third = await store.claim(); assert.deepEqual(third.events, first.events);
  await store.confirm({ delivery_ids: [first.delivery_id] }); // Late acknowledgement still has exact scope.
  assert.deepEqual((await store.claim()).events.map(e => e.seq), [3, 4]);
});

test('small results share one delivery even above 32 agents and a single oversized result remains whole', async () => {
  for (const channel of ['prompt', 'wait']) {
    const c = controller(75);
    const large = { seq: 76, kind: 'completed', agent_id: 'large', result: '数'.repeat(48000) };
    c.events.push(large);
    const store = new DeliveryStore({ controller: c });
    const batch = await store.claim({ channel });
    assert.equal(batch.events.length, 75);
    await store.confirm({ observations: [{ delivery_id: batch.delivery_id, events: batch.events }] });
    const remainder = await store.claim({ channel });
    assert.deepEqual(remainder.events, [large]);
    assert.equal(remainder.more, false);
  }
});

test('legacy recovery requires exact event identity, not just a sequence number', async () => {
  const c = controller(), store = new DeliveryStore({ controller: c });
  await store.confirm({ legacy_events: [{ seq: 1, agent_id: 'other', kind: 'completed' }, { seq: 2, agent_id: 'agent-1', kind: 'failed' }] });
  assert.equal(c.events.length, 3);
  await store.confirm({ legacy_events: [{ ...c.events[1], result: 'rewritten' }] });
  assert.equal(c.events.length, 3);
  await store.confirm({ legacy_events: [c.events[1]] });
  assert.deepEqual(c.events.map(e => e.seq), [1, 3]);
});

test('disk receipts migrate once and survive hundreds of independent actions without a full-state rewrite', async t => {
  const dir = await temp(t), legacyPath = join(dir, 'receipts.json'), directory = join(dir, 'records');
  await writeJson(legacyPath, { old: { status: 'done', result: { agent_id: 'old-agent' } } });
  const store = await DiskReceipts.open(directory, { legacyPath });
  const firstPath = store.path('old');
  const fs = await import('node:fs/promises');
  const before = await fs.stat(firstPath);
  for (let i = 0; i < 300; i++) await store.put('call-' + i, { status: 'done', result: { agent_id: 'agent-' + i } });
  assert.equal((await fs.stat(firstPath)).mtimeMs, before.mtimeMs);
  await writeFile(legacyPath, 'not read again');
  const restarted = await DiskReceipts.open(directory, { legacyPath });
  assert.equal((await restarted.get('old')).result.agent_id, 'old-agent');
  assert.equal((await restarted.get('call-299')).result.agent_id, 'agent-299');
  assert.equal(await restarted.get('never-issued'), null);
  assert.equal((await readdir(directory)).filter(x => x.endsWith('.json')).length, 302);
  await writeFile(restarted.path('call-299'), 'corrupt');
  await assert.rejects(restarted.get('call-299'), SyntaxError); // Corruption never becomes permission to replay.
  await writeFile(restarted.path('call-299'), 'null');
  await assert.rejects(restarted.get('call-299'), /Invalid receipt/);
  await writeFile(join(dir, 'invalid-legacy.json'), '[]');
  await assert.rejects(DiskReceipts.open(join(dir, 'invalid-records'), { legacyPath: join(dir, 'invalid-legacy.json') }), /Invalid legacy/);
});

test('failed atomic replacement keeps the original target and cleans its temporary file', async t => {
  const dir = await temp(t), target = join(dir, 'target'); await mkdir(target);
  await assert.rejects(writeJson(target, { secret: 'only a fixture' }));
  assert.deepEqual(await readdir(dir), ['target']);
});
