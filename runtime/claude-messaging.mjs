import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { parentNotificationTools } from './parent-notification.mjs';
import { ensureDirectory, ownerDirectory, readJson, writeJson } from './storage.mjs';

export const claudeMessagingServer = 'claude_messaging';
const coordinationTools = new Set(parentNotificationTools.map(tool => tool.name));
const secretFile = 'coordination-secret.json';
const initializing = new Map();
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const validTools = tools => Array.isArray(tools) && tools.length > 0 && tools.length <= coordinationTools.size
  && new Set(tools).size === tools.length && tools.every(tool => coordinationTools.has(tool));

async function readMessagingSecret(path) {
  const saved = await readJson(path, null);
  if (saved && /^[a-f0-9]{64}$/.test(saved.key)) return Buffer.from(saved.key, 'hex');
  if (saved) throw new Error('Invalid stored Claude coordination secret.');
  return null;
}

async function ensureMessagingSecret(directory) {
  // The owner service lock serializes writers across helpers. Concurrent
  // thread resumption in that service must also share the same initial key.
  let pending = initializing.get(directory);
  if (!pending) {
    pending = (async () => {
      const path = join(directory, secretFile);
      const existing = await readMessagingSecret(path);
      if (existing) return existing;
      await ensureDirectory(directory);
      const key = randomBytes(32);
      await writeJson(path, { key: key.toString('hex') });
      return key;
    })().finally(() => initializing.delete(directory));
    initializing.set(directory, pending);
  }
  return pending;
}

const sign = (key, payload) => createHmac('sha256', key).update('claude-coordination-v1.').update(payload).digest();

function readGrant(grant) {
  if (typeof grant !== 'string' || grant.length > 2048) return null;
  const match = /^([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(grant);
  if (!match) return null;
  const [, payload, mac] = match;
  try {
    const scope = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!scope || !validId(scope.threadId) || !validTools(scope.tools)) return null;
    return { payload, mac, threadId: scope.threadId, tools: scope.tools };
  } catch { return null; }
}

export function claudeMessagingScope(grant) {
  const scope = readGrant(grant);
  if (!scope) throw new Error('Invalid Claude coordination server configuration.');
  return { threadId: scope.threadId, tools: scope.tools };
}

export async function verifyClaudeMessagingGrant(directory, grant, tool) {
  const scope = readGrant(grant);
  if (scope?.tools.includes(tool)) {
    const key = await readMessagingSecret(join(directory, secretFile));
    if (key && timingSafeEqual(sign(key, scope.payload), Buffer.from(scope.mac, 'hex'))) return scope.threadId;
  }
  throw Object.assign(new Error('This Codex thread is not authorized to use the Claude coordination tool.'), { code: 'invalid_coordination_grant' });
}

export async function withClaudeMessaging(config, { owner, threadId, tools, cwd = process.cwd() }) {
  if (!tools?.length) return config;
  if (!validId(threadId) || !validTools(tools)) throw new Error('Invalid Claude coordination tool scope.');
  const payload = Buffer.from(JSON.stringify({ threadId, tools: [...tools].sort() })).toString('base64url');
  const signature = sign(await ensureMessagingSecret(ownerDirectory(owner)), payload).toString('hex');
  const env = {};
  for (const name of ['CODEX_HOME', 'CODEX_SUBAGENTS_STATE_DIR']) {
    if (process.env[name]) env[name] = resolve(process.env[name]);
  }
  for (const name of ['CODEX_SUBAGENTS_CODEX_COMMAND', 'CODEX_SUBAGENTS_SETTINGS']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return {
    ...config,
    [`mcp_servers.${claudeMessagingServer}`]: {
      command: process.execPath,
      args: [fileURLToPath(new URL('./claude-messaging-mcp.mjs', import.meta.url))],
      cwd: resolve(cwd || process.cwd()),
      env: { ...env, CODEX_SUBAGENTS_COORDINATION_OWNER: owner, CODEX_SUBAGENTS_COORDINATION_GRANT: `${payload}.${signature}` },
      tool_timeout_sec: 120,
    },
  };
}
