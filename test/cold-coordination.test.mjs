import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { EVENT_PREFIX, WAIT_TOOL, messageDeliveries } from '../hooks/delivery.js';
import { call } from '../runtime/bridge.mjs';
import { ownerDirectory, readJson, writeJson } from '../runtime/storage.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const filename = fileURLToPath(import.meta.url);
const threadId = '12345678-1234-4234-8234-123456789abc';
const threadLink = `codex://threads/${threadId}`;
const model = 'offline-codex';
const warmTask = 'Warm the existing Codex thread.';
const coldTask = 'Report back on the resumed Codex thread.';
const peerTask = 'Reply to the earlier delegation from Claude A.';
const localNote = 'A queued note from the cold follow-up.';
const laterNote = 'A new note after the explicit wait.';
const peerNote = 'A reply to the earlier Claude A delegation.';

async function eventually(probe, description, timeout = 6000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await probe();
    if (value) return value;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(description);
}

async function runBridge(argv, { cwd, env, stdin, timeoutMs }) {
  const child = spawn(argv[0], argv.slice(1), {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    signal: AbortSignal.timeout(Math.min(timeoutMs, 12000)),
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = once(child, 'close');
  child.stdin.end(stdin);
  const [exitCode] = await done;
  assert.ok(stdout, stderr || `Bridge returned no output (exit ${exitCode}).`);
  return { stdout, exitCode };
}

async function mockClaude(owner, cwd, plugin, env, received) {
  const { register } = await import(`../hooks/register.js?${randomUUID()}`);
  const hooks = new Map(), tools = new Map(), appends = new Map(), prompts = [], history = [];
  let observe;
  register((event, filter, handler) => {
    if (event === 'session.append') appends.set(filter.door, handler);
    else if (event === 'tool.call' && filter.tool) tools.set(filter.tool, handler);
    else if (typeof filter === 'function') hooks.set(event, filter);
  });
  const $ = {
    session: {
      id: async () => owner, cwd: async () => cwd, messages: async () => history,
      append: async ({ message }) => { history.push(message); return { message }; },
      send: async ({ to, text }) => { received.push({ from: owner, to: to.sessionId, text }); return { isDelivered: true }; },
    },
    env: { get: async key => env[key] },
    plugin: { root: plugin },
    process: { run: (argv, options) => runBridge(argv, { ...options, env: { ...env, ...options.env } }) },
    command: { register: async () => {} },
    tool: { register: async () => {} }, clock: { every: (_, observeHost) => { observe = observeHost; } },
    state: { set: async () => ({ isSet: true }) },
    ui: { status: async () => {}, invalidate: () => {}, log: async () => {} },
    prompt: { submit: async ({ text }) => { prompts.push(text); } },
  };
  const emit = (event, args = {}) => hooks.get(event)($, args, async e => e);
  const tool = async (name, args) => {
    const tool = `mcp__codex-subagents__${name}`;
    const response = JSON.parse((await tools.get(tool)($, { tool, ...args }, async e => e)).result);
    assert.ok(response.error == null, JSON.stringify(response));
    return response;
  };
  const retain = (door, message, origin) => appends.get(door)($, { door, message, origin }, async event => {
    history.push(event.message);
    return { message: event.message };
  });
  const wait = async (toolUseId, timeoutMs) => {
    const result = await tool('wait_agent', { tool_use_id: toolUseId, timeout_ms: timeoutMs });
    await retain('tool-result', { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify(result) }] },
      { kind: 'tool', tool: WAIT_TOOL, tool_use_id: toolUseId });
    return result;
  };
  await emit('session.start');
  return { emit, tool, wait, prompts, observe: () => observe(), retain };
}

async function exerciseColdCoordination(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-cold-coordination-'));
  const state = join(cwd, 'state');
  const plugin = join(cwd, 'plugin');
  const env = {
    ...process.env,
    CODEX_HOME: cwd,
    CODEX_SUBAGENTS_STATE_DIR: state,
    CODEX_SUBAGENTS_CODEX_COMMAND: filename,
    CODEX_SUBAGENTS_NODE_COMMAND: process.execPath,
    CODEX_SUBAGENTS_SETTINGS: JSON.stringify({ maxActiveAgents: 5, permissionsMode: 'full-access' }),
    NODE_OPTIONS: `--require ${JSON.stringify(fileURLToPath(new URL('./fixtures/offline-network-guard.cjs', import.meta.url)))}`,
  };
  const ownerA = 'claude-a', ownerB = 'claude-b';
  const endpoint = owner => readJson(join(ownerDirectory(owner, state), 'endpoint.json'), null);
  const tracePath = join(cwd, 'trace.jsonl');
  const trace = async () => (await readFile(tracePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const fixtureFile = (turn, name) => join(cwd, `${turn}-${name}.json`);
  const resultFor = (turn, name) => eventually(async () => {
    const failure = await readJson(fixtureFile(turn, 'error'), null);
    assert.ok(!failure, `${turn}: ${failure}`);
    return readJson(fixtureFile(turn, name), null);
  }, `${turn} did not report ${name}.`, 12000);
  const signalFixture = (turn, name) => writeJson(fixtureFile(turn, name), true);
  const unload = async (owner, active) => {
    const lastResume = (await trace()).findLast(frame => frame.method === 'thread/resume');
    assert.deepEqual(await call(active, { operation: 'idle_shutdown' }), { stopped: true });
    await eventually(async () => !await endpoint(owner) && (await trace()).some(frame => frame.method === 'closed' && frame.pid === lastResume.pid),
      'The idle helper and its app-server did not unload.');
    await assert.rejects(call(active, { operation: 'health' }, 1000));
  };

  t.after(async () => {
    for (const owner of [ownerA, ownerB]) {
      const current = await endpoint(owner);
      if (!current) continue;
      await call(current, { operation: 'shutdown' }, 3000).catch(() => {});
      await eventually(async () => !await endpoint(owner), 'The isolated helper did not shut down.');
    }
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 });
  });

  const rollout = join(cwd, 'offline-rollout.jsonl');
  await Promise.all(['runtime', 'shared', 'config', 'package.json'].map(name => cp(join(root, name), join(plugin, name), { recursive: true })));
  await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id: threadId, dynamic_tools: [] } }) + '\n');
  await writeJson(join(cwd, 'turns.json'), [{ id: 'legacy-turn', status: 'completed', items: [] }]);
  const received = [];
  const a = await mockClaude(ownerA, cwd, plugin, env, received);
  const warm = await a.tool('followup_task', { target: threadLink, message: warmTask, tool_use_id: 'warm-a' });
  assert.equal(warm.thread_id, threadId);
  const first = await endpoint(ownerA);
  const initial = await a.wait('warm-wait', 4000);
  assert.deepEqual(initial.events.map(event => event.kind), ['completed']);
  await unload(ownerA, first);

  await a.emit('turn.start', { turnId: 'claude-a-cold' });
  const cold = await a.tool('followup_task', { target: threadLink, message: coldTask, tool_use_id: 'cold-a' });
  assert.equal(cold.thread_id, threadId);
  assert.equal(cold.agent_id, warm.agent_id);
  assert.ok(cold.delegation_ref);
  const replacement = await endpoint(ownerA);
  assert.notEqual(replacement.token, first.token);
  const local = await resultFor('cold-turn', 'coordination');
  assert.deepEqual(local.tools, ['notify_parent', 'list_delegations']);
  assert.equal(local.first.status, 'queued', JSON.stringify(local.first));
  assert.ok(local.first.message_id);
  assert.deepEqual(local.duplicate, local.first);
  assert.ok(local.delegations.some(entry => entry.ref === cold.delegation_ref && entry.summary === coldTask));

  const busy = await call(replacement, { operation: 'observe', args: { deliver: true, include_queued: false } });
  assert.deepEqual(busy.events, []);
  const waiting = await a.wait('busy-wait', 1200);
  assert.deepEqual(waiting.events.map(({ kind, message }) => ({ kind, message })), [{ kind: 'message', message: localNote }]);
  assert.deepEqual(a.prompts, []);

  await signalFixture('cold-turn', 'status');
  const localSent = { message_id: local.first.message_id, status: 'sent' };
  assert.deepEqual(await resultFor('cold-turn', 'delivered'), { receipt: localSent, replay: localSent });
  const later = await resultFor('cold-turn', 'later');
  assert.equal(later.status, 'queued');
  await a.observe();
  assert.deepEqual(a.prompts, []);
  await a.emit('turn.complete', { turnId: 'claude-a-cold', reason: 'answer' });
  const prompt = await eventually(() => a.prompts[0], 'The later note was not submitted when Claude became idle.');
  assert.ok(prompt.startsWith(EVENT_PREFIX));
  const message = { role: 'user', content: prompt };
  const notes = messageDeliveries(message, { prompt: true }).flatMap(batch => batch.events);
  assert.deepEqual(notes.map(event => event.message), [laterNote], 'the retained wait result cannot reappear in the idle prompt');
  await a.retain('prompt', message);
  await a.observe();
  assert.deepEqual(a.prompts, [prompt]);
  await signalFixture('cold-turn', 'finish');
  assert.deepEqual((await a.wait('cold-finished', 4000)).events.map(event => event.kind), ['completed']);

  // Keep A's idle native writer alive until B actually requests the thread.
  assert.equal((await endpoint(ownerA)).token, replacement.token);
  await a.emit('turn.start', { turnId: 'claude-a-peer' });
  const b = await mockClaude(ownerB, cwd, plugin, env, received);
  const peer = await b.tool('followup_task', { target: threadLink, message: peerTask, tool_use_id: 'peer-b' });
  assert.equal(await endpoint(ownerA), null);
  assert.equal(peer.thread_id, threadId);
  assert.ok(peer.delegation_ref);
  assert.notEqual(peer.delegation_ref, cold.delegation_ref);
  const fromB = await resultFor('peer-turn', 'coordination');
  assert.equal(fromB.first.status, 'queued', JSON.stringify(fromB.first));
  assert.deepEqual(fromB.duplicate, fromB.first);
  assert.ok(fromB.first.message_id);
  assert.ok(fromB.delegations.some(entry => entry.ref === cold.delegation_ref && entry.summary === coldTask));
  assert.ok(fromB.delegations.some(entry => entry.ref === peer.delegation_ref && entry.summary === peerTask));
  await b.observe();
  assert.deepEqual(received, []);
  await a.emit('turn.complete', { turnId: 'claude-a-peer', reason: 'answer' });
  await b.observe();
  await eventually(() => received.length === 1, 'Claude B did not send the queued peer reply to Claude A.');
  assert.deepEqual(received, [{ from: ownerB, to: ownerA, text: `[Codex · ${threadId.slice(0, 8)} · ${cold.delegation_ref}]\nthread_id: ${threadId}\n\n${peerNote}` }]);
  await signalFixture('peer-turn', 'status');
  const peerSent = { message_id: fromB.first.message_id, status: 'sent' };
  assert.deepEqual(await resultFor('peer-turn', 'delivered'), { receipt: peerSent, replay: peerSent });
  assert.deepEqual((await b.wait('peer-finished', 4000)).events.map(event => event.kind), ['completed']);
  await b.observe();
  assert.equal(received.length, 1);

  const requests = await trace();
  assert.deepEqual(requests.filter(frame => frame.method === 'turn/start').map(({ threadId: target, turnId }) => [target, turnId]),
    [[threadId, 'warm-turn'], [threadId, 'cold-turn'], [threadId, 'peer-turn']]);
  const resumes = requests.filter(frame => frame.method === 'thread/resume');
  assert.equal(requests.filter(frame => frame.method === 'writer-conflict').length, 1);
  assert.deepEqual(resumes.map(({ threadId: target }) => target), [threadId, threadId, threadId]);
  assert.equal(new Set(resumes.map(frame => frame.pid)).size, 3);
  assert.deepEqual((await readJson(join(cwd, 'turns.json'))).map(turn => turn.id), ['legacy-turn', 'warm-turn', 'cold-turn', 'peer-turn']);
}

async function startMcp(spec) {
  assert.ok(spec, 'Resume must provision the coordination MCP server for this legacy thread.');
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, windowsHide: true });
  const exited = once(child, 'close');
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    const current = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: current, method, params }) + '\n');
    const { value } = await responses.next();
    assert.ok(value, `Coordination server closed during ${method}.`);
    const response = JSON.parse(value);
    assert.equal(response.id, current);
    assert.equal(response.error, undefined, JSON.stringify(response));
    return response.result;
  }
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  const { tools } = await rpc('tools/list');
  return { tools: tools.map(tool => tool.name), async close() { child.stdin.end(); await exited; },
    async call(turnId, callId, name, args) {
      const result = await rpc('tools/call', { name, arguments: args,
        _meta: { callId, 'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId } } });
      return JSON.parse(result.content[0].text);
    } };
}

async function runFakeCodex() {
  const cwd = process.env.CODEX_HOME;
  assert.ok(cwd && existsSync(join(cwd, 'offline-rollout.jsonl')));
  const turnsPath = join(cwd, 'turns.json');
  const log = (method, fields) => appendFileSync(join(cwd, 'trace.jsonl'), JSON.stringify({ pid: process.pid, method, ...fields }) + '\n');
  process.on('exit', () => log('closed'));
  const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
  let mcp, loaded = false;
  const notifyTurn = (method, turn) => send({ method, params: { threadId, turn } });

  async function complete(turnId) {
    const turns = await readJson(turnsPath);
    turns.at(-1).status = 'completed';
    await writeJson(turnsPath, turns);
    send({ method: 'item/completed', params: { threadId, turnId,
      item: { id: `${turnId}-answer`, type: 'agentMessage', phase: 'final_answer', text: `Finished ${turnId}.` } } });
    notifyTurn('turn/completed', { id: turnId, status: 'completed' });
  }

  async function coordinate(turnId) {
    const list = () => mcp.call(turnId, 'list', 'list_delegations', {});
    let listed;
    const args = { delivery: 'queue', message: localNote };
    if (turnId === 'peer-turn') {
      listed = await list();
      const prior = listed.delegations?.find(entry => entry.summary === coldTask);
      assert.ok(prior, JSON.stringify(listed));
      Object.assign(args, { reply_to: prior.ref, message: peerNote });
    }
    const notify = () => mcp.call(turnId, 'repeatable-notification', 'notify_parent', args);
    const first = await notify();
    const duplicate = await notify();
    const { delegations } = listed ?? await list();
    await writeJson(join(cwd, `${turnId}-coordination.json`), { first, duplicate, delegations, tools: mcp.tools });
    const statusFile = join(cwd, `${turnId}-status.json`);
    await eventually(() => existsSync(statusFile), `The Claude fixture did not request status for ${turnId}.`, 12000);
    const delivered = await eventually(async () => {
      const receipt = await mcp.call(turnId, 'status', 'list_delegations', { message_id: first.message_id });
      return receipt.status === 'sent' ? receipt : false;
    }, `The broker did not confirm delivery for ${turnId}.`, 4000);
    await writeJson(join(cwd, `${turnId}-delivered.json`), { receipt: delivered, replay: await notify() });
    if (turnId === 'cold-turn') {
      const later = await mcp.call(turnId, 'next-notification', 'notify_parent', { message: laterNote });
      await writeJson(join(cwd, 'cold-turn-later.json'), later);
      await eventually(() => existsSync(join(cwd, 'cold-turn-finish.json')), 'The later note was not retained.', 12000);
    }
    await complete(turnId);
  }

  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    const params = frame.params ?? {};
    const reply = result => send({ id: frame.id, result });
    const thread = () => ({ id: threadId, cwd, path: join(cwd, 'offline-rollout.jsonl'), model, modelProvider: 'offline',
      status: { type: loaded ? 'idle' : 'notLoaded' } });
    switch (frame.method) {
      case 'initialize': reply({ userAgent: 'offline-cold-coordination' }); break;
      case 'initialized': break;
      case 'config/read': reply({ config: { model, model_provider: 'offline' }, layers: [], origins: {} }); break;
      case 'model/list': reply({ data: [{ id: model, model }], nextCursor: null }); break;
      case 'thread/read':
        assert.equal(params.threadId, threadId);
        reply({ thread: { ...thread(), ...(params.includeTurns ? { turns: await readJson(turnsPath) } : {}) } });
        break;
      case 'thread/turns/list':
        assert.equal(params.threadId, threadId);
        reply({ data: (await readJson(turnsPath)).reverse(), nextCursor: null });
        break;
      case 'thread/resume':
        assert.equal(params.threadId, threadId);
        if (existsSync(join(cwd, 'cold-turn-delivered.json')) &&
            await readJson(join(ownerDirectory('claude-a'), 'endpoint.json'), null)) {
          log('writer-conflict', { threadId });
          send({ id: frame.id, error: { code: -32600, message: `thread ${threadId} already has an active writer` } });
          break;
        }
        log(frame.method, { threadId: params.threadId });
        mcp = await startMcp(params.config?.['mcp_servers.claude_messaging']);
        loaded = true;
        reply({ thread: thread(), model, modelProvider: 'offline' });
        break;
      case 'mcpServerStatus/list':
        assert.equal(params.threadId, threadId);
        reply({ data: [{ name: 'claude_messaging', tools: Object.fromEntries(mcp.tools.map(tool => [tool, {}])) }], nextCursor: null });
        break;
      case 'thread/unsubscribe': loaded = false; reply({}); break;
      case 'turn/start': {
        assert.equal(params.threadId, threadId);
        assert.ok(loaded);
        const text = params.input.map(item => item.text).join('\n');
        const turnId = text.endsWith(warmTask) ? 'warm-turn' : text.endsWith(coldTask) ? 'cold-turn' : text.endsWith(peerTask) ? 'peer-turn' : null;
        assert.ok(turnId, text);
        log(frame.method, { threadId: params.threadId, turnId });
        const turns = await readJson(turnsPath);
        const turn = { id: turnId, status: 'inProgress', items: [] };
        await writeJson(turnsPath, [...turns, turn]);
        if (turnId !== 'warm-turn') {
          notifyTurn('turn/started', turn);
          // A tool opened by native Codex may reach the broker while it is
          // still waiting for the authoritative turn/start acknowledgement.
          void coordinate(turnId).catch(error => writeJson(join(cwd, `${turnId}-error.json`), error.message));
          await delay(300);
          reply({ turn });
        } else {
          reply({ turn });
          notifyTurn('turn/started', turn);
          await complete(turnId);
        }
        break;
      }
      default:
        send({ id: frame.id, error: { code: -32601, message: `Unsupported offline request: ${frame.method}` } });
    }
  }
  await mcp?.close();
}

if (process.argv[2] === 'app-server') await runFakeCodex();
else test('cold follow-up keeps the native thread and delivers queued Claude replies exactly once', { timeout: 60000 }, exerciseColdCoordination);
