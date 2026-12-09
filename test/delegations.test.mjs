import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { DelegationStore } from '../runtime/delegations.mjs';

const runNode = promisify(execFile).bind(null, process.execPath);
const threadPath = (base, threadId) => join(base, 'delegations', createHash('sha256').update(JSON.stringify(threadId)).digest('hex'));

async function stores(t) {
  const base = await mkdtemp(join(tmpdir(), 'subagent-delegations-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, first: new DelegationStore({ owner: 'first', base }), second: new DelegationStore({ owner: 'second', base }) };
}

test('accepted delegations can be discovered across owners only from the original thread', async t => {
  const { base, first, second } = await stores(t);
  const threadId = 'original-thread';
  const task = { threadId, requestId: 'action', message: '  Investigate\n\t this incident.  ' };
  const prepared = await first.prepare(task);
  assert.equal(prepared.ref, 'D1');
  assert.deepEqual(prepared, { ref: prepared.ref, summary: 'Investigate this incident.', created_at_ms: prepared.created_at_ms });
  assert.deepEqual(await second.list(threadId), []);
  await assert.rejects(second.resolve(threadId, prepared.ref), { code: 'delegation_not_found' });
  await assert.rejects(second.accept({ threadId, ref: prepared.ref }), { code: 'delegation_not_found' });
  assert.deepEqual(await first.accept({ threadId, ref: prepared.ref }), prepared);

  const restartedFirst = new DelegationStore({ owner: 'first', base });
  assert.deepEqual(await restartedFirst.prepare(task), prepared);
  assert.deepEqual(await second.list(threadId), [prepared]);
  assert.deepEqual(await second.resolve(threadId, prepared.ref), { owner: 'first', ...prepared });
  assert.deepEqual(await second.list('different-thread'), []);
  await assert.rejects(second.resolve('different-thread', prepared.ref), { code: 'delegation_not_found' });
  await assert.rejects(second.resolve(threadId, '../original-thread'), { code: 'delegation_not_found' });
  assert.equal((await second.prepare(task)).ref, 'D2');
  const otherTask = { ...task, threadId: 'different-thread', message: 'Review the other incident.' };
  const other = await second.prepare(otherTask);
  assert.equal(other.ref, 'D1');
  await second.accept({ threadId: otherTask.threadId, ref: other.ref });
  assert.deepEqual(await first.resolve(otherTask.threadId, other.ref), { owner: 'second', ...other });
  await assert.rejects(first.resolve(threadId, 'D01'), { code: 'delegation_not_found' });
});

test('concurrent owners allocate distinct references while retries keep their allocation', async t => {
  const { first, second, base } = await stores(t);
  const independent = new DelegationStore({ owner: 'first', base });
  const task = { threadId: '../nested/thread', requestId: '../nested/request', message: 'Review the change.' };
  const calls = Array.from({ length: 12 }, (_, index) => index % 2 ? first : independent);
  const [another, ...prepared] = await Promise.all([second.prepare(task), ...calls.map(store => store.prepare(task))]);
  assert.deepEqual(prepared, calls.map(() => prepared[0]));
  assert.deepEqual(new Set([another.ref, prepared[0].ref]), new Set(['D1', 'D2']));
  await assert.rejects(first.prepare({ ...task, message: 'A second task.' }), /different Claude delegation message/);
  const accepted = await Promise.all(calls.map(store => store.accept({ threadId: task.threadId, ref: prepared[0].ref })));
  assert.deepEqual(accepted, prepared);
  assert.deepEqual(await first.list(task.threadId), [prepared[0]]);
});

test('an orphaned allocator lock preserves the last published reference', async t => {
  const { base, first, second } = await stores(t);
  const task = { threadId: 'resumed-thread', requestId: 'resumed-action', message: 'Resume the investigation.' };
  const script = `
    import { DelegationStore } from ${JSON.stringify(new URL('../runtime/delegations.mjs', import.meta.url).href)};
    import { acquireOwnedLock } from ${JSON.stringify(new URL('../runtime/storage.mjs', import.meta.url).href)};
    const store = new DelegationStore({ owner: 'first', base: ${JSON.stringify(base)} });
    const prepared = await store.prepare(${JSON.stringify(task)});
    const lock = await acquireOwnedLock(${JSON.stringify(join(threadPath(base, task.threadId), 'prepare-lock'))});
    if (!lock) throw new Error('Could not leave an orphaned lock.');
    process.stdout.write(JSON.stringify(prepared));
  `;
  const { stdout } = await runNode(['--input-type=module', '--eval', script], { windowsHide: true });
  const prepared = JSON.parse(stdout);
  assert.deepEqual(await first.prepare(task), prepared);
  assert.equal(prepared.ref, 'D1');
  assert.equal((await second.prepare(task)).ref, 'D2');
  assert.deepEqual(await first.list(task.threadId), []);
  await first.accept({ threadId: task.threadId, ref: prepared.ref });
  assert.deepEqual(await second.resolve(task.threadId, prepared.ref), { owner: 'first', ...prepared });
});

test('bounded summaries and pagination cover accepted records while skipping incomplete records', async t => {
  const { base, first, second } = await stores(t);
  const threadId = 'paginated-thread';
  const accepted = [];
  for (let index = 0; index < 12; index++) {
    const entry = await first.prepare({ threadId, requestId: `action-${index}`, message: '🌕'.repeat(200) });
    assert.equal(entry.summary, `${'🌕'.repeat(159)}…`);
    accepted.push(await first.accept({ threadId, ref: entry.ref }));
  }

  const incomplete = accepted.pop();
  const thread = threadPath(base, threadId);
  await writeFile(join(thread, 'accepted', incomplete.ref, 'record.json'), '{');
  await writeFile(join(thread, 'prepared.json'), '{');
  await assert.rejects(second.resolve(threadId, incomplete.ref), { code: 'delegation_not_found' });
  await assert.rejects(second.list(threadId, { limit: 52 }), /list limit/);
  const page = await second.list(threadId, { limit: 2 });
  const next = await second.list(threadId, { limit: 9, before: page.at(-1).ref });
  assert.deepEqual(page.map(({ ref }) => ref), ['D11', 'D10']);
  assert.deepEqual([...page, ...next], accepted.reverse());
  assert.deepEqual(await second.list(threadId, { before: next.at(-1).ref }), []);
});
