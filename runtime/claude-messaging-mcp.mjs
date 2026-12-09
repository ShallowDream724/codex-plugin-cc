#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { call, ensureBroker } from './bridge.mjs';
import { claudeMessagingScope, claudeMessagingServer } from './claude-messaging.mjs';
import { parentNotificationTools } from './parent-notification.mjs';

const protocols = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const toolResult = (body, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(body) }], ...(isError ? { isError } : {}) });
const invalidThread = () => toolResult({ error: { code: 'invalid_coordination_thread', message: 'Claude coordination is available only in the Codex thread connected to this Claude session.' } }, true);

function invocationContext(meta, expectedThread) {
  if (!record(meta)) return null;
  let turn = meta['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { return null; }
  }
  const threads = [meta.threadId, turn?.thread_id].filter(value => value !== undefined);
  // The native MCP server, not the tool arguments, supplies the caller's
  // identity. Descendants can inherit the config but may not use its grant.
  if (!threads.length || threads.some(value => value !== expectedThread)) return null;
  const turns = [meta.turnId, turn?.turn_id].filter(value => value !== undefined);
  const [turnId] = turns;
  if (turns.some(value => !validId(value) || value !== turnId)) return null;
  const callId = validId(meta.callId) ? meta.callId : randomUUID();
  const requestId = `child-coordination:${createHash('sha256').update(JSON.stringify([expectedThread, turnId, callId])).digest('hex')}`;
  return { requestId, ...(turnId ? { turnId } : {}) };
}

export function createClaudeMessagingHandler({ owner, grant, cwd = process.cwd(), getEndpoint = ensureBroker, request = call }) {
  const scope = claudeMessagingScope(grant);
  const specs = parentNotificationTools.filter(tool => scope.tools.includes(tool.name));
  const tools = specs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  async function submit(body) {
    const current = await getEndpoint(owner, cwd);
    let result;
    try { result = await request(current, body, 15000); }
    catch { /* Reconnect through the owner service lock and replay the same receipt. */ }
    if (result && result.error?.code !== 'helper_restarting') return result;
    const restored = await getEndpoint(owner, cwd);
    return request(restored, body, 15000);
  }

  return async ({ method, params }) => {
    if (method === 'initialize') return {
      protocolVersion: protocols.has(params?.protocolVersion) ? params.protocolVersion : '2025-11-25',
      capabilities: { tools: {} }, serverInfo: { name: claudeMessagingServer, version: '1.0.0' },
    };
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools };
    if (method !== 'tools/call') throw Object.assign(new Error('Method not found'), { rpcCode: -32601 });
    if (!tools.some(tool => tool.name === params?.name) || !record(params.arguments ?? {})) {
      throw Object.assign(new Error('Invalid Claude coordination tool or arguments'), { rpcCode: -32602 });
    }
    const context = invocationContext(params._meta, scope.threadId);
    if (!context) return invalidThread();
    const { requestId, turnId } = context;
    try {
      const result = await submit({ operation: 'child_coordination', requestId,
        args: { grant, tool: params.name, arguments: params.arguments ?? {}, ...(turnId ? { turnId } : {}) } });
      const sendFailed = params.name === 'notify_parent' && !['queued', 'sent'].includes(result.status);
      return toolResult(result, !!result.error || sendFailed);
    } catch (error) {
      return toolResult({ error: { code: error.code || 'coordination_unavailable', message: 'The Claude session helper could not confirm the coordination request.' } }, true);
    }
  };
}

export function serveClaudeMessagingStdio(handle, { input = process.stdin, output = process.stdout } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const send = frame => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      send({ id: null, error: { code: -32600, message: 'Invalid request' } }); return;
    }
    if (message.id === undefined) return;
    void handle(message).then(result => send({ id: message.id, result }), error => {
      send({ id: message.id, error: { code: error.rpcCode || -32603, message: error.rpcCode ? error.message : 'Internal error' } });
    });
  });
  return lines;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { CODEX_SUBAGENTS_COORDINATION_OWNER: owner, CODEX_SUBAGENTS_COORDINATION_GRANT: grant } = process.env;
  serveClaudeMessagingStdio(createClaudeMessagingHandler({ owner, grant }));
}
