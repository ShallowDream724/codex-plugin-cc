// Read-only presentation of the controller's own root threads. The controller's
// delivery queue is deliberately independent of this bounded live cache.
import { toolOutputText } from '../shared/tool-output.mjs';
import { collectImages, sanitizeMedia } from '../shared/tool-media.mjs';
import { materializeImage, pngDimensions } from './tool-media-files.mjs';
import { RolloutMedia } from './rollout-media.mjs';
import { parentReportPending } from './parent-notification.mjs';
import { orderWaits } from '../shared/activity-order.mjs';
import { finalAnswer, finishedTurn, foldableTurn, inputItem, messagePhase, processItem } from '../shared/turn-history.mjs';
import { claudeMessagePrefix, communication, safeBoundary, stripDelegationHeader } from '../shared/communication.mjs';
import { fileChanges, fileChangeSummary, fileChangePage, fileChangeSource } from '../shared/file-changes.mjs';
import { MAX_CLIPBOARD_LENGTH } from '../shared/clipboard.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rename, unlink, rmdir, access, open, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const runFile = promisify(execFile);
const previewScript = fileURLToPath(new URL('../scripts/image-preview.ps1', import.meta.url));
const inlineScript = fileURLToPath(new URL('../scripts/image-inline.ps1', import.meta.url));
const LIVE_LIMIT = 64;
const AGENT_LIMIT = 32;
const INLINE_CACHE_LIMIT = 64;
const PREVIEW_BUDGET = 8192;
const HISTORY_REQUEST_LIMIT = 80;
const PROCESS_NEIGHBOR_LIMIT = 3;
// Bridge payload only. The UI plans a separate, smaller native render window.
const PROCESS_BATCH_CHARACTER_BUDGET = 256000;
const REVISION_CURSOR = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:)([1-9]\d*)$/;
const METADATA_CONCURRENCY = 4;
const METADATA_TIMEOUT_MS = 800;
const METADATA_RETRY_MS = 30000;
const nativeTimeMs = value => Number.isFinite(value) && value > 0 && Number.isSafeInteger(value * 1000) ? value * 1000 : null;
const timestamp = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
const validProcessPage = page => page && typeof page.turn_id === 'string' && page.turn_id &&
  Number.isInteger(page.limit) && page.limit >= 1 && page.limit <= 50 &&
  (page.cursor == null || (typeof page.cursor === 'string' && page.cursor.length > 0));
const BINARY = /^(?:base64|imageData|image_data|b64_json)$/i;
// This is a presentation projection only: it never changes the model's input or
// native history. Account for keys, values, depth and element count together.
function clean(value, limit = PREVIEW_BUDGET) {
  let remaining = limit, nodes = 0;
  function visit(v, depth, key = '') {
    if (++nodes > 256 || remaining <= 0) return '[truncated]';
    if (BINARY.test(key) && typeof v === 'string') return '[binary omitted]';
    if (typeof v === 'string') {
      if (/^data:[^,]*;base64,/i.test(v)) return '[binary omitted]';
      const n = Math.min(v.length, remaining); remaining -= n;
      return v.slice(0, n) + (n < v.length ? '…' : '');
    }
    if (!v || typeof v !== 'object') { remaining -= 8; return v; }
    if (depth >= 6) return '[nested data omitted]';
    if (/^(?:image|blob|audio)$/i.test(v.type ?? '')) return { type: v.type, ...(v.media_omitted === true ? { media_omitted: true } : {}), ...(typeof v.mimeType === 'string' ? { mimeType: visit(v.mimeType, depth + 1) } : {}), path: typeof v.path === 'string' ? visit(v.path, depth + 1) : undefined, ...(typeof v.name === 'string' ? { name: visit(v.name, depth + 1) } : {}) };
    if (Array.isArray(v)) return v.slice(0, 40).map((x) => visit(x, depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, 40)) {
      remaining -= k.length; if (remaining <= 0) break;
      out[k] = visit(x, depth + 1, k);
    }
    return out;
  }
  return visit(value, 0);
}
const imageFields = (item) => Object.fromEntries(['id', 'type', 'status', 'generationId', 'generation_id', 'savedPath', 'saved_path', 'path', 'failure', 'contentType', 'mimeType'].filter((key) => item[key] != null).map((key) => [key, item[key]]));
const delegationFields = (item) => {
  const ids = [...new Set([...(item.receiverThreadIds ?? []), ...Object.keys(item.agentsStates ?? {})])].slice(0, 20);
  const agents = ids.map(id => ({ id, name: item.displayAgentNames?.[id] ?? item.agentsStates?.[id]?.name ?? item.agentsStates?.[id]?.nickname, status: item.agentsStates?.[id]?.status }));
  return { id: item.id, type: item.type, tool: item.tool, status: item.status, receiverThreadIds: ids, agents, names: agents.map(a => a.name ?? a.id), name: item.name ?? item.agentName };
};
const subagentFields = (item) => ({ id: item.id, type: item.type, kind: item.kind, agentThreadId: item.agentThreadId, agentPath: item.agentPath, name: item.name, display_name: item.display_name, model: item.model, reasoningEffort: item.reasoningEffort });
const fileSummary = (item) => fileChanges(item).map(fileChangeSummary);
// A preview shares one budget across all fields and files, so its length or a
// trailing ellipsis cannot reliably establish whether a particular diff fits.
// Keep this flag outside that budget and compare the fields used by file detail.
function filePreviewComplete(item, data) {
  const original = fileChanges(item), preview = fileChanges(data);
  if (original.length !== preview.length) return false;
  const kind = change => typeof change.kind === 'string' ? change.kind : change.kind?.type ?? change.type;
  const move = change => change.kind?.move_path ?? change.move_path;
  return original.every((change, index) => {
    const shown = preview[index];
    return change.path === shown.path && kind(change) === kind(shown) && move(change) === move(shown)
      && ['diff', 'unified_diff', 'content'].every(key => change[key] === shown[key]);
  });
}
const titleText = (value) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 256) : '';
function toolFields(item) {
  const server = typeof item.server === 'string' ? item.server : item.namespace;
  const isCuaJs = (['cua_repl', 'mcp__cua_repl'].includes(server) && item.tool === 'js') || item.tool === 'mcp__cua_repl__js';
  const args = item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments : null;
  const title = titleText(item.display_title) || (isCuaJs ? titleText(args?.title) : '') || titleText(item.appContext?.actionName);
  // Put the title first so a large code argument or output cannot consume the
  // preview budget before the presentation metadata is projected.
  return { ...(title ? { display_title: title } : {}), ...item, ...(title ? { display_title: title } : {}) };
}
const project = (item) => item.type === 'imageGeneration' || item.type === 'imageView' ? imageFields(item) : ['collabAgentToolCall', 'collabToolCall'].includes(item.type) ? delegationFields(item) : item.type === 'subAgentActivity' ? subagentFields(item) : item.type === 'fileChange' ? { fileSummary: fileSummary(item), ...item } : item.type === 'directUserMessage' ? { id: item.id, type: item.type, attachments: item.attachments, text: item.text } : ['mcpToolCall', 'dynamicToolCall'].includes(item.type) ? toolFields(item) : item;
const binaryString = (value) => typeof value === 'string' && /^data:[^,]*;base64,/i.test(value);
const textValue = (value) => {
  if (binaryString(value)) return '[binary omitted]';
  if (typeof value === 'string') return value;
  return JSON.stringify(sanitizeMedia(value), (key, v) => BINARY.test(key) && typeof v === 'string' || binaryString(v) ? '[binary omitted]' : v && typeof v === 'object' && /^(?:image|blob|audio)$/i.test(v.type ?? '') ? { type: v.type, path: v.path } : v, 2) ?? '';
};
const outputValue = (value) => toolOutputText(value, { serialize: textValue, formatPart: (part) => ['text', 'inputText', 'outputText', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string' ? textValue(part.text) : '[non-text content omitted]' });
const OUTPUT_TYPES = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'functionCallOutput']);
export function formatItemOutput(item) {
  let output;
  switch (item.type) {
    case 'commandExecution': output = item.aggregatedOutput == null ? '' : textValue(item.aggregatedOutput); break;
    case 'mcpToolCall': case 'dynamicToolCall': output = [item.result, item.contentItems].filter(value => value != null).map(outputValue).filter(Boolean).join('\n'); break;
    case 'functionCallOutput': output = item.output == null ? '' : outputValue(item.output); break;
    default: return formatItem(item);
  }
  return [output, item.error != null && textValue(item.error)].filter(Boolean).join('\n');
}
export function formatItem(item) {
  const d = project(item);
  switch (d.type) {
    case 'parentMessage': case 'directUserMessage': case 'agentMessage': return d.text ?? '';
    case 'userMessage': return (d.content ?? []).map((part) => part.text ?? '').filter(Boolean).join('\n\n');
    case 'commandExecution': return [`Command: ${d.command ?? ''}`, d.cwd && `Directory: ${d.cwd}`, d.exitCode != null && `Exit code: ${d.exitCode}`, d.status && `Status: ${d.status}`, d.aggregatedOutput != null && `Output:\n${d.aggregatedOutput}`].filter(Boolean).join('\n');
    case 'fileChange': return fileChanges(d).map((change) => `${change.path ?? 'File'}${change.kind ? ` (${typeof change.kind === 'string' ? change.kind : change.kind.type ?? 'change'})` : ''}\n${change.diff ?? change.unified_diff ?? change.content ?? ''}`).join('\n\n');
    case 'mcpToolCall': case 'dynamicToolCall': return [`Tool: ${d.server ? d.server + '/' : ''}${d.tool ?? ''}`, d.arguments != null && `Input:\n${textValue(d.arguments)}`, d.result != null && `Output:\n${outputValue(d.result)}`, d.contentItems != null && `Output:\n${outputValue(d.contentItems)}`, d.error != null && `Error:\n${textValue(d.error)}`].filter(Boolean).join('\n');
    case 'imageGeneration': case 'imageView': return [`Image: ${d.savedPath ?? d.saved_path ?? d.path ?? ''}`, d.status && `Status: ${d.status}`, d.failure && `Error: ${textValue(d.failure)}`].filter(Boolean).join('\n');
    case 'collabAgentToolCall': case 'collabToolCall': return `Delegation: ${[d.name, ...(d.names ?? [])].filter(Boolean).join(', ') || d.tool || 'agent'}`;
    case 'subAgentActivity': return `Subagent: ${d.name || d.agentPath || d.agentThreadId || 'agent'} (${d.kind || 'activity'})`;
    case 'plan': return d.text ?? '';
    case 'contextCompaction': return 'Context compaction';
    case 'functionCallOutput': return outputValue(d.output);
    default: return textValue(d);
  }
}
const visible = (item) => item && item.type !== 'reasoning';
const messageDigest = (text, attachments = []) => createHash('sha256').update(JSON.stringify([text, attachments.map(part => part.path)])).digest('hex');
const singleText = item => item.type === 'userMessage' && item.content?.length === 1 && typeof item.content[0]?.text === 'string' &&
  (!item.content[0].type || item.content[0].type === 'text') ? item.content[0].text : undefined;
const simplify = (item, turnId, deferred = false, stage, startedAtMs, threadId) => {
  const message = communication(item, threadId);
  let projected = project(item);
  if (message) {
    // Preserve delivery failures even when a large input would exhaust the
    // shared preview budget. Limit each field before projecting other data.
    const { status, success, error, ...rest } = projected;
    const errorValue = error && typeof error === 'object' && !Array.isArray(error) && typeof error.message === 'string'
      ? { message: error.message, ...error } : error;
    projected = { ...(status !== undefined ? { status: clean(status, 128) } : {}),
      ...(success !== undefined ? { success: clean(success, 128) } : {}),
      ...(error !== undefined ? { error: clean(errorValue, 512) } : {}), ...rest };
  }
  const { images, omitted } = collectImages(item);
  const data = clean(sanitizeMedia({ ...(stage ? { stage } : {}), ...projected }), PREVIEW_BUDGET / 2);
  // Authorship and echo identity describe the original input, independent of how
  // much of its body fits in the display preview.
  const text = item.type === 'directUserMessage' ? item.text : singleText(item);
  const input = text === undefined ? {} : { input_digest: messageDigest(text, item.attachments) };
  if (item.type === 'userMessage' && ['user', 'parent'].includes(item.message_origin)) data.message_origin = item.message_origin;
  const end = message ? Math.min(message.text.length, 2048) : 0;
  const safeEnd = message && end < message.text.length && safeBoundary(message.text, end) !== end ? end - 1 : end;
  const communicationPreview = message && { title: message.title, text: message.text.slice(0, safeEnd), truncated: safeEnd < message.text.length };
  const phase = messagePhase(item.phase);
  const messageMeta = item.type === 'agentMessage' ? { phase, complete: stage === 'completed', truncated: typeof item.text === 'string' && data.text !== item.text,
    ...(item.delivery === 'async' ? { delivery: 'async' } : {}), is_final: stage === 'completed' && finalAnswer(item) } : null;
  return { ...input, ...(item.turn_input ? { turn_input: item.turn_input } : {}), ...(images.length || omitted ? { media: { count: images.length, has_images: images.length > 0, ...(omitted ? { omitted: true } : {}) } } : {}), ...(communicationPreview ? { communication: communicationPreview } : {}), ...(messageMeta ? { message: messageMeta } : {}), ...(item.type === 'fileChange' ? { file_preview: { complete: filePreviewComplete(item, data) } } : {}), id: String(item.id ?? ''), turn_id: turnId, type: item.type ?? 'unknown', data, preview: formatItem(data).slice(0, PREVIEW_BUDGET / 2), deferred, ...(Number.isFinite(startedAtMs) ? { started_at_ms: startedAtMs } : {}) };
};
function removeGuidance(item, guidance) {
  if (item.type !== 'userMessage' || !Array.isArray(item.content)) return item;
  const directPrefix = '[Direct message from the user]\n\n';
  if (item.content[0]?.text?.startsWith(directPrefix)) {
    let text = item.content.map((part, index) => typeof part.text === 'string' ? index === 0 ? part.text.slice(directPrefix.length) : part.text : '').filter(Boolean).join('\n\n');
    let attachments = item.content.filter(part => part.type === 'localImage' && typeof part.path === 'string').map(part => ({ type: 'image', path: part.path, name: part.path.split(/[\\/]/).at(-1) }));
    const marker = '\n\nAttached local files: ', at = text.lastIndexOf(marker);
    if (at >= 0 && text.endsWith('.')) {
      try {
        const saved = JSON.parse(text.slice(at + marker.length, -1));
        if (Array.isArray(saved) && saved.every(a => a && typeof a.name === 'string' && typeof a.path === 'string' && ['file', 'image'].includes(a.type))) { attachments = saved; text = text.slice(0, at); }
      } catch { /* Ordinary user text remains visible. */ }
    }
    return { ...item, type: 'directUserMessage', text, ...(attachments.length ? { attachments } : {}) };
  }
  if (item.content[0]?.text?.startsWith(claudeMessagePrefix)) {
    const [first, ...rest] = item.content;
    return { ...item, message_origin: 'parent', content: [{ ...first, text: stripDelegationHeader(first.text.slice(claudeMessagePrefix.length)) }, ...rest] };
  }
  const legacyCollaboration = 'Claude is your parent agent. When important design questions, disagreements or better approaches arise, discuss them before substantial implementation, briefly giving evidence, a recommendation and tradeoffs. Use request_user_input when an answer is needed before continuing; use notify_parent for consequential coordination, not routine progress. Your own subagents remain available.';
  const parentPrefixes = [guidance?.collaboration?.trim(), legacyCollaboration, 'Claude is your parent agent.'].filter(Boolean);
  const [first, ...rest] = item.content;
  const wrapper = parentPrefixes.find(prefix => first?.text?.startsWith(prefix + '\n\n'));
  if (!wrapper) return item;
  let text = first.text.slice(wrapper.length + 2);
  const instructions = guidance?.default?.instructions?.trim();
  if (instructions && text.startsWith(instructions + '\n\n')) text = text.slice(instructions.length + 2);
  return { ...item, message_origin: 'parent', content: [{ ...first, text: stripDelegationHeader(text) }, ...rest] };
}

export class ActivityStore {
  static attach(client, controller, receipts) { return new ActivityStore({ client, controller, receipts }); }
  constructor({ client, controller, receipts, cacheLimits = { bytes: 256 * 1024 * 1024, files: 512 } }) {
    this.client = client; this.controller = controller; this.live = new Map(); this.nextRevision = 1;
    this.entryRevisions = new WeakMap();
    this.agentNames = new Map(); this.turnStates = new Map();
    this.receipts = receipts;
    this.rolloutMedia = new RolloutMedia(client);
    this.exportDir = null; this.exports = new Map(); this.exportSizes = new Map(); this.exportBytes = 0; this.cacheLimits = cacheLimits; this.exportQueue = Promise.resolve(); this.closed = false;
    this.inlineCache = new Map();
    this.metadataQueue = []; this.metadataPending = new Set(); this.metadataRetry = new Map(); this.metadataRunning = 0;
    this.notification = (message) => this.observe(message);
    this.action = (action) => this.recordAction(action);
    client.on('notification', this.notification);
    controller.on('agentAction', this.action);
  }
  close() {
    this.client.off('notification', this.notification);
    this.controller.off('agentAction', this.action);
    this.live.clear();
    this.agentNames.clear(); this.turnStates.clear();
    this.closed = true;
    this.metadataQueue.length = 0; this.metadataPending.clear(); this.metadataRetry.clear();
    this.inlineCache.clear();
    // Serialize cleanup behind in-flight writes; close remains safe for callers
    // that do not await it, and only files created by this store are removed.
    const cleanup = this.exportQueue.then(async () => {
      for (const file of this.exports.values()) { try { await unlink(file); } catch { /* Best effort for files currently in use. */ } }
      if (this.exportDir) { try { await rmdir(this.exportDir); } catch { /* Never remove unknown files. */ } }
      this.exports.clear(); this.exportSizes.clear(); this.exportBytes = 0; this.exportDir = null;
    });
    this.exportQueue = cleanup.catch(() => {});
    return cleanup;
  }
  ensureExportCapacity(key, size) {
    if (!this.exports.has(key) && (this.exports.size >= this.cacheLimits.files || this.exportBytes + size > this.cacheLimits.bytes)) {
      const error = new Error('Display cache capacity reached for this session.');
      error.code = 'DISPLAY_CACHE_FULL'; throw error;
    }
  }
  registerExport(key, path, size) {
    if (!this.exports.has(key)) { this.exportSizes.set(key, size); this.exportBytes += size; }
    this.exports.set(key, path);
  }
  exportCommunication(text) {
    // A single queue prevents capacity checks, recreation and close from racing with
    // each other, including simultaneous requests for the same content.
    const operation = this.exportQueue.then(async () => {
      if (this.closed) throw new Error('Activity store is closed.');
      if (!this.exportDir) this.exportDir = await mkdtemp(join(tmpdir(), 'codex-subagents-display-'));
      if (this.closed) throw new Error('Activity store is closed.');
      const hash = createHash('sha256').update(text).digest('hex');
      const filePath = join(this.exportDir, `${hash}.md`);
      const size = Buffer.byteLength(text);
      let exists = false;
      if (this.exports.has(hash)) {
        try { await access(filePath); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (!exists) {
        this.ensureExportCapacity(hash, size);
        const temporary = join(this.exportDir, `${randomUUID()}.tmp`);
        try { await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' }); await rename(temporary, filePath); }
        finally { try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
        this.registerExport(hash, filePath, size);
      }
      if (this.closed) throw new Error('Activity store is closed.');
      return { file_path: filePath, file_url: pathToFileURL(filePath).href };
    });
    this.exportQueue = operation.catch(() => {});
    return operation;
  }
  exportImage(buffer, mime) {
    const operation = this.exportQueue.then(async () => {
      if (this.closed) throw new Error('Activity store is closed.');
      if (!this.exportDir) this.exportDir = await mkdtemp(join(tmpdir(), 'codex-subagents-display-'));
      const hash = `image:${createHash('sha256').update(buffer).digest('hex')}:${mime}`;
      const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/webp': 'webp' }[mime];
      const filePath = join(this.exportDir, `${hash.split(':')[1]}.${extension}`);
      let exists = false;
      if (this.exports.has(hash)) { try { await access(filePath); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      if (!exists) {
        this.ensureExportCapacity(hash, buffer.length);
        const temporary = join(this.exportDir, `${randomUUID()}.tmp`);
        try { await writeFile(temporary, buffer, { flag: 'wx' }); await rename(temporary, filePath); }
        finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
        this.registerExport(hash, filePath, buffer.length);
      }
      if (this.closed) throw new Error('Activity store is closed.');
      return filePath;
    });
    this.exportQueue = operation.catch(() => {});
    return operation;
  }
  exportPreview(sourcePath) {
    if (process.platform !== 'win32') return Promise.resolve(null);
    // The same queue serializes conversion, capacity accounting, and close. Snapshot
    // at most 10 MiB so a changing source cannot bypass the byte limit.
    const operation = this.exportQueue.then(async () => {
      if (this.closed) throw new Error('Activity store is closed.');
      const handle = await open(sourcePath, 'r');
      let bytes;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size <= 0 || info.size > 10 * 1024 * 1024) throw new Error('Image exceeds the preview size limit.');
        bytes = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < bytes.length) { const result = await handle.read(bytes, offset, bytes.length - offset, offset); if (!result.bytesRead) throw new Error('Image changed during preview.'); offset += result.bytesRead; }
      } finally { await handle.close(); }
      if (!this.exportDir) this.exportDir = await mkdtemp(join(tmpdir(), 'codex-subagents-display-'));
      const digest = createHash('sha256').update(bytes).digest('hex');
      const key = `preview:${digest}`, path = join(this.exportDir, `preview-${digest}.png`);
      let exists = false;
      if (this.exports.has(key)) { try { await access(path); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      if (!exists) {
        const input = join(this.exportDir, `${randomUUID()}.source`), temporary = join(this.exportDir, `${randomUUID()}.png`);
        try {
          await writeFile(input, bytes, { flag: 'wx' });
          await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', previewScript], {
            windowsHide: true, timeout: 15000, maxBuffer: 16384,
            env: { ...process.env, CODEX_SUBAGENTS_IMAGE_SOURCE: input, CODEX_SUBAGENTS_IMAGE_PREVIEW: temporary },
          });
          const size = (await stat(temporary)).size;
          this.ensureExportCapacity(key, size);
          await rename(temporary, path);
          this.registerExport(key, path, size);
        } finally {
          const cleanup = await Promise.allSettled([input, temporary].map(file => unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; })));
          const failure = cleanup.find(result => result.status === 'rejected');
          if (failure) throw failure.reason;
        }
      }
      const previewHandle = await open(path, 'r');
      let dimensions;
      try { const header = Buffer.alloc(24); const result = await previewHandle.read(header, 0, header.length, 0); dimensions = result.bytesRead === 24 && pngDimensions(header); }
      finally { await previewHandle.close(); }
      if (!dimensions || dimensions.width > 1280 || dimensions.height > 1280) throw new Error('Invalid converted preview.');
      if (this.closed) throw new Error('Activity store is closed.');
      return { path, ...dimensions };
    });
    this.exportQueue = operation.catch(() => {});
    return operation;
  }
  async inlinePreview(sourcePath) {
    if (process.platform !== 'win32' || this.closed) return null;
    try {
      const info = await stat(sourcePath);
      if (this.closed || !info.isFile() || info.size <= 0 || info.size > 10 * 1024 * 1024) return null;
      const version = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      const cached = this.inlineCache.get(sourcePath);
      if (cached?.version === version) {
        this.inlineCache.delete(sourcePath); this.inlineCache.set(sourcePath, cached);
        return await cached.promise;
      }
      const entry = { version };
      entry.promise = this.encodeInlinePreview(sourcePath).then(async result => {
        const after = await stat(sourcePath);
        return !this.closed && `${after.size}:${after.mtimeMs}:${after.ctimeMs}` === version ? result : null;
      }).catch(() => null).then(result => {
        if (!result && this.inlineCache.get(sourcePath) === entry) this.inlineCache.delete(sourcePath);
        return result;
      });
      this.inlineCache.delete(sourcePath); this.inlineCache.set(sourcePath, entry);
      while (this.inlineCache.size > INLINE_CACHE_LIMIT) this.inlineCache.delete(this.inlineCache.keys().next().value);
      return await entry.promise;
    } catch { return null; }
  }
  async encodeInlinePreview(sourcePath) {
    try {
      const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', inlineScript], {
        windowsHide: true, timeout: 15000, maxBuffer: 100000,
        env: { ...process.env, CODEX_SUBAGENTS_IMAGE_SOURCE: sourcePath },
      });
      const result = JSON.parse(stdout);
      const valid = (value, max) => typeof value === 'string' && value.length <= Math.ceil(max / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.startsWith('/9j/');
      if (!valid(result.thumbnail, 4500) || !valid(result.large, 42000) || !Number.isInteger(result.thumbnail_width) || !Number.isInteger(result.thumbnail_height) || result.thumbnail_width < 1 || result.thumbnail_height < 1 || result.thumbnail_width > 320 || result.thumbnail_height > 320) return null;
      return { desktop_thumbnail: `data:image/jpeg;base64,${result.thumbnail}`, desktop_preview: `data:image/jpeg;base64,${result.large}`, desktop_thumbnail_width: result.thumbnail_width, desktop_thumbnail_height: result.thumbnail_height };
    } catch { return null; }
  }
  find(target) {
    const agent = this.controller.find(target);
    if (!agent?.threadId || this.controller.threads.get(agent.threadId) !== agent) throw new Error('Agent thread is unavailable.');
    return agent;
  }
  summary(a) { return { id: a.id, agent_id: a.id, thread_id: a.threadId ?? null, name: (typeof a.name === 'string' && a.name.trim() ? a.name : a.threadName), status: a.status, activity: a.activity,
    created_at_ms: a.createdAtMs ?? null, last_activity_at_ms: a.lastActivityAtMs ?? null,
    model: a.model, reasoning_effort: a.effort, context_source: a.contextSource ?? 'unknown',
    turn_id: a.turnId ?? null, turn_origin: a.turnOrigin ?? 'parent', final_report_pending: parentReportPending(a),
    permissions_mode: this.controller.settings?.permissionsMode ?? null,
    context_used_tokens: Number.isSafeInteger(a.tokenUsage?.last?.totalTokens) && a.tokenUsage.last.totalTokens >= 0 ? a.tokenUsage.last.totalTokens : null,
    context_limit_tokens: Number.isSafeInteger(a.tokenUsage?.modelContextWindow) && a.tokenUsage.modelContextWindow > 0 ? a.tokenUsage.modelContextWindow : null,
    parent_continuation_pending: a.parentContinuationPending === true && finishedTurn(a),
    user_paused: a.userPaused === true, user_control_status: a.userControlStatus ?? null }; }
  list() {
    const agents = [...this.controller.agents.values()];
    for (const a of agents) this.queueMetadata(a);
    return { agents: agents.map((a) => this.summary(a)) };
  }
  queueMetadata(a) {
    if (this.closed || !a.threadId || a.removing || this.metadataPending.has(a.id) || (this.metadataRetry.get(a.id) ?? 0) > Date.now()) return;
    if (((typeof a.name === 'string' && a.name.trim()) || (typeof a.threadName === 'string' && a.threadName.trim())) && a.createdAtMs != null && a.lastActivityAtMs != null) return;
    this.metadataPending.add(a.id); this.metadataQueue.push(a); this.pumpMetadata();
  }
  pumpMetadata() {
    while (!this.closed && this.metadataRunning < METADATA_CONCURRENCY && this.metadataQueue.length) {
      const a = this.metadataQueue.shift(); this.metadataRunning++;
      this.readMetadata(a).catch(() => {}).finally(() => {
        this.metadataRunning--; this.metadataPending.delete(a.id);
        if (!this.closed && this.controller.agents.get(a.id) === a) this.metadataRetry.set(a.id, Date.now() + METADATA_RETRY_MS);
        this.pumpMetadata();
      });
    }
  }
  async metadataRequest(method, params) {
    let timer;
    try {
      return await Promise.race([
        this.client.request(method, params, { timeoutMs: METADATA_TIMEOUT_MS }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Metadata request timed out.')), METADATA_TIMEOUT_MS); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  async readMetadata(a) {
    const threadId = a.threadId;
    const needLast = a.lastActivityAtMs == null;
    const [threadResult, turnsResult] = await Promise.allSettled([
      this.metadataRequest('thread/read', { threadId, includeTurns: false }),
      needLast ? this.metadataRequest('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }) : Promise.resolve(null),
    ]);
    if (this.closed || this.controller.closed || a.removing || this.controller.agents.get(a.id) !== a || this.controller.threads.get(threadId) !== a || a.threadId !== threadId) return;
    const thread = threadResult.status === 'fulfilled' && threadResult.value?.thread?.id === threadId ? threadResult.value.thread : null;
    const turn = turnsResult.status === 'fulfilled' ? turnsResult.value?.data?.[0] : null;
    let changed = false;
    if (!a.threadName && typeof thread?.name === 'string' && thread.name.trim()) { a.threadName = thread.name; changed = true; }
    const created = nativeTimeMs(thread?.createdAt);
    if (a.createdAtMs == null && created != null) { a.createdAtMs = created; changed = true; }
    const last = nativeTimeMs(turn?.startedAt) ?? nativeTimeMs(thread?.updatedAt);
    if (a.lastActivityAtMs == null && last != null) { a.lastActivityAtMs = last; changed = true; }
    if (changed) { await this.controller.persist(); if (!this.closed && this.controller.agents.get(a.id) === a) this.controller.emit('state'); }
  }
  bucket(id) {
    let bucket = this.live.get(id);
    if (!bucket) {
      const revision = this.nextRevision++;
      bucket = { revision, revisionPrefix: `${randomUUID()}:`, entryRevisionFloor: revision, turnRevisionFloor: revision, entries: [], updatedTurns: new Map() };
    }
    else this.live.delete(id);
    this.live.set(id, bucket);
    while (this.live.size > AGENT_LIMIT) this.live.delete(this.live.keys().next().value);
    return bucket;
  }
  put(agent, entry) {
    const bucket = this.bucket(agent.id);
    const index = bucket.entries.findIndex((x) => x.turn_id === entry.turn_id && x.id === entry.id);
    if (index >= 0) bucket.entries[index] = entry; else bucket.entries.push(entry);
    bucket.revision = this.nextRevision++;
    this.entryRevisions.set(entry, bucket.revision);
    if (bucket.entries.length > LIVE_LIMIT) {
      const removed = bucket.entries.shift();
      bucket.entryRevisionFloor = Math.max(bucket.entryRevisionFloor, this.entryRevisions.get(removed));
    }
  }
  recordAction(action) {
    const agent = this.controller.agents.get(action.agent_id);
    if (action.kind === 'close') { this.live.delete(action.agent_id); this.metadataRetry.delete(action.agent_id); return; }
    if (!agent || action.thread_id !== agent.threadId || typeof action.message !== 'string') return;
    this.put(agent, { id: `action:${action.kind}:${this.bucket(agent.id).revision}`, turn_id: action.turn_id ?? '',
      type: action.origin === 'user' ? 'directUserMessage' : 'parentMessage', input_digest: messageDigest(action.message, action.attachments),
      ...(action.turn_input ? { turn_input: action.turn_input } : {}),
      data: { text: clean(action.message), ...(action.attachments?.length ? { attachments: clean(action.attachments) } : {}) } });
  }
  decorate(item) {
    if (['collabAgentToolCall', 'collabToolCall'].includes(item.type)) return { ...item, displayAgentNames: Object.fromEntries([...(item.receiverThreadIds ?? []), ...Object.keys(item.agentsStates ?? {})].filter(id => this.agentNames.has(id)).map(id => [id, this.agentNames.get(id)])) };
    if (item.type === 'subAgentActivity') {
      const name = this.agentNames.get(item.agentThreadId) ?? item.name;
      const pathName = typeof item.agentPath === 'string' ? item.agentPath.split('/').filter(Boolean).at(-1) : undefined;
      return { ...item, name: name ?? item.agentPath, display_name: name ?? pathName };
    }
    return item;
  }
  remember(map, key, value) { map.delete(key); map.set(key, value); if (map.size > 256) map.delete(map.keys().next().value); }
  rememberTurn(threadId, turn) {
    const key = `${threadId}:${turn.id}`, previous = this.turnStates.get(key);
    const started = nativeTimeMs(turn.startedAt) ?? previous?.started_at_ms;
    const ended = nativeTimeMs(turn.completedAt) ?? previous?.completed_at_ms;
    const duration = Number.isSafeInteger(turn.durationMs) && turn.durationMs >= 0 ? turn.durationMs
      : previous?.duration_ms ?? (ended >= started ? ended - started : undefined);
    const meta = { ...previous, id: turn.id, status: finishedTurn(previous) ? previous.status : turn.status ?? previous?.status,
      ...(started != null ? { started_at_ms: started } : {}), ...(ended != null ? { completed_at_ms: ended } : {}),
      ...(Number.isFinite(duration) ? { duration_ms: duration } : {}) };
    this.remember(this.turnStates, key, meta);
    return meta;
  }
  updateTurnRevision(bucket, id) {
    bucket.updatedTurns.delete(id);
    bucket.revision = this.nextRevision++;
    bucket.updatedTurns.set(id, bucket.revision);
    if (bucket.updatedTurns.size > LIVE_LIMIT) {
      const [removed, revision] = bucket.updatedTurns.entries().next().value;
      bucket.updatedTurns.delete(removed);
      bucket.turnRevisionFloor = Math.max(bucket.turnRevisionFloor, revision);
    }
  }
  supersedeTurn(agent, bucket, turn) {
    const meta = { ...turn, superseded: true };
    this.remember(this.turnStates, `${agent.threadId}:${turn.id}`, meta);
    this.updateTurnRevision(bucket, turn.id);
    return meta;
  }
  rememberHistoryTurn(agent, turn, older) {
    const previous = this.turnStates.get(`${agent.threadId}:${turn.id}`);
    const meta = this.rememberTurn(agent.threadId, turn);
    const bucket = this.bucket(agent.id);
    if (previous && !finishedTurn(previous) && finishedTurn(meta)) this.updateTurnRevision(bucket, turn.id);
    const latest = this.turnStates.get(`${agent.threadId}:${bucket.latestTurnId}`);
    // A native successor closes the visible interval even if the original
    // writer left no completion event or timing behind.
    if (!foldableTurn(meta) && (older && turn.id !== bucket.latestTurnId || latest?.started_at_ms > meta.started_at_ms)) {
      return this.supersedeTurn(agent, bucket, meta);
    }
    if (!older && !bucket.latestTurnId) bucket.latestTurnId = turn.id;
    return meta;
  }
  stage(item, threadId, turnId, entry = item) {
    if (entry.completedAtMs != null || item.completedAtMs != null || this.turnStates.get(`${threadId}:${turnId}`)?.status === 'completed') return 'completed';
    return entry.startedAtMs != null || item.startedAtMs != null ? 'started' : undefined;
  }
  observe(message) {
    const p = message?.params ?? {};
    if (message.method === 'thread/started' && p.thread?.id) {
      const name = p.thread.name || p.thread.agentNickname;
      if (typeof name === 'string' && name) this.remember(this.agentNames, p.thread.id, name.slice(0, 512));
    }
    const agent = this.controller.threads.get(p.threadId);
    // Never follow descendant IDs, even when they are tracked by the controller.
    if (!agent || agent.threadId !== p.threadId) return;
    if (message.method === 'item/started' || message.method === 'item/completed') {
      if (visible(p.item)) {
        const meta = this.turnStates.get(`${p.threadId}:${p.turnId}`);
        if (meta?.opening_item_id === null && inputItem(p.item.type) && p.item.id) meta.opening_item_id = p.item.id;
        const previous = this.bucket(agent.id).entries.find(entry => entry.turn_id === p.turnId && entry.id === p.item.id);
        const startedAtMs = p.item.startedAtMs ?? (message.method === 'item/started' ? p.startedAtMs : undefined) ?? previous?.started_at_ms;
        const item = previous?.message?.delivery === 'async' && p.item.delivery == null ? { ...p.item, delivery: 'async' } : p.item;
        const entry = simplify(this.decorate(removeGuidance(item, this.controller.guidance)), p.turnId, false, message.method === 'item/completed' ? 'completed' : 'started', startedAtMs, agent.threadId);
        const ended = timestamp(p.completedAtMs ?? p.item.completedAtMs);
        if (entry.message && ended) entry.completed_at_ms = ended;
        this.put(agent, entry);
      }
      return;
    }
    if (['turn/started', 'turn/completed'].includes(message.method) && p.turn?.id) {
      const meta = this.rememberTurn(p.threadId, p.turn);
      if (message.method === 'turn/started' || p.turn.itemsView === 'full') {
        meta.opening_item_id ??= p.turn.items?.find(item => inputItem(item.type))?.id ?? null;
      }
      const bucket = this.bucket(agent.id);
      if (message.method === 'turn/started' && !foldableTurn(meta)) {
        const previous = this.turnStates.get(`${agent.threadId}:${bucket.latestTurnId}`);
        const accepted = agent.turnId === meta.id && !(meta.started_at_ms < previous?.started_at_ms);
        if (!previous || previous.id === meta.id || accepted || meta.started_at_ms > previous.started_at_ms) {
          if (previous && previous.id !== meta.id && !foldableTurn(previous)) this.supersedeTurn(agent, bucket, previous);
          bucket.latestTurnId = meta.id;
        }
      }
      this.updateTurnRevision(bucket, meta.id);
      if (message.method === 'turn/completed' && p.turn.status === 'completed') {
        const knownAsync = new Set(bucket.entries.filter(entry => entry.turn_id === meta.id && entry.message?.delivery === 'async').map(entry => entry.id));
        const items = (p.turn.items ?? []).map(item => knownAsync.has(item.id) && item.delivery == null ? { ...item, delivery: 'async' } : item);
        if (p.turn.itemsView === 'full') meta.final_item_id = items.findLast(item => item.id && finalAnswer(item))?.id ?? null;
        for (const item of items) {
          if (!item.id || item.type !== 'agentMessage' || messagePhase(item.phase) !== 'final_answer' || typeof item.text !== 'string') continue;
          const old = bucket.entries.find(entry => entry.turn_id === p.turn.id && entry.id === item.id);
          const final = simplify(item, p.turn.id, false, 'completed', item.startedAtMs ?? old?.started_at_ms, agent.threadId);
          const ended = timestamp(item.completedAtMs) ?? old?.completed_at_ms;
          if (ended) final.completed_at_ms = ended;
          this.put(agent, final);
        }
        for (const entry of [...bucket.entries]) {
          if (entry.turn_id === p.turn.id && entry.message && !entry.message.complete && finalAnswer({ ...entry.data, ...entry.message, type: entry.type })) {
            this.put(agent, { ...entry, message: { ...entry.message, complete: true, is_final: true } });
          }
        }
      }
    }
    if (message.method === 'thread/compacted') {
      const bucket = this.bucket(agent.id);
      const entry = [...bucket.entries].reverse().find(entry => entry.type === 'contextCompaction' && (!p.turnId || entry.turn_id === p.turnId));
      if (entry && entry.data?.stage !== 'completed') this.put(agent, { ...entry, data: { ...entry.data, stage: 'completed' } });
    }
    if (['item/agentMessage/delta', 'item/commandExecution/outputDelta'].includes(message.method) && typeof p.delta === 'string' && p.itemId) {
      const bucket = this.bucket(agent.id);
      const old = bucket.entries.find((x) => x.id === p.itemId && x.turn_id === p.turnId);
      const isCommand = message.method === 'item/commandExecution/outputDelta';
      const field = isCommand ? 'aggregatedOutput' : 'text';
      const text = (old?.data?.[field] ?? '') + p.delta;
      if (!isCommand && old?.message?.complete) return;
      const entry = simplify({ ...old?.data, ...(old?.message ? { phase: old.message.phase, delivery: old.message.delivery } : {}),
        id: p.itemId, type: isCommand ? 'commandExecution' : 'agentMessage', [field]: text }, p.turnId);
      if (entry.message && old?.message?.truncated) entry.message.truncated = true;
      this.put(agent, entry);
    }
  }
  revision({ target, revision } = {}) {
    const agent = this.find(target), bucket = this.bucket(agent.id);
    const summary = { agent: this.summary(agent), revision: `${bucket.revisionPrefix}${bucket.revision}` };
    if (revision === summary.revision) return summary;
    // A cursor from a different helper, an evicted bucket, or a legacy client
    // needs the whole retained snapshot. Clients merge both forms by item ID.
    const cursor = typeof revision === 'string' ? REVISION_CURSOR.exec(revision) : null;
    const sequence = Number(cursor?.[2]);
    const validCursor = Number.isSafeInteger(sequence);
    const sameBucket = validCursor && cursor[1] === bucket.revisionPrefix;
    const since = sameBucket && sequence >= Math.max(bucket.entryRevisionFloor, bucket.turnRevisionFloor) && sequence < bucket.revision ? sequence : 0;
    const legacyCursor = Number.isSafeInteger(revision) && revision > 0;
    // Metadata-only rollover needs a fresh retained snapshot without asking
    // the client to recover native items it has already received.
    const historyGap = sameBucket ? sequence < bucket.entryRevisionFloor : validCursor || legacyCursor;
    // Order against all retained entries before selecting the changed ones.
    const entries = orderWaits(bucket.entries).filter(entry => this.entryRevisions.get(entry) > since);
    const inputTurns = new Set(bucket.entries.filter(entry => inputItem(entry.type)).map(entry => entry.turn_id));
    const turnIds = new Set(entries.map(entry => entry.turn_id));
    for (const [id, changedAt] of bucket.updatedTurns) if (changedAt > since) turnIds.add(id);
    const turns = [...turnIds].map(id => {
      const meta = this.turnStates.get(`${agent.threadId}:${id}`);
      // Attaching after turn/started yields only a suffix until history arrives.
      return meta && !meta.opening_item_id && inputTurns.has(id) ? { ...meta, history_start_loaded: false } : meta;
    }).filter(Boolean);
    return { ...summary, entries, ...(turns.length ? { turns } : {}), ...(historyGap ? { history_gap: true } : {}) };
  }
  projectRecord(record, agent, turnId) {
    const item = record.item;
    let input = removeGuidance(item, this.controller.guidance);
    const text = singleText(item);
    if (this.messageInputs && text !== undefined && input.type === 'userMessage' && !input.message_origin) {
      const evidence = this.messageInputs.match(agent, turnId, text);
      if (evidence) input = { ...input, ...evidence };
    }
    const entry = simplify(this.decorate(input), turnId, record.outputDeferred === true,
      this.stage(item, agent.threadId, turnId, record), record.startedAtMs ?? item.startedAtMs, agent.threadId);
    const ended = timestamp(record.completedAtMs ?? item.completedAtMs);
    if (entry.message && ended) entry.completed_at_ms = ended;
    return entry;
  }
  async itemPage(agent, turnId, cursor, limit) {
    const page = await this.client.request('thread/items/list', { threadId: agent.threadId, turnId, limit, sortDirection: 'desc',
      deferOutput: { commandExecution: true, mcpToolCall: true }, ...(cursor ? { cursor } : {}) });
    if (this.receipts && !this.messageInputs && page.data?.some(({ item }) => item && singleText(item) !== undefined &&
        !item.message_origin && !item.content[0].text.startsWith(claudeMessagePrefix) && !item.content[0].text.startsWith('[Direct message from the user]\n\n'))) {
      this.messageInputs = await this.receipts.messageInputs().catch(() => null);
    }
    return page;
  }
  async readProcessPage(agent, { turn_id: turnId, cursor, limit }) {
    const result = await this.itemPage(agent, turnId, cursor, limit);
    if ((result.data?.length ?? 0) > limit) throw new Error('Native history page exceeded its requested limit.');
    const entries = (result.data ?? []).filter(record => (!record.turnId || record.turnId === turnId) && visible(record.item))
      .map(record => this.projectRecord(record, agent, turnId));
    return { entries: orderWaits(entries.reverse()) };
  }
  async history({ target, cursor, limit = 30, character_budget: characterBudget, fold_turns: foldTurns = false, process_page: processPage, process_neighbors: processNeighbors,
    request_budget: requestBudget = HISTORY_REQUEST_LIMIT } = {}) {
    const agent = this.find(target);
    if (!Number.isInteger(requestBudget) || requestBudget < 1 || requestBudget > HISTORY_REQUEST_LIMIT) throw new TypeError(`request_budget must be between 1 and ${HISTORY_REQUEST_LIMIT}.`);
    if (processPage !== undefined) {
      if (!validProcessPage(processPage)) throw new TypeError('Invalid turn process page.');
      if (processNeighbors !== undefined) {
        if (!Array.isArray(processNeighbors) || processNeighbors.length > PROCESS_NEIGHBOR_LIMIT ||
            !processNeighbors.every(page => validProcessPage(page) && page.turn_id === processPage.turn_id)) {
          throw new TypeError('Invalid turn process neighbors.');
        }
        const locators = [processPage, ...processNeighbors].map(page => JSON.stringify([page.cursor ?? null, page.limit]));
        if (new Set(locators).size !== locators.length) throw new TypeError('Duplicate turn process page.');
      }
      const result = await this.readProcessPage(agent, processPage);
      if (processNeighbors === undefined) return result;
      const batch = { ...result, neighbors: [] };
      let remaining = PROCESS_BATCH_CHARACTER_BUDGET - JSON.stringify(batch).length;
      // Preserve the anchor even when its preview fills the whole budget. A
      // failed or oversized neighbor ends the contiguous prefix immediately.
      for (const neighbor of processNeighbors.slice(0, requestBudget - 1)) {
        if (remaining <= 0) break;
        let page;
        try { page = await this.readProcessPage(agent, neighbor); } catch { break; }
        remaining -= JSON.stringify(page).length + Number(batch.neighbors.length > 0);
        if (remaining < 0) break;
        batch.neighbors.push(page);
      }
      return batch;
    }
    if (processNeighbors !== undefined) throw new TypeError('Turn process neighbors require a primary page.');
    if (characterBudget !== undefined && (!Number.isInteger(characterBudget) || characterBudget < 16000 || characterBudget > 100000)) throw new TypeError('character_budget must be between 16000 and 100000.');
    const maxLimit = characterBudget === undefined ? 50 : 400;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw new TypeError(`limit must be between 1 and ${maxLimit}.`);
    if (cursor != null && (!cursor || typeof cursor !== 'object' || Array.isArray(cursor))) throw new TypeError('Invalid history cursor.');
    let { turn_id: turnId, turns_cursor: turnsCursor, turn_page_cursor: turnPageCursor, items_cursor: itemsCursor, final_item_id: finalItemId,
      seen_turn_cursors: seenTurns = [], seen_item_cursors: seenItems = [] } = cursor ?? {};
    const validToken = (v) => v == null || (typeof v === 'string' && v.length > 0);
    const validSeen = (v) => Array.isArray(v) && v.length <= 64 && v.every((s) => typeof s === 'string' && s.length > 0) && new Set(v).size === v.length;
    if (![turnId, turnsCursor, turnPageCursor, itemsCursor, finalItemId].every(validToken) || !validSeen(seenTurns) || !validSeen(seenItems) ||
        (!turnId && (itemsCursor || seenItems.length || finalItemId !== undefined)) || (!foldTurns && finalItemId !== undefined)) throw new TypeError('Invalid history cursor.');
    seenTurns = new Set(seenTurns); seenItems = new Set(seenItems);
    const entries = [], turns = new Map();
    // Bound work even when native pages contain only hidden or empty items.
    let requests = 0, done = false, projectedChars = 2;
    // A resumed cursor may outlive the small metadata cache or the helper.
    if (turnId && cursor && Object.hasOwn(cursor, 'turn_page_cursor') && !this.turnStates.has(`${agent.threadId}:${turnId}`)) {
      const page = await this.client.request('thread/turns/list', { threadId: agent.threadId, limit: 1, sortDirection: 'desc',
        itemsView: 'notLoaded', ...(turnPageCursor ? { cursor: turnPageCursor } : {}) });
      requests++;
      if (page.data?.[0]?.id === turnId) turns.set(turnId, this.rememberHistoryTurn(agent, page.data[0], !!turnPageCursor));
    }
    const advance = (current, next, seen) => {
      if (!validToken(next)) throw new Error('Invalid native history cursor.');
      if (current) {
        if (seen.has(current)) throw new Error('Repeated native history cursor.');
        seen.add(current);
      }
      if (next && seen.has(next)) throw new Error('Repeated native history cursor.');
      return next ?? null;
    };
    while (entries.length < limit && requests < requestBudget && !done && (characterBudget === undefined || projectedChars < characterBudget)) {
      if (!turnId) {
        turnPageCursor = turnsCursor ?? null;
        const page = await this.client.request('thread/turns/list', { threadId: agent.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded', ...(turnsCursor ? { cursor: turnsCursor } : {}) });
        requests++;
        turnsCursor = advance(turnsCursor, page.nextCursor, seenTurns);
        turnId = page.data?.[0]?.id;
        if (turnId && !validToken(turnId)) throw new Error('Invalid native turn ID.');
        if (turnId) {
          turns.set(turnId, this.rememberHistoryTurn(agent, page.data[0], !!turnPageCursor));
          // Select only from a descending scan that started against a native
          // completion. An older continuation from an active turn cannot know
          // which answer, if any, appeared after it began.
          if (foldTurns && page.data[0].status === 'completed') finalItemId = null;
        }
        else if (!turnsCursor) done = true;
        continue;
      }
      const pageLimit = Math.min(50, limit - entries.length);
      const pageCursor = itemsCursor ?? null;
      const page = await this.itemPage(agent, turnId, pageCursor, pageLimit);
      requests++;
      if ((page.data?.length ?? 0) > pageLimit) throw new Error('Native history page exceeded its requested limit.');
      itemsCursor = advance(itemsCursor, page.nextCursor, seenItems);
      const meta = this.turnStates.get(`${agent.threadId}:${turnId}`);
      const records = page.data ?? [];
      const fold = foldTurns && foldableTurn(meta);
      if (fold && finalItemId === null) {
        const candidate = records.find(({ item, turnId: owner }) => (owner ?? turnId) === turnId && item?.id && finalAnswer(item));
        if (candidate) finalItemId = candidate.item.id;
      }
      if (meta) turns.set(turnId, foldTurns ? { ...meta, history_start_loaded: !itemsCursor,
        ...(finalItemId || finalItemId === null && !itemsCursor ? { final_item_id: finalItemId } : {}) } : meta);
      const projected = [];
      let run;
      for (const record of records) {
        const item = record.item, actualTurn = record.turnId ?? turnId;
        if (!visible(item)) continue;
        const phase = messagePhase(item.phase);
        const processMessage = item.type === 'agentMessage' && (item.delivery === 'async' || phase === 'final_answer' &&
          item.id !== finalItemId && (meta?.status !== 'completed' || finalItemId !== undefined));
        if (fold && actualTurn === turnId && item.id && (processItem(item.type, phase) || processMessage)) {
          if (!run) {
            run = { type: 'turnProcessPage', turn_id: turnId, cursor: pageCursor, limit: pageLimit, ids: [] };
            projected.push(run);
          }
          run.ids.push(item.id);
        } else {
          run = null;
          projected.push(this.projectRecord(record, agent, actualTurn));
        }
      }
      for (const entry of projected) if (entry.type === 'turnProcessPage') entry.ids.reverse();
      projectedChars += projected.reduce((total, entry) => total + JSON.stringify(entry).length + 1, 0);
      if (!entries.length && projected.length) projectedChars--;
      entries.push(...projected);
      if (!itemsCursor) {
        turnId = null; finalItemId = undefined; seenItems = new Set();
        if (!turnsCursor) done = true;
      }
    }
    const next_cursor = done ? null : { ...(turnId ? { turn_id: turnId, items_cursor: itemsCursor ?? null, ...(foldTurns ? { turn_page_cursor: turnPageCursor ?? null } : {}),
      ...(finalItemId !== undefined ? { final_item_id: finalItemId } : {}) } : {}), ...(turnsCursor ? { turns_cursor: turnsCursor } : {}), ...(seenTurns.size ? { seen_turn_cursors: [...seenTurns].slice(-64) } : {}), ...(seenItems.size ? { seen_item_cursors: [...seenItems].slice(-64) } : {}) };
    const result = { agent: this.summary(agent), entries: orderWaits(entries.reverse()), ...(turns.size ? { turns: [...turns.values()] } : {}), next_cursor };
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') >= 4 * 1024 * 1024) throw new Error('Projected history exceeds the 4 MiB bridge limit.');
    return result;
  }
  async detail({ target, turn_id, item_id, offset = 0, file_path, view, export: exportMessage, bulk, expand, copy } = {}) {
    const agent = this.find(target);
    if (typeof turn_id !== 'string' || !turn_id || typeof item_id !== 'string' || !item_id) throw new TypeError('turn_id and item_id are required.');
    if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid detail offset.');
    if (file_path !== undefined && (typeof file_path !== 'string' || !file_path)) throw new TypeError('Invalid file path.');
    if (view !== undefined && view !== 'output' && view !== 'communication' && view !== 'message' && view !== 'media') throw new TypeError('Invalid detail view.');
    if (view === 'media' && (file_path !== undefined || bulk !== undefined || expand !== undefined || exportMessage !== undefined)) throw new TypeError('Invalid media request.');
    if (exportMessage !== undefined && (view !== 'communication' || exportMessage !== true)) throw new TypeError('Invalid export request.');
    if (bulk !== undefined && (bulk !== true || !['message', 'communication'].includes(view) || exportMessage)) throw new TypeError('Invalid bulk request.');
    if (exportMessage && (file_path !== undefined || offset !== 0)) throw new TypeError('Invalid export request.');
    if (expand !== undefined && (expand !== true || !['message', 'communication'].includes(view) || offset !== 0 || file_path !== undefined || bulk !== undefined || exportMessage !== undefined)) throw new TypeError('Invalid expand request.');
    if (copy !== undefined && (copy !== true && copy !== 'file' || offset !== 0 || bulk !== undefined || expand !== undefined || exportMessage !== undefined || !(file_path === undefined ? view === 'message' : view === undefined))) throw new TypeError('Invalid copy request.');
    const pageSize = bulk ? 524288 : 16000;
    const page = await this.client.request('thread/items/read', { threadId: agent.threadId, turnId: turn_id, itemIds: [item_id] });
    const record = page.data?.[0];
    const item = record?.item;
    if (view === 'media') {
      if (item?.id !== item_id || (record?.turnId != null && record.turnId !== turn_id)) throw new Error('Media item is unavailable.');
      let { images, omitted, truncated } = collectImages(removeGuidance(item, this.controller.guidance));
      if (truncated && ['mcpToolCall', 'dynamicToolCall'].includes(item.type)) {
        const recovered = await this.rolloutMedia.lookup(agent.threadId, turn_id, item_id);
        if (recovered) {
          const found = collectImages({ output: recovered });
          if (found.images.length && !found.truncated) ({ images, omitted, truncated } = found);
        }
      }
      const batch = await Promise.all(images.slice(offset, offset + 8).map(async image => {
        const result = await materializeImage(image, (buffer, mime) => this.exportImage(buffer, mime), path => this.exportPreview(path));
        const inline = result.previewable && result.path ? await this.inlinePreview(result.path) : null;
        return inline ? { ...result, ...inline } : result;
      }));
      return { images: batch, count: images.length, next_offset: offset + 8 < images.length ? offset + 8 : null, ...(omitted ? { omitted: true, notice: truncated ? '原始图片数据已被截断，无法恢复完整图片。' : 'Image scan reached its limit; additional images may not be listed.' } : {}) };
    }
    if (view === 'communication') {
      if (file_path !== undefined || item?.id !== item_id || (record?.turnId != null && record.turnId !== turn_id)) throw new Error('Communication item is unavailable.');
      const message = communication(item, agent.threadId);
      if (!message) throw new Error('Communication item is unavailable.');
      if (exportMessage) return this.exportCommunication(message.text);
      if (expand) return this.expandText(message.text);
      const text = message.text, next_offset = offset + pageSize < text.length ? offset + pageSize : null;
      return { text: text.slice(safeBoundary(text, offset), safeBoundary(text, offset + pageSize)), next_offset, format: offset === 0 && next_offset === null ? 'markdown' : 'text', total_length: text.length };
    }
    if (view === 'message') {
      if (file_path !== undefined || item?.id !== item_id || (record?.turnId != null && record.turnId !== turn_id) || !['agentMessage', 'parentMessage', 'directUserMessage', 'userMessage'].includes(item.type)) throw new Error('Message item is unavailable.');
      const text = formatItem(removeGuidance(item, this.controller.guidance));
      if (copy !== undefined) {
        if (item.type !== 'agentMessage' || typeof item.text !== 'string') throw new Error('Reply is unavailable.');
        return this.prepareCopy(text, copy);
      }
      if (expand) return this.expandText(text);
      const next_offset = offset + pageSize < text.length ? offset + pageSize : null;
      return { text: text.slice(safeBoundary(text, offset), safeBoundary(text, offset + pageSize)), next_offset, format: offset === 0 && next_offset === null ? 'markdown' : 'text', total_length: text.length };
    }
    if (copy !== undefined && (item?.id !== item_id || (record?.turnId != null && record.turnId !== turn_id))) throw new Error('File change is unavailable.');
    if (!visible(item)) return { text: '', next_offset: null };
    const change = file_path !== undefined && item.type === 'fileChange' ? fileChanges(item).find(change => change.path === file_path) : null;
    if (file_path !== undefined && !change) throw new Error('File is not part of this recorded change.');
    if (copy !== undefined) return this.prepareCopy(fileChangeSource(change).text, copy);
    if (change) return { ...fileChangePage(change, offset), file_path };
    const outputOnly = view === 'output' && OUTPUT_TYPES.has(item.type);
    const text = (outputOnly ? formatItemOutput : formatItem)(removeGuidance(item, this.controller.guidance));
    const next_offset = offset + 16000 < text.length ? offset + 16000 : null;
    return { text: text.slice(offset, offset + 16000), next_offset, ...(outputOnly ? { format: 'source' } : {}) };
  }
  prepareCopy(text, copy) {
    // process.run captures 4 MiB of stdout. Account for JSON escaping and the
    // newline appended by the bridge before returning even an in-limit reply.
    const result = { text };
    if (copy === true && text.length <= MAX_CLIPBOARD_LENGTH && Buffer.byteLength(JSON.stringify(result), 'utf8') < 4 * 1024 * 1024) return result;
    return this.exportCommunication(text);
  }
  async expandText(text) {
    const total_length = text.length;
    if (total_length <= 48000) return { text, format: 'markdown', total_length, external: false };
    const end = safeBoundary(text, 48000) === 48000 ? 48000 : 47999;
    return { text: text.slice(0, end), format: 'text', total_length, external: true, ...await this.exportCommunication(text) };
  }
}
