import { isDeepStrictEqual } from 'node:util';

const legacyDescriptions = [
  'Send a necessary coordination message to Claude without waiting for a reply.',
  'Send a requested report or a necessary coordination message to Claude without waiting for a reply. Share only content intended for Claude.',
];
const legacySchema = { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false };
// Native threads persist the exact description with the tool schema.
const routedDescription = 'Send an explicit message to the Claude chat that delegated the task. Share only content intended for that chat.';
export const parentNotificationTool = {
  type: 'function',
  name: 'notify_parent',
  description: routedDescription + ' While queued, do not resend. Check message_id with list_delegations only when confirmation is needed. A sent receipt confirms host acceptance. It does not confirm that Claude has read the message.',
  inputSchema: { ...legacySchema, properties: {
    message: { type: 'string' },
    reply_to: { type: 'string', description: 'Delegation reference from the current task or list_delegations. Omit for the current Claude task or this agent’s connected Claude chat.' },
    delivery: { type: 'string', enum: ['steer', 'queue'], description: 'Use steer for time-sensitive coordination. Queue (default) waits until Claude is idle or explicitly waits for Codex in this chat. Other chats receive queued messages when idle.' },
  } },
};
// Codex persists the exact parameter descriptions on existing threads.
const previousNotificationSchema = {
  ...parentNotificationTool.inputSchema,
  properties: {
    ...parentNotificationTool.inputSchema.properties,
    delivery: { ...parentNotificationTool.inputSchema.properties.delivery, description: 'Use steer for time-sensitive coordination or queue for delivery after the current Claude turn.' },
  },
};
export const listDelegationsTool = {
  type: 'function',
  name: 'list_delegations',
  description: 'List Claude delegations on this Codex thread to identify a prior task when replying, or check the delivery status of a message with message_id.',
  inputSchema: { type: 'object', properties: {
    limit: { type: 'integer', minimum: 1, maximum: 50 },
    cursor: { type: 'string', description: 'The next_cursor from an earlier list_delegations result.' },
    message_id: { type: 'string', description: 'A message_id returned by notify_parent. Omit to list delegations.' },
  }, additionalProperties: false },
};
export const parentNotificationTools = [parentNotificationTool, listDelegationsTool];

export function isParentNotificationCall({ namespace, tool }) {
  return namespace == null && tool === parentNotificationTool.name;
}

export function isListDelegationsCall({ namespace, tool }) {
  return namespace == null && tool === listDelegationsTool.name;
}

export function coordinationSpec(tool) {
  if ((tool.type !== 'function' && tool.type !== undefined) || tool.namespace != null) return;
  return parentNotificationTools.find(spec => tool.name === spec.name &&
    (tool.description === spec.description || spec === parentNotificationTool && tool.description === routedDescription) &&
    (isDeepStrictEqual(tool.inputSchema, spec.inputSchema) ||
      spec === parentNotificationTool && isDeepStrictEqual(tool.inputSchema, previousNotificationSchema)))?.name;
}

export function isParentNotificationSpec(tool) {
  return coordinationSpec(tool) === parentNotificationTool.name || (tool.type === 'function' || tool.type === undefined) && tool.namespace == null
    && tool.name === parentNotificationTool.name
    && legacyDescriptions.includes(tool.description)
    && isDeepStrictEqual(tool.inputSchema, legacySchema);
}

export function parentReportPending(agent) {
  return agent.turnOrigin === 'user' && !agent.userPaused && !!agent.turnId && agent.parentReportTurnId === agent.turnId;
}

export function normalizeNotificationArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || typeof args.message !== 'string' || !args.message.trim()) throw new TypeError('A nonempty message is required.');
  if (args.reply_to !== undefined && (typeof args.reply_to !== 'string' || !args.reply_to.trim())) throw new TypeError('reply_to must be a delegation reference.');
  if (args.delivery !== undefined && !parentNotificationTool.inputSchema.properties.delivery.enum.includes(args.delivery)) throw new TypeError('delivery must be steer or queue.');
  return { message: args.message, ref: args.reply_to, delivery: args.delivery ?? 'queue' };
}

export function normalizeListDelegationsArgs(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('list_delegations requires an object.');
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) throw new TypeError('limit must be an integer between 1 and 50.');
  if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor.trim())) throw new TypeError('cursor must be a delegation reference.');
  if (args.message_id !== undefined && (typeof args.message_id !== 'string' || !args.message_id.trim())) throw new TypeError('message_id must be a Claude message receipt ID.');
  if (args.message_id !== undefined && (args.limit !== undefined || args.cursor !== undefined)) throw new TypeError('Use message_id on its own to check a message receipt.');
  return { limit: args.limit ?? 20, before: args.cursor, messageId: args.message_id };
}
