import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { call, ensureBroker } from '../runtime/bridge.mjs';
import { recordClaudePresence } from '../runtime/claude-routing.mjs';
import { ownerDirectory, readJson } from '../runtime/storage.mjs';

const command = process.env.CODEX_SUBAGENTS_TEST_NATIVE;
const bridge = fileURLToPath(new URL('../runtime/bridge.mjs', import.meta.url));
const networkGuard = fileURLToPath(new URL('./fixtures/offline-network-guard.cjs', import.meta.url));
const seed = 'Fixture A seeds the shared native thread.';
const warmup = 'Fixture B warms up on its own native thread.';
const followB = 'Fixture B follows up on the shared native thread.';
const followA = 'Fixture A takes the shared native thread back.';
const tasks = [seed, warmup, followB, followA];

test('two Claude helpers continue one native Codex thread and send replies in both directions', {
  skip: !command, timeout: 60000,
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-native-writer-'));
  const state = join(cwd, 'state');
  const owners = ['native-claude-a', 'native-claude-b'];
  const directory = owner => ownerDirectory(owner, state);
  const processes = [];
  const turns = [];
  const replies = new Map();
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const input = body.input.filter(item => item.type === 'message' && item.role === 'user').flatMap(item => item.content.map(content => content.text));
      const task = tasks.findLast(candidate => input.some(text => text?.includes(candidate)));
      assert.ok(task, 'The fixture received an unrecognized task.');
      const reply = replies.get(task);
      const listResult = reply && body.input.find(item => item.type === 'function_call_output' && item.call_id === reply.callId + '_list');
      const toolResult = reply && body.input.find(item => item.type === 'function_call_output' && item.call_id === reply.callId);
      turns.push({ task, input, listResult, toolResult });
      const id = `response_${turns.length}`;
      const item = reply && !listResult ? toolCall(body.tools, 'list_delegations', reply.callId + '_list', {})
        : reply && !toolResult ? toolCall(body.tools, 'notify_parent', reply.callId, { message: reply.message, reply_to: reply.ref, delivery: 'queue' }) : {
        type: 'message', role: 'assistant', id: `message_${id}`,
        content: [{ type: 'output_text', text: `Done: ${task}` }],
      };
      const events = [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id, usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    } catch (error) {
      res.writeHead(422).end(error.message);
    }
  });
  t.after(async () => {
    await Promise.all(owners.map(async owner => {
      const endpoint = await readJson(join(directory(owner), 'endpoint.json'), null);
      if (endpoint) await call(endpoint, { operation: 'shutdown' }, 3000).catch(() => {});
    }));
    await Promise.all(processes.map(async ({ child, exited }) => {
      await Promise.race([exited, delay(4000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }));
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await writeFile(join(cwd, 'config.toml'), `model = "gpt-5.5"
model_provider = "fixture"
check_for_update_on_startup = false
web_search = "disabled"

[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0

[features]
apps = false
enable_request_compression = false
`);
  const env = {
    ...process.env, CODEX_HOME: cwd, CODEX_SUBAGENTS_STATE_DIR: state,
    CODEX_SUBAGENTS_CODEX_COMMAND: command, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
    NODE_OPTIONS: `--require ${JSON.stringify(networkGuard)}`,
  };
  for (const key of Object.keys(env)) {
    if (/(_API_KEY|_AUTH_TOKEN|_PROXY)$/i.test(key) && !/^no_proxy$/i.test(key)) delete env[key];
  }
  const endpointFor = owner => ensureBroker(owner, cwd, {
    directory: directory(owner), timeoutMs: 10000,
    async spawnHelper() {
      const child = spawn(process.execPath, [bridge, 'serve', owner], { cwd, env, windowsHide: true, stdio: 'ignore' });
      processes.push({ child, exited: new Promise(resolve => child.once('close', resolve)) });
      await once(child, 'spawn');
    },
  });

  const [ownerA, ownerB] = owners;
  await Promise.all(owners.map(owner => recordClaudePresence(directory(owner), { state: 'idle', instance: owner })));
  const [a, b] = await Promise.all(owners.map(endpointFor));
  const originalName = '通信测试';
  const first = await request(a, 'spawn_agent', { cwd, message: seed, name: originalName, context_mode: 'none' }, 'a-first');
  const target = `codex://threads/${first.thread_id}`;
  assert.ok(first.thread_id && first.delegation_ref);
  await confirmCompletion(a, first, seed);
  const warm = await request(b, 'spawn_agent', { cwd, message: warmup, context_mode: 'none' }, 'b-warmup');
  assert.notEqual(warm.thread_id, first.thread_id);
  await confirmCompletion(b, warm, warmup);

  assert.equal((await request(a, 'health')).ready, true);
  replies.set(followB, { callId: 'call_reply_to_a', ref: first.delegation_ref, message: 'Native reply from B to A.' });
  const second = await request(b, 'followup_task', { target, message: followB }, 'b-shared');
  assert.equal(second.thread_id, first.thread_id);
  assert.ok(second.delegation_ref && second.delegation_ref !== first.delegation_ref);
  await confirmCompletion(b, second, followB);
  const replyTarget = await confirmReply(b, ownerA, replies.get(followB), first.thread_id, originalName);

  const aAgain = await endpointFor(ownerA);
  assert.notEqual(aAgain.token, a.token);
  assert.equal((await request(b, 'health')).ready, true);
  replies.set(followA, { callId: 'call_reply_to_b', ref: second.delegation_ref, message: 'Native reply from A to B.' });
  const third = await request(aAgain, 'followup_task', { target: replyTarget, message: followA }, 'a-shared');
  assert.equal(third.thread_id, first.thread_id);
  assert.equal(third.agent_id, first.agent_id);
  await confirmCompletion(aAgain, third, followA);
  await confirmReply(aAgain, ownerB, replies.get(followA), first.thread_id);
  assert.equal(await readJson(join(directory(ownerB), 'endpoint.json'), null), null);

  assert.deepEqual(turns.map(({ task }) => task), [seed, warmup, followB, followB, followB, followA, followA, followA]);
  for (const [task, history] of [[followB, [seed, followB]], [followA, [seed, followB, followA]]]) {
    const { input } = turns.find(turn => turn.task === task);
    assert.deepEqual(input.flatMap(text => tasks.filter(candidate => text?.includes(candidate))), history);
    const { listResult, toolResult } = turns.findLast(turn => turn.task === task);
    const listed = JSON.stringify(listResult.output);
    assert.ok(listed.includes(replies.get(task).ref) && listed.includes(history.at(-2)), 'the previous delegation is discoverable by task');
    assert.match(JSON.stringify(toolResult.output), /queued/);
  }
});

async function request(endpoint, operation, args = {}, requestId) {
  const result = await call(endpoint, { operation, args, requestId });
  assert.ok(result.error == null, JSON.stringify(result.error));
  return result;
}

async function confirmCompletion(endpoint, agent, task) {
  const result = await request(endpoint, 'wait', { timeout_ms: 10000 }, `wait-${agent.delegation_ref}`);
  assert.deepEqual(result.events?.map(({ kind, agent_id, result }) => ({ kind, agent_id, result })), [
    { kind: 'completed', agent_id: agent.agent_id, result: `Done: ${task}` },
  ], JSON.stringify(result));
  const confirmation = await request(endpoint, 'confirm', { delivery_ids: [result.delivery_id] });
  assert.deepEqual(confirmation.confirmed, [result.delivery_id]);
}

async function confirmReply(endpoint, to, { ref, message }, threadId, label = threadId.slice(0, 8)) {
  const { relay } = await request(endpoint, 'observe', { relay: true });
  assert.ok(relay, 'Claude did not receive a relay to send.');
  assert.deepEqual({ to: relay.to, message: relay.message }, { to, message: `[Codex · ${label} · ${ref}]\nthread_id: ${threadId}\n\n${message}` });
  const receipt = await request(endpoint, 'relay_finish', { id: relay.id, claimToken: relay.claimToken, status: 'sent' });
  assert.equal(receipt.status, 'sent');
  return relay.message.split('\n')[1].slice('thread_id: '.length);
}

function toolCall(tools, name, callId, args) {
  const argumentsJson = JSON.stringify(args);
  for (const tool of tools) {
    if (tool.type === 'namespace' && tool.tools.some(entry => entry.name === name)) {
      return { type: 'function_call', call_id: callId, name, namespace: tool.name, arguments: argumentsJson };
    }
    if (tool.type === 'function' && (tool.name === name || tool.name.endsWith('__' + name))) {
      return { type: 'function_call', call_id: callId, name: tool.name, arguments: argumentsJson };
    }
  }
  throw new Error('Claude notification tool is missing from the model request.');
}
