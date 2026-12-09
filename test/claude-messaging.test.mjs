import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { AppServerClient } from '../runtime/appserver-client.mjs';
import { runtimeSignature } from '../runtime/bridge.mjs';
import { claudeMessagingServer, verifyClaudeMessagingGrant, withClaudeMessaging } from '../runtime/claude-messaging.mjs';
import { createClaudeMessagingHandler } from '../runtime/claude-messaging-mcp.mjs';
import { ensureDirectory, ownerDirectory, writeJson } from '../runtime/storage.mjs';

const configKey = `mcp_servers.${claudeMessagingServer}`;
const fixtures = ['notify_parent', 'list_delegations'];
const testOwner = 'isolated-claude-session';
const testThread = '12345678-1234-4234-8234-123456789abc';
const token = 'isolated-test-bearer';

async function isolated(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-claude-messaging-'));
  const previous = process.env.CODEX_SUBAGENTS_STATE_DIR;
  const cleanup = [];
  process.env.CODEX_SUBAGENTS_STATE_DIR = join(cwd, 'state');
  t.after(async () => {
    for (const stop of cleanup.reverse()) await stop();
    if (previous === undefined) delete process.env.CODEX_SUBAGENTS_STATE_DIR;
    else process.env.CODEX_SUBAGENTS_STATE_DIR = previous;
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  return { cwd, defer: stop => cleanup.push(stop) };
}

async function localhost(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

async function receiveJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function localBroker(t, operation) {
  const signature = await runtimeSignature();
  const port = await localhost(t, async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(403).end(); return; }
    try {
      const body = await receiveJson(req);
      const result = body.operation === 'health' ? { ready: true, ...signature } : await operation(body);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  const directory = ownerDirectory(testOwner);
  await ensureDirectory(directory);
  await writeJson(join(directory, 'endpoint.json'), { token, port, ...signature });
}

test('resume config is scoped to its Claude owner, Codex thread and missing tools', async t => {
  const { cwd } = await isolated(t);
  const original = Object.freeze({ model_reasoning_effort: 'high' });
  assert.equal(await withClaudeMessaging(original, { tools: [] }), original);
  const configFor = (threadId, tools) => withClaudeMessaging(original, { owner: testOwner, threadId, tools, cwd });
  const [one, both] = await Promise.all([configFor(testThread, ['list_delegations']), configFor('another-thread', fixtures)]);
  assert.deepEqual(Object.keys(one), ['model_reasoning_effort', configKey]);
  assert.equal(one.model_reasoning_effort, 'high');
  assert.equal(one[configKey].command, process.execPath);
  const oneGrant = one[configKey].env.CODEX_SUBAGENTS_COORDINATION_GRANT;
  const bothGrant = both[configKey].env.CODEX_SUBAGENTS_COORDINATION_GRANT;
  const directory = ownerDirectory(testOwner);
  assert.equal(await verifyClaudeMessagingGrant(directory, oneGrant, 'list_delegations'), testThread);
  assert.equal(await verifyClaudeMessagingGrant(directory, bothGrant, 'notify_parent'), 'another-thread');
  await assert.rejects(verifyClaudeMessagingGrant(directory, oneGrant, 'notify_parent'), { code: 'invalid_coordination_grant' });
  await assert.rejects(verifyClaudeMessagingGrant(ownerDirectory('other-owner'), oneGrant, 'list_delegations'), { code: 'invalid_coordination_grant' });
  const changed = `${Buffer.from(JSON.stringify({ threadId: 'impostor', tools: ['list_delegations'] })).toString('base64url')}.${oneGrant.split('.')[1]}`;
  await assert.rejects(verifyClaudeMessagingGrant(directory, changed, 'list_delegations'), { code: 'invalid_coordination_grant' });
});

test('stdio rejects inherited config on another thread and uses only its owner endpoint', async t => {
  const { cwd, defer } = await isolated(t);
  const config = await withClaudeMessaging({}, { owner: testOwner, threadId: testThread, tools: fixtures, cwd });
  const calls = [];
  await localBroker(t, async body => {
    assert.equal(body.operation, 'child_coordination');
    const { tool, grant, arguments: args, turnId } = body.args;
    const threadId = await verifyClaudeMessagingGrant(ownerDirectory(testOwner), grant, tool);
    assert.equal(threadId, testThread);
    calls.push({ tool, args, turnId });
    return { status: 'sent' };
  });
  const spec = config[configKey];
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  defer(async () => { lines.close(); child.stdout.resume(); child.stdin.end(); await exited; });
  let id = 0;
  async function rpc(method, params) {
    const current = ++id;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: current, method, params })}\n`);
    const { value } = await messages.next();
    assert.ok(value, stderr || 'The coordination server closed before replying.');
    const response = JSON.parse(value);
    assert.equal(response.id, current);
    assert.ok(response.result, JSON.stringify(response.error));
    return response.result;
  }
  assert.deepEqual((await rpc('initialize', { protocolVersion: '2025-06-18' })).capabilities, { tools: {} });
  assert.deepEqual((await rpc('tools/list')).tools.map(tool => tool.name), fixtures);
  const args = { message: 'For Claude', reply_to: 'delegation-1', delivery: 'queue' };
  assert.equal((await rpc('tools/call', { name: 'notify_parent', arguments: args })).isError, true);
  assert.equal((await rpc('tools/call', { name: 'notify_parent', arguments: args, _meta: { threadId: 'inherited-thread' } })).isError, true);
  assert.equal((await rpc('tools/call', { name: 'notify_parent', arguments: args, _meta: { threadId: testThread, 'x-codex-turn-metadata': '{"thread_id":"inherited-thread"}' } })).isError, true);
  assert.deepEqual(calls, []);
  const result = await rpc('tools/call', { name: 'notify_parent', arguments: args,
    _meta: { callId: 'opaque-native-call', 'x-codex-turn-metadata': { thread_id: testThread, turn_id: 'native-turn' } } });
  assert.ok(!result.isError);
  assert.deepEqual(JSON.parse(result.content[0].text), { status: 'sent' });
  assert.deepEqual(calls, [{ tool: 'notify_parent', args, turnId: 'native-turn' }]);
});

test('a dropped confirmation retries the same receipt through the owning helper', async t => {
  const { cwd } = await isolated(t);
  const config = await withClaudeMessaging({}, { owner: testOwner, threadId: testThread, tools: fixtures, cwd });
  const grant = config[configKey].env.CODEX_SUBAGENTS_COORDINATION_GRANT;
  const probes = [], calls = [];
  const handle = createClaudeMessagingHandler({ owner: testOwner, grant, cwd,
    getEndpoint: async (owner, where) => { probes.push([owner, where]); return Math.min(probes.length, 2); },
    request: async (endpoint, body) => {
      calls.push({ endpoint, body });
      if (endpoint === 1) throw new Error('Closed socket');
      return { status: 'not_delivered', reason: 'Target is unavailable.' };
    },
  });
  const invocation = { method: 'tools/call', params: { name: 'notify_parent', arguments: { message: 'For Claude' },
    _meta: { threadId: testThread, turnId: 'native-turn', callId: 'native-call' } } };
  const result = await handle(invocation);
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), { status: 'not_delivered', reason: 'Target is unavailable.' });
  assert.deepEqual(probes, [[testOwner, cwd], [testOwner, cwd]]);
  assert.deepEqual(calls.map(call => call.endpoint), [1, 2]);
  assert.deepEqual(calls[0].body, calls[1].body);
  await handle(invocation);
  assert.deepEqual(calls[1], calls[2]);
  assert.equal(probes.length, 3);
});

test('native Codex discovers and calls recovered tools on a resumed legacy thread', {
  skip: !process.env.CODEX_SUBAGENTS_TEST_NATIVE, timeout: 40000,
}, async t => {
  const { cwd, defer } = await isolated(t);
  const responses = [];
  const calls = [];
  const fixtureMessage = { message: 'Recovered a legacy thread', reply_to: 'D1', delivery: 'queue' };
  const choices = [null, ['list_delegations', {}], ['notify_parent', fixtureMessage], null, null];
  const port = await localhost(t, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    try {
      const body = await receiveJson(req);
      const attempt = responses.push(body) - 1;
      const choice = choices[attempt];
      const item = choice ? functionOutput(body.tools, ...choice, attempt) : {
        type: 'message', role: 'assistant', id: `msg_${attempt}`, content: [{ type: 'output_text', text: 'Done' }],
      };
      const id = `response_${attempt}`;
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
  await writeFile(join(cwd, 'config.toml'), `model = "gpt-5.4"
model_provider = "fixture"
check_for_update_on_startup = false
web_search = "disabled"

[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0

[features]
apps = false
enable_request_compression = false
`);
  const childEnv = { ...process.env, CODEX_HOME: cwd, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
  for (const key of Object.keys(childEnv)) if (/(_API_KEY|_AUTH_TOKEN|_PROXY)$/i.test(key) && !/^no_proxy$/i.test(key)) delete childEnv[key];
  const startClient = async () => {
    const client = new AppServerClient({ cwd, env: childEnv, command: process.env.CODEX_SUBAGENTS_TEST_NATIVE });
    defer(() => client.close());
    await client.start();
    return client;
  };
  const runTurn = async (client, threadId, text) => {
    const completed = new Promise(resolve => {
      function listener({ method, params }) {
        if (method !== 'turn/completed' || params.threadId !== threadId) return;
        client.off('notification', listener);
        resolve(params.turn);
      }
      client.on('notification', listener);
    });
    await client.request('turn/start', { threadId, input: [{ type: 'text', text }] });
    const done = await completed;
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
  };
  const first = await startClient();
  const { thread } = await first.request('thread/start', { cwd, approvalPolicy: 'never', sandbox: 'danger-full-access' });
  await runTurn(first, thread.id, 'Seed an isolated legacy thread.');
  await first.close();
  await localBroker(t, async body => {
    assert.equal(body.operation, 'child_coordination');
    const { grant, tool, arguments: args, turnId } = body.args;
    assert.equal(await verifyClaudeMessagingGrant(ownerDirectory(testOwner), grant, tool), thread.id);
    assert.ok(turnId);
    calls.push({ tool, args });
    return tool === 'list_delegations' ? { delegations: [{ ref: 'D1' }] } : { status: 'queued' };
  });
  const config = await withClaudeMessaging({}, { owner: testOwner, threadId: thread.id, tools: fixtures, cwd });
  const resumed = await startClient();
  await resumed.request('thread/resume', { threadId: thread.id, cwd, approvalPolicy: 'never', sandbox: 'danger-full-access', config });
  const status = threadId => resumed.request('mcpServerStatus/list', { threadId, serverName: claudeMessagingServer, detail: 'toolsAndAuthOnly' });
  const { data } = await status(thread.id);
  assert.deepEqual(data.map(server => server.name), [claudeMessagingServer]);
  assert.deepEqual(Object.keys(data[0].tools).sort(), [...fixtures].sort());
  await runTurn(resumed, thread.id, 'Ask the local fixture to exercise restored tools.');
  const { thread: other } = await resumed.request('thread/start', { cwd, approvalPolicy: 'never', sandbox: 'danger-full-access' });
  assert.deepEqual((await status(other.id)).data, []);
  await runTurn(resumed, other.id, 'An unrelated thread in the same app-server.');
  assert.equal(responses.length, choices.length);
  assert.deepEqual(calls, [{ tool: 'list_delegations', args: {} }, { tool: 'notify_parent', args: fixtureMessage }]);
  assert.throws(() => functionOutput(responses.at(-1).tools, 'notify_parent', {}, 0), /Restored tool is absent/);
});

function functionOutput(tools, name, args, attempt) {
  for (const tool of tools) {
    if (tool.type === 'namespace' && tool.tools.some(entry => entry.name === name)) {
      return { type: 'function_call', call_id: `call_${attempt}`, name, namespace: tool.name, arguments: JSON.stringify(args) };
    }
    if (tool.type === 'function' && tool.name.endsWith(`__${name}`)) {
      return { type: 'function_call', call_id: `call_${attempt}`, name: tool.name, arguments: JSON.stringify(args) };
    }
  }
  throw new Error(`Restored tool is absent: ${name}`);
}
