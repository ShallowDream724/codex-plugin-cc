import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir, copyFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { messageDeliveries } from '../hooks/delivery.js';
import { call } from '../runtime/bridge.mjs';

const cli = process.env.CODEX_SUBAGENTS_TEST_CLAUDE;
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./fixtures/offline-network-guard.cjs', import.meta.url));
const toolName = (name) => `mcp__codex-subagents__${name}`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const retiredModel = 'gpt-6.1-astra';
const replacementModel = 'gpt-6.2-astra';
const continuationMessage = 'OFFLINE_CONTINUE_ORIGINAL_THREAD';

async function installedHostHashes() {
  const hashes = {};
  // Read-only evidence for the entry point and the locally audited API modules.
  for (const file of [path.basename(cli), 'chunk-nw686kdq.js', 'chunk-rhpppw15.js', 'chunk-9grc6xh0.js']) {
    try { hashes[file] = createHash('sha256').update(await readFile(path.join(path.dirname(cli), file))).digest('hex'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return hashes;
}

function isolatedEnv(directory, port) {
  const env = {};
  // Deliberately exclude all credentials, OAuth/provider selections and proxies.
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'Path', 'COMSPEC', 'PATHEXT', 'CLAUDE_CODE_GIT_BASH_PATH']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, HOME: directory, USERPROFILE: directory, APPDATA: path.join(directory, 'appdata'), LOCALAPPDATA: path.join(directory, 'localappdata'),
    CLAUDE_CONFIG_DIR: path.join(directory, 'config'), ANTHROPIC_API_KEY: 'offline-integration-dummy-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    NODE_OPTIONS: `--require="${guard.replaceAll('\\', '/')}"`, CODEX_SUBAGENTS_NODE_COMMAND: process.execPath,
    CODEX_SUBAGENTS_CODEX_COMMAND: fixture, CODEX_SUBAGENTS_STATE_DIR: path.join(directory, 'state'),
    ENABLE_TOOL_SEARCH: 'false',
  };
}

function results(messages) {
  return messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((block) => block.type === 'tool_result').map((block) => {
      const content = typeof block.content === 'string' ? block.content : (block.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      const text = content.split('\n\n<system-reminder>', 1)[0];
      try { return JSON.parse(text); } catch {
        try { return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { return null; }
      }
    }).filter(Boolean);
}

function promptDeliveries(messages) {
  return messages.filter(message => message.role === 'user').flatMap(message => {
    if (!Array.isArray(message.content)) return messageDeliveries(message, { prompt: true });
    return message.content.flatMap(part => {
      if (part.type === 'text') return messageDeliveries({ content: [part] }, { prompt: true });
      // 2.1.326 attaches plugin notifications to a tool result on the API wire.
      if (part.type !== 'tool_result' || typeof part.content !== 'string') return [];
      const frames = part.content.matchAll(/\n<system-reminder>\nNote from the codex-subagents plugin, not from the user:\n([^]*?)\n<\/system-reminder>/g);
      return [...frames].flatMap(match => messageDeliveries({ content: match[1] }, { prompt: true }));
    });
  });
}

function sse(res, index, call) {
  const write = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  write('message_start', { type: 'message_start', message: { id: `offline-msg-${index}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
  if (call) {
    write('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `offline-tool-${index}`, name: toolName(call.name), input: {} } });
    write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
  } else {
    write('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OFFLINE_HOST_COMPLETED' } });
  }
  write('content_block_stop', { type: 'content_block_stop', index: 0 });
  write('message_delta', { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
  write('message_stop', { type: 'message_stop' });
  res.end();
}

async function startProvider(contextMode) {
  const checkModelRecovery = contextMode === 'none';
  let count = 0, failure, resumedHost = false, initialCompletionSequence;
  const names = [], completedDeliveryIds = new Set();
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      if (!req.url?.startsWith('/v1/messages')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
      if (checkModelRecovery && count === 0 && !resumedHost) {
        const schema = body.tools?.find(tool => tool.name === toolName('followup_task'))?.input_schema;
        assert.ok(schema, 'the Claude API request must include the native followup_task schema');
        assert.deepEqual(Object.keys(schema.properties).sort(), ['message', 'target']);
        assert.deepEqual([...schema.required].sort(), ['message', 'target']);
        assert.equal(schema.additionalProperties, false);
      }
      const messages = body.messages || [];
      const values = results(messages);
      const latest = values.at(-1);
      const errors = values.filter(value => value.error);
      const canHaveRecoveryError = checkModelRecovery && (resumedHost || count >= 5);
      assert.ok(errors.length === 0 || canHaveRecoveryError && errors.length === 1 && errors[0].error.code === 'agent_model_unavailable',
        `Unexpected native plugin tool errors: ${JSON.stringify(errors.map(value => value.error))}`);
      const agent = values.find((value) => value.agent_id && value.thread_id);
      const deliveries = [...values, ...promptDeliveries(messages)];
      const events = deliveries.flatMap(value => value.events || []);
      const question = events.find((event) => event.kind === 'question');
      const complete = events.find((event) => event.kind === 'completed');
      for (const value of deliveries) if (value.delivery_id && value.events?.some(event => event.kind === 'completed')) completedDeliveryIds.add(value.delivery_id);
      let call;
      if (resumedHost) {
        if (count === 0) call = { name: 'wait_agent', input: { timeout_ms: 0 } };
        else {
          assert.equal(latest?.idle, true, 'resumed host wait must report idle');
          assert.deepEqual(latest.events, [], 'resumed host must not replay an acknowledged completion');
          assert.equal(count, 1, 'recovery must finish after one bounded wait');
        }
      }
      else if (count === 0) call = { name: 'spawn_agent', input: { name: 'offline-worker', message: 'OFFLINE_DELEGATED_TASK', context_mode: contextMode, model: checkModelRecovery ? retiredModel : replacementModel, reasoning_effort: 'high' } };
      else if (count === 1) {
        const shapes = (body.messages || []).flatMap((message) => Array.isArray(message.content) ? message.content : []).filter((block) => block.type === 'tool_result').map((block) => ({ is_error: block.is_error, contentType: typeof block.content, blockTypes: Array.isArray(block.content) ? block.content.map((part) => part.type) : undefined }));
        assert.ok(agent, `spawn result must traverse the native host (parsed keys: ${JSON.stringify(values.map((value) => Object.keys(value)))}; shapes: ${JSON.stringify(shapes)}; registered plugin tool count: ${(body.tools || []).filter((tool) => tool.name?.includes('codex')).length})`);
        assert.equal(agent.reasoning_effort, 'high', 'the spawn result must report the requested effort');
        // The host can append the question alongside the spawn result. An
        // acknowledged question will not wake another wait before we answer.
        call = { name: 'wait_agent', input: { timeout_ms: question ? 0 : 5000 } };
      }
      else if (count === 2) {
        assert.equal(events.filter(event => event.kind === 'question').length, 1, 'the host must deliver the question exactly once via append or wait');
        call = { name: 'answer_agent', input: { target: question.agent_id, request_id: question.request_id, answer: { answers: { choice: { answers: ['Proceed'] } } } } };
      }
      else if (count === 3) call = { name: 'wait_agent', input: {} };
      else if (count === 4) {
        assert.ok(complete, `wait must return synthetic completion (latest result: ${JSON.stringify(latest)})`);
        assert.equal(complete.result, 'OFFLINE_CODEX_COMPLETED');
        initialCompletionSequence = complete.seq;
        if (checkModelRecovery) call = { name: 'followup_task', input: { target: agent.agent_id, message: continuationMessage } };
      } else if (count === 5) {
        const error = latest?.error;
        assert.equal(error?.code, 'agent_model_unavailable', 'the real host must forward the structured tool error to the provider');
        assert.equal(error.reason, 'model_not_listed');
        assert.equal(error.model, retiredModel);
        assert.equal(error.agent_id, agent.agent_id);
        assert.equal(error.thread_id, agent.thread_id);
        assert.equal(error.model_turn_started, false);
        assert.equal(error.turn_id, undefined);
        assert.deepEqual([...error.available_models].sort(), [replacementModel, 'gpt-6.2-sol']);
        assert.equal(error.recommended_model, replacementModel);
        assert.ok(Array.isArray(error.recovery_choices), 'the provider must receive selectable recovery targets');
        assert.deepEqual(error.recovery_choices.map(choice => choice.model).sort(), [replacementModel, 'gpt-6.2-sol']);
        const chosen = error.recovery_choices.find(choice => choice.model === error.recommended_model);
        assert.equal(typeof chosen.target, 'string');
        assert.ok(chosen.target && chosen.target !== agent.agent_id);
        call = { name: 'followup_task', input: { target: chosen.target, message: continuationMessage } };
      } else if (count === 6) {
        assert.equal(latest?.agent_id, agent.agent_id, 'the selected option must continue the registered agent');
        assert.equal(latest.thread_id, agent.thread_id, 'the selected option must continue the native thread');
        assert.equal(latest.model, replacementModel);
        call = { name: 'wait_agent', input: {} };
      } else {
        assert.equal(count, 7);
        const recovered = events.find(event => event.kind === 'completed' && event.seq > initialCompletionSequence);
        assert.equal(recovered?.result, 'OFFLINE_CODEX_RECOVERED', `native host returned events ${JSON.stringify(events)}`);
        assert.equal(recovered.agent_id, agent.agent_id);
      }
      names.push(call?.name || 'final');
      sse(res, resumedHost ? `recovery-${count++}` : count++, call);
    } catch (error) {
      failure = error;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Offline fixture assertion failed.' } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, names, completedDeliveryIds,
    beginHostResume: () => { resumedHost = true; count = 0; names.length = 0; },
    check: () => { if (failure) throw failure; } };
}

async function runChild(args, options, timeoutMs = 60000) {
  const native = path.extname(args[0]).toLowerCase() === '.exe';
  const child = spawn(native ? args[0] : process.execPath, native ? args.slice(1) : args, { ...options, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderrBytes = 0, stderrTail = '';
  child.stdout.on('data', (chunk) => { if (stdout.length < 2_000_000) stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderrBytes += chunk.length; stderrTail = (stderrTail + chunk).slice(-3000); });
  child.stdin.end();
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Offline Claude integration timed out (${stderrBytes} stderr bytes).`)); }, timeoutMs);
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderrBytes, diagnostic: stderrTail.match(/(?:Error|error):[^\r\n]{0,300}/)?.[0] || '' }));
    });
  } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
}

async function cleanupBrokers(base) {
  const dirs = await readdir(base, { withFileTypes: true }).catch(() => []);
  for (const dir of dirs.filter((item) => item.isDirectory() && /^[a-f0-9]{32}$/.test(item.name))) {
    const endpoint = await readFile(path.join(base, dir.name, 'endpoint.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (!endpoint) continue;
    await call(endpoint, { operation: 'shutdown' }, 2000).catch(() => {});
    for (let attempt = 0; attempt < 30; attempt++) {
      try { process.kill(endpoint.pid, 0); } catch { break; }
      await pause(50);
    }
  }
  const frames = await readFile(path.join(base, 'fake-codex.jsonl'), 'utf8').then((text) => text.trim().split('\n').map(JSON.parse)).catch(() => []);
  for (const pid of frames.filter((frame) => frame.kind === 'started').map((frame) => frame.pid)) {
    let exited = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      try { process.kill(pid, 0); } catch { exited = true; break; }
      await pause(50);
    }
    assert.ok(exited, 'the test-owned fake Codex process must stop after broker shutdown');
  }
}

function syntheticTranscript(sessionId, cwd, large = false) {
  const rows = [];
  let parentUuid = null, tick = 0;
  const add = (type, fields) => {
    const row = { parentUuid, isSidechain: false, userType: 'external', cwd, sessionId, version: '2.1.303', uuid: randomUUID(), timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(), type, ...fields };
    rows.push(row); parentUuid = row.uuid; return row.uuid;
  };
  if (large) {
    for (let index = 0; index < 4202; index++) {
      const role = index % 2 ? 'assistant' : 'user';
      const text = `OFFLINE_WINDOW_MESSAGE_${index}`;
      add(role, { message: role === 'user' ? { role, content: text } : { id: `window-${index}`, type: 'message', role, content: [{ type: 'text', text }], model: 'offline', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    }
    return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  }
  add('user', { message: { role: 'user', content: 'OFFLINE_ORIGINAL_DISCARDED' } });
  const retained = add('assistant', { message: { id: 'retained', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OFFLINE_EXPLICIT_PRESERVED' }], model: 'offline', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
  for (let index = 1; index <= 5; index++) {
    const boundary = randomUUID();
    add('system', { uuid: boundary, subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 100, preservedMessages: { anchorUuid: boundary, uuids: [retained] } } });
    add('user', { isCompactSummary: true, isMeta: false, message: { role: 'user', content: `OFFLINE_SUMMARY_${index}` } });
    add('assistant', { message: { id: `old-${index}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: index === 5 ? 'OFFLINE_CURRENT_RESPONSE' : `OFFLINE_DISCARDED_RESPONSE_${index}` }], model: 'offline', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
  }
  add('user', { message: { role: 'user', content: 'OFFLINE_NEW_MESSAGE. Earlier we discussed .claude/settings.json.' } });
  add('assistant', { message: { id: 'historical-tool', type: 'message', role: 'assistant', content: [
    { type: 'tool_use', id: 'offline-read', name: 'Read', input: { file_path: 'OFFLINE_TOOL_INPUT_MARKER' } },
    { type: 'tool_use', id: 'offline-second-read', name: 'Read', input: { file_path: 'OFFLINE_SECOND_TOOL_INPUT' } },
  ], model: 'offline', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } } });
  add('user', { message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'offline-read', content: 'x'.repeat(16000) + 'OFFLINE_LONG_TOOL_RESULT_TAIL' },
    { type: 'tool_result', tool_use_id: 'offline-second-read', content: 'OFFLINE_SECOND_TOOL_RESULT' },
  ] } });
  add('assistant', { message: { id: 'pre-resume-final', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OFFLINE_READY_TO_RESUME' }], model: 'offline', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

test('real Claude host runs native hook capture and local Codex question lifecycle offline', { skip: !cli, timeout: 270000 }, async (t) => {
  assert.ok(path.isAbsolute(cli), 'CODEX_SUBAGENTS_TEST_CLAUDE must be an absolute path to cli.js or claude.exe');
  const installationBefore = await installedHostHashes();
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'codex-host-offline-'));
  const transportOnly = process.env.CODEX_SUBAGENTS_TEST_TRANSPORT_ONLY === '1';
  try {
    for (const scenario of transportOnly ? ['plain'] : ['plain', 'compacted', 'large']) {
      const compacted = scenario === 'compacted', inheritedContext = scenario !== 'plain';
      let succeeded = false;
      await t.test(compacted ? 'five compaction boundaries retain available effective context' : inheritedContext ? '4202 historical messages respect the host 4096 record cap' : 'native followup model recovery and acknowledgement survive Claude session resume', { timeout: 90000 }, async (scenarioTest) => {
      const directory = path.join(temporary, scenario);
      await mkdir(directory, { recursive: true });
      const provider = await startProvider(inheritedContext ? 'available' : 'none');
      const env = isolatedEnv(directory, provider.port);
      env.CODEX_SUBAGENTS_CODEX_COMMAND = path.join(directory, 'fake-codex.mjs');
      await copyFile(fixture, env.CODEX_SUBAGENTS_CODEX_COMMAND);
      await chmod(env.CODEX_SUBAGENTS_CODEX_COMMAND, 0o700);
      const sessionId = randomUUID();
      const args = [cli, '-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-6', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--plugin-dir', root, '--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions', '--system-prompt', 'Run the local offline integration fixture.'];
      let transcriptRows = [];
      if (inheritedContext) {
        const transcript = path.join(directory, `${sessionId}.jsonl`);
        const content = syntheticTranscript(sessionId, directory, scenario === 'large');
        transcriptRows = content.trim().split('\n').map(JSON.parse);
        await writeFile(transcript, content);
        args.push('--resume', transcript, '--fork-session');
      } else args.push('--session-id', sessionId);
      args.push('OFFLINE_HOST_USER_REQUEST');
      try {
        const result = await runChild(args, { cwd: directory, env });
        provider.check();
        assert.equal(result.code, 0, `isolated Claude must exit successfully (${result.stderrBytes} stderr bytes; ${result.diagnostic})`);
        assert.ok(result.stdout.includes('OFFLINE_HOST_COMPLETED'), 'host must reach the final synthetic response');
        assert.deepEqual(provider.names, ['spawn_agent', 'wait_agent', 'answer_agent', 'wait_agent', ...(inheritedContext ? [] : ['followup_task', 'followup_task', 'wait_agent']), 'final']);
        const frames = (await readFile(path.join(env.CODEX_SUBAGENTS_STATE_DIR, 'fake-codex.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        const stateDirs = (await readdir(env.CODEX_SUBAGENTS_STATE_DIR, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^[a-f0-9]{32}$/.test(entry.name));
        assert.equal(stateDirs.length, 1, 'one isolated Claude session must own this scenario');
        const stateDirectory = path.join(env.CODEX_SUBAGENTS_STATE_DIR, stateDirs[0].name);
        const saved = JSON.parse(await readFile(path.join(stateDirectory, 'agents.json'), 'utf8'));
        assert.ok(provider.completedDeliveryIds.size > 0, 'completion must traverse the native host with its delivery ID');
        assert.ok(!saved.pendingEvents.some(event => event.kind === 'completed'), 'native session.append must acknowledge the delivered completion before host exit');
        for (const id of provider.completedDeliveryIds) {
          const receiptPath = path.join(stateDirectory, 'deliveries', 'batches', createHash('sha256').update(id).digest('hex') + '.json');
          assert.equal(JSON.parse(await readFile(receiptPath, 'utf8')).status, 'acknowledged', 'the final append must persist its exact completion delivery acknowledgement');
        }
        const history = frames.find((frame) => frame.method === 'thread/inject_items')?.params.items;
        assert.equal(frames.find(frame => frame.method === 'turn/start')?.params.effort, 'high', 'the first native turn must use the effort requested through the Claude tool');
        assert.ok(frames.some((frame) => frame.id === 1000 && frame.result?.answers?.choice?.answers?.[0] === 'Proceed'), 'answer_agent must reply to the Codex server request');
        if (inheritedContext) {
          assert.ok(Array.isArray(history), 'native session.messages snapshot must reach Codex thread/inject_items');
          const inherited = JSON.stringify(history);
          const stats = saved.agents[0].snapshot.stats;
          assert.equal(stats.inputMessages, history.length - 1, 'each fixture API message must remain one history item plus the notice');
          assert.ok(stats.inputMessages <= 4096, 'inheritance must stay within the public host API limit');
          assert.equal(stats.scope, 'host_available');
          assert.equal(stats.hostMessageLimit, 4096);
          assert.equal(saved.agents[0].snapshot.complete, undefined, 'available context must not claim complete inheritance');
          const hostRoles = history.slice(1).reduce((counts, item) => { counts[item.role]++; return counts; }, { user: 0, assistant: 0 });
          const synthetic = transcriptRows.reduce((counts, row) => { if (row.type === 'user' || row.type === 'assistant') counts[row.type]++; else if (row.subtype === 'compact_boundary') counts.system_boundary++; return counts; }, { user: 0, assistant: 0, system_boundary: 0 });
          scenarioTest.diagnostic(JSON.stringify({ scenario, synthetic, hostApi: { messages: stats.inputMessages, ...hostRoles }, injectedHistoryItems: history.length, noticeItems: 1, toolUses: stats.toolUses, toolResults: stats.toolResults }));
          assert.ok(inherited.includes('OFFLINE_HOST_USER_REQUEST'), 'current user message must be inherited');
          if (compacted) {
            for (const marker of ['OFFLINE_SUMMARY_5', 'OFFLINE_EXPLICIT_PRESERVED', 'OFFLINE_NEW_MESSAGE. Earlier we discussed .claude/settings.json.', 'OFFLINE_TOOL_INPUT_MARKER', 'OFFLINE_LONG_TOOL_RESULT_TAIL', 'OFFLINE_SECOND_TOOL_INPUT', 'OFFLINE_SECOND_TOOL_RESULT']) assert.ok(inherited.includes(marker), `effective snapshot must preserve ${marker}`);
            for (const marker of ['OFFLINE_ORIGINAL_DISCARDED', ...[1, 2, 3, 4].map((index) => `OFFLINE_SUMMARY_${index}`), ...[1, 2, 3, 4].map((index) => `OFFLINE_DISCARDED_RESPONSE_${index}`)]) assert.ok(!inherited.includes(marker), `effective snapshot must exclude ${marker}`);
            assert.equal(stats.toolResults, 2, 'two results in one user message remain two result blocks');
            assert.ok(stats.toolUses >= 2, 'two calls in one assistant message remain separate tool blocks');
          } else {
            assert.ok(!inherited.includes('OFFLINE_WINDOW_MESSAGE_0"'), 'the host-limited earliest message must be absent');
            for (const index of [2100, 4201]) assert.ok(inherited.includes(`OFFLINE_WINDOW_MESSAGE_${index}`), `available snapshot must retain message ${index}`);
          }
        } else {
          assert.equal(history, undefined, 'context_mode none must not inject context');
          const threadStarts = frames.filter(frame => frame.method === 'thread/start');
          const turns = frames.filter(frame => frame.method === 'turn/start');
          assert.equal(threadStarts.length, 1, 'replacement must not start a new thread');
          assert.equal(saved.agents.length, 1, 'replacement must keep one registered agent');
          assert.equal(saved.agents[0].model, replacementModel);
          assert.ok(!saved.agents[0].modelRecovery, 'a successful replacement must consume the recovery gate');
          assert.deepEqual(turns.map(frame => [frame.params.threadId, frame.params.model]), [[saved.agents[0].threadId, retiredModel], [saved.agents[0].threadId, replacementModel]]);
          assert.equal(saved.agents[0].lastDelegationRef, 'D2');
          assert.deepEqual(turns[1].params.input.map(item => item.text), ['[Message from Claude]\n\n[Claude delegation D2]\n\n' + continuationMessage]);
          const turnStarts = turns.length;
          provider.beginHostResume();
          const resumed = await runChild([...args.slice(0, -3), '--resume', sessionId, 'OFFLINE_HOST_RECOVERY_REQUEST'], { cwd: directory, env }, 30000);
          provider.check();
          assert.equal(resumed.code, 0, `resumed isolated Claude must exit successfully (${resumed.stderrBytes} stderr bytes; ${resumed.diagnostic})`);
          assert.ok(resumed.stdout.includes('OFFLINE_HOST_COMPLETED'), 'resumed host must reach the final synthetic response');
          assert.deepEqual(provider.names, ['wait_agent', 'final']);
          const resumedFrames = (await readFile(path.join(env.CODEX_SUBAGENTS_STATE_DIR, 'fake-codex.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
          assert.equal(resumedFrames.filter(frame => frame.method === 'turn/start').length, turnStarts, 'resuming the same host session must not dispatch another Codex task');
          const resumedStateDirs = (await readdir(env.CODEX_SUBAGENTS_STATE_DIR, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^[a-f0-9]{32}$/.test(entry.name));
          assert.deepEqual(resumedStateDirs.map(entry => entry.name), stateDirs.map(entry => entry.name), 'resume must reuse the same isolated owner state');
          const resumedState = JSON.parse(await readFile(path.join(stateDirectory, 'agents.json'), 'utf8'));
          assert.ok(!resumedState.pendingEvents.some(event => event.kind === 'completed'), 'same-session recovery must keep the acknowledged completion cleared');
          scenarioTest.diagnostic(JSON.stringify({ scenario, nativeAppendAcknowledged: provider.completedDeliveryIds.size, resumedIdle: true, turnStartsBefore: turnStarts, turnStartsAfter: resumedFrames.filter(frame => frame.method === 'turn/start').length }));
        }
        succeeded = true;
      } finally {
        await cleanupBrokers(env.CODEX_SUBAGENTS_STATE_DIR);
        provider.server.closeAllConnections();
        await new Promise((resolve) => provider.server.close(resolve));
      }
      });
      if (!succeeded) break; // Diagnose plain startup before spending time on recovery.
    }
  } finally {
    assert.deepEqual(await installedHostHashes(), installationBefore, 'installed host file hashes must remain unchanged');
    assert.equal(path.dirname(path.resolve(temporary)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temporary).startsWith('codex-host-offline-'));
    await rm(temporary, { recursive: true, force: true });
  }
});
