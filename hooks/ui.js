import { requestBridge as bridge, pickFiles, pasteAttachments } from './bridge.js';
import { agentIcon, agentVisual, displayLabel, agentDisplayName } from './presentation.js';
import { toolSections, communicationFailure } from './tool-presentation.js';
import { activityIcon, contextIndicator, disclosureIcon, jumpIcon, copyIcon, copyPendingIcon, copiedIcon, copyFailedIcon, copyFileIcon } from './tool-icons.js';
import { normalizeMessageMarkdown } from './message-markdown.js';
import { orderWaits } from '../shared/activity-order.mjs';
import { foldableTurn, mergeTurnMetadata } from '../shared/turn-history.mjs';
import { durationLabel, finalTimestamp, turnTimeline, expandProcessReferences, processPageError } from './turn-history.js';
import { renderDiff } from './diff-view.js';
import { fileChangeSummary, fileChangeSource } from '../shared/file-changes.mjs';
import { compactKey, GROUP_RENDER_LIMIT, INPUT_RENDER_LIMIT, nativeRenderBudget, RENDER_LIMIT } from './render-budget.js';
import { paneMarkerOffset, paneScroll, probeDenial } from './pane-scroll.js';
import { historyWindowCost, historyWindowFits, planHistoryWindow } from './history-window.js';
import { collectHistoryGap, HISTORY_GAP_PROBE_LIMIT, restartHistoryGap } from './history-gap.js';
import { bandSections, cropBandSections, historyBand, historyCoreLimit, maxBandRows } from './history-band.js';
import { mostRecentAgent, renderAgentDirectory } from './agent-directory.js';
import { fileViewEntries, appendFilePage } from './file-stream.js';
import { parseUnifiedDiffDetailed } from '../shared/unified-diff.mjs';
import { MAX_CLIPBOARD_LENGTH } from '../shared/clipboard.mjs';
import { nativeGraphicButton, retainedCopyButtons } from './native-graphic-button.js';

const PANE = 'codex_subagent_activity';
const PANE_REVISION = { plugin: 'codex-subagents', key: 'paneRevision' };
const ENTRY_REVISION = { plugin: 'codex-subagents', key: 'entryRevision' };
let paneRevision = 0;
let entryRevision = 0;
let entrySignature = '';
const MAX_DETAILS = 16;
// Candidate safety cap only; actual visible content is chosen by render cost.
const VISIBLE_ENTRIES = 400;
const RAW_WINDOW_LIMIT = 400;
let copyIntent = 0;
const copyLabels = { pending: '正在复制…', copied: '已复制', failed: '复制失败，请重试', file: '已保存完整内容' };
const copyIcons = { pending: copyPendingIcon, copied: copiedIcon, failed: copyFailedIcon, file: copyFileIcon };
const copyLabelWidth = Math.max(...Object.values(copyLabels).map(label => label.length));
const copyIconSize = Math.max(copyIcon.length, ...Object.values(copyIcons).map(source => source.length));
const copyNoticeAllowance = { nodes: 2, chars: 512, wireChars: 512 };
const clipboardUnavailable = new Set(['no-clipboard', 'no-surface', 'unanswered']);
const safe = (value) => String(value).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '�');
const idOf = (agent) => agent.agent_id || agent.id;
const summaryFields = ['thread_id', 'name', 'model', 'reasoning_effort', 'context_source', 'permissions_mode', 'context_used_tokens', 'context_limit_tokens', 'status', 'user_paused', 'user_control_status', 'created_at_ms', 'last_activity_at_ms', 'parent_continuation_pending', 'turn_id', 'turn_origin', 'final_report_pending'];
const summaries = (agents) => agents.map((agent) => ({ agent_id: idOf(agent), ...Object.fromEntries(summaryFields.filter((key) => Object.hasOwn(agent, key)).map((key) => [key, agent[key]])) }));
const entryKey = (entry) => `${entry.turn_id || ''}:${entry.id}`;
const nativeGapAnchor = entry => entry.turn_id && !String(entry.id).startsWith('action:');
const detailKey = (entry, filePath, view) => JSON.stringify([entryKey(entry), filePath ?? null, ...(view ? [view] : [])]);
const detailFor = (page, entry, filePath, view) => page.details.get(detailKey(entry, filePath, view));
function cacheDetail(page, key, value) {
  page.details.delete(key); page.details.set(key, value);
  while (page.details.size > MAX_DETAILS) page.details.delete(page.details.keys().next().value);
}
function cacheFileDetail(page, key, value, foldKey) {
  page.fileDetails ??= new Map();
  page.fileDetails.delete(key); page.fileDetails.set(key, { ...value, foldKey });
  // Tool-output cache churn must never evict a file being read. Reclaim only
  // closed files; their next expansion can reload them without moving a reader.
  const files = [...page.fileDetails];
  let size = files.reduce((sum, [, detail]) => sum + (detail.chunks ?? []).reduce((n, chunk) => n + chunk.text.length, 0), 0);
  for (const [candidate, detail] of files) {
    if (page.fileDetails.size <= MAX_DETAILS && size <= 16 * 1024 * 1024) break;
    if (candidate === key || state.folds.has(detail.foldKey)) continue;
    page.fileDetails.delete(candidate);
    size -= (detail.chunks ?? []).reduce((n, chunk) => n + chunk.text.length, 0);
  }
}
const groupable = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch']);
const outputTypes = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'functionCallOutput']);
function attachmentName(path, index) {
  const name = path.split(/[\\/]/).at(-1) || path, ext = /\.[^.]{1,10}$/.exec(name)?.[0] || '';
  if (/\.(?:png|jpe?g|gif|webp|bmp)$/i.test(ext) && /(?:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|[\da-f]{24,})/i.test(name)) return `图片 ${index + 1}${ext}`;
  const width = (text) => [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 2 : 1), 0);
  if (width(name) <= 26) return name;
  let prefix = '', used = 0;
  for (const char of name.slice(0, ext ? -ext.length : undefined)) { const cells = char.charCodeAt(0) > 255 ? 2 : 1; if (used + cells > 24 - width(ext)) break; prefix += char; used += cells; }
  return `${prefix}…${ext}`;
}
function imageSize(image, bodyColumns, maxColumns = 24, maxRows = 10) {
  const available = Number.isFinite(bodyColumns) && bodyColumns > 0 ? Math.max(1, Math.floor(bodyColumns) - 4) : maxColumns;
  const limit = Math.max(1, Math.min(255, maxColumns, available));
  const aspect = Number.isFinite(image.width) && image.width > 0 && Number.isFinite(image.height) && image.height > 0 ? image.height / image.width : 0.75;
  const columns = Math.max(1, Math.min(limit, Math.floor(maxRows * 2 / aspect)));
  return { columns, rows: Math.max(1, Math.min(255, maxRows, Math.round(columns * aspect / 2))) };
}
const integrationOf = (entry) => {
  if (!['mcpToolCall', 'dynamicToolCall'].includes(entry.type)) return '';
  const d = entry.data || {}, source = d.server || d.namespace || (/^mcp__([^_]+)__/.exec(d.tool || '')?.[1]) || '';
  return /fastctx/i.test(`${source} ${d.tool || ''}`) ? 'FastCtx' : source;
};
const fastctxTitles = { inspect_local_file: '读取本地文件', grep: '搜索文件内容', glob: '匹配文件路径', run: '运行命令', run_background: '启动后台任务', job_output: '读取任务输出', job_list: '查看后台任务', job_kill: '停止后台任务', replace: '替换文件内容' };
function toolTitle(data) {
  if (typeof data.display_title === 'string' && data.display_title.trim()) return data.display_title;
  if (typeof data.appContext?.actionName === 'string' && data.appContext.actionName.trim()) return data.appContext.actionName;
  const tool = typeof data.tool === 'string' ? data.tool : '', server = typeof data.server === 'string' ? data.server : '';
  const name = tool.split('__').at(-1);
  if ((/fastctx/i.test(server) || /fastctx/i.test(tool)) && fastctxTitles[name]) return fastctxTitles[name];
  return tool ? `使用 ${server ? `${server} / ` : ''}${tool}` : '使用工具';
}
function searchDescription(data) {
  const action = data.action && typeof data.action === 'object' ? data.action : {};
  const query = data.query || action.query || data.title || action.title || data.url || action.url || (Array.isArray(action.queries) ? action.queries.join('、') : '');
  const verb = ['open_page', 'openPage'].includes(action.type) ? '打开网页' : ['find_in_page', 'findInPage'].includes(action.type) ? '查找页面内容' : '搜索';
  return `${verb}${typeof query === 'string' && query ? `：${query}` : ''}`;
}
function planText(data) {
  if (typeof data.text === 'string') return data.text;
  const steps = data.steps ?? data.plan;
  if (typeof steps === 'string') return steps;
  if (Array.isArray(steps)) return steps.map((step) => `- ${typeof step === 'string' ? step : step?.step ?? step?.description ?? ''}${step?.status ? `（${step.status}）` : ''}`).join('\n');
  return '';
}
function delegationDescription(data) {
  const name = [data.name, ...(Array.isArray(data.names) ? data.names : [])].filter(Boolean).map(agentDisplayName).join('、') || '子代理';
  const statuses = Array.isArray(data.agents) ? data.agents.map((agent) => agent?.status) : Array.isArray(data.agent_statuses) ? data.agent_statuses : typeof data.agent_status === 'string' ? [data.agent_status] : [];
  if (statuses.length && statuses.every((status) => status === 'completed')) return `${name}已完成`;
  if (data.tool === 'spawnAgent' || data.tool === 'followupTask' || data.tool === 'resumeAgent') return `${name}${data.stage === 'started' ? '正在启动' : '开始工作'}`;
  const action = { wait: '等待子代理', sendInput: '发送消息', sendMessage: '发送消息', interruptAgent: '请求停止', closeAgent: '关闭子代理', listAgents: '查看子代理' }[data.tool];
  return action ? `${action}${name === '子代理' ? '' : `：${name}`}` : `${name}已更新`;
}
function changeLabel(change) {
  const hasCounts = Number.isInteger(change.added) && Number.isInteger(change.removed);
  const filename = path => safe(typeof path === 'string' ? path.split(/[\\/]/).at(-1) : '文件');
  const name = filename(change.path), move = typeof change.move_path === 'string' ? ` → ${filename(change.move_path)}` : '';
  const verb = { add: '已创建', delete: '已删除', update: '已编辑' }[change.kind] || '已更改';
  return `${verb} ${name}${move}${hasCounts ? ` +${change.added} -${change.removed}` : ''}`;
}
function messageOrigin(entry) {
  if (entry.type === 'parentMessage') return 'parent';
  if (entry.type === 'directUserMessage') return 'user';
  const origin = entry.data?.message_origin;
  if (entry.type === 'userMessage' && (origin === 'parent' || origin === 'user')) return origin;
}
const description = (entry) => {
  const d = entry.data || {};
  if (typeof entry.communication?.title === 'string' && entry.communication.title.trim()) return entry.communication.title;
  const origin = messageOrigin(entry);
  if (origin === 'parent') return 'Claude';
  if (origin === 'user') return 'User';
  if (entry.type === 'userMessage') return '消息';
  if (entry.type === 'agentMessage') return 'Codex';
  if (entry.type === 'commandExecution') return `运行命令 ${d.command || ''}`;
  if (entry.type === 'mcpToolCall' || entry.type === 'dynamicToolCall') return toolTitle(d);
  if (entry.type === 'fileChange') return `修改文件 ${Array.isArray(d.changes) ? d.changes.map((change) => change.path).filter(Boolean).join('、') : ''}`;
  if (entry.type === 'collabAgentToolCall' || entry.type === 'collabToolCall') return delegationDescription(d);
  if (entry.type === 'imageView' || entry.type === 'imageGeneration') return `图片 ${[d.path || d.savedPath || d.saved_path, d.contentType || d.content_type].filter((value) => typeof value === 'string').join(' · ')}`;
  if (entry.type === 'webSearch') return searchDescription(d);
  if (entry.type === 'contextCompaction') return d.stage === 'started' ? '正在压缩上下文 · 可能需要几分钟' : d.stage === 'completed' ? '上下文已压缩' : '上下文压缩记录';
  if (entry.type === 'subAgentActivity') {
    const rawName = d.display_name || d.name || d.agentPath || '子代理';
    const pathName = typeof d.agentPath === 'string' ? d.agentPath.split('/').at(-1) : null;
    const name = rawName.startsWith('/root/') || rawName === pathName ? rawName.split('/').at(-1).replace(/_/g, ' ') : rawName;
    return `${agentDisplayName(name)} ${({ started: '开始工作', interacted: '已互动', interrupted: '已停止', completed: '已完成' })[d.kind] || '已更新'}`;
  }
  if (entry.type === 'plan') return '计划';
  if (entry.type === 'functionCallOutput') return `工具返回${d.name ? `：${d.name}` : ''}`;
  if (entry.type === 'hookPrompt') return '补充指令';
  if (entry.type === 'sleep') return '等待';
  if (entry.type === 'enteredReviewMode') return '开始审查';
  if (entry.type === 'exitedReviewMode') return '审查结束';
  return typeof d.display_title === 'string' && d.display_title.trim() ? d.display_title : '活动';
};
const body = (entry) => {
  const d = entry.data || {};
  if (entry.type === 'webSearch') {
    const action = d.action && typeof d.action === 'object' ? d.action : {};
    const results = Array.isArray(d.results) ? d.results.flatMap((result) => result && typeof result === 'object' ? [result.title, result.url] : []) : [];
    return [d.query, action.query, ...(Array.isArray(action.queries) ? action.queries : []), action.pattern, d.title, action.title, d.url, action.url, ...results].filter((v) => typeof v === 'string' && v).join('\n') || entry.preview || '';
  }
  if (entry.type === 'plan') return planText(d) || entry.preview || '';
  if (typeof d.text === 'string') return d.text;
  if (entry.type === 'userMessage' && Array.isArray(d.content)) return d.content.map((part) => part.text || '').filter(Boolean).join('\n\n');
  if (typeof entry.preview === 'string') return entry.preview;
  return JSON.stringify(d, null, 2);
};

// Groups preserve the original items and only join adjacent calls in one turn.
export function groupEntries(entries) {
  const groups = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (entry.type === 'turnProcessPending' && last?.type === entry.type && last.items[0].pageKey === entry.pageKey) {
      last.items.push(entry); continue;
    }
    const sameTool = !['mcpToolCall', 'dynamicToolCall'].includes(entry.type) || (integrationOf(entry) ? integrationOf(last?.items[0] || {}) === integrationOf(entry) : last?.items[0]?.data?.tool === entry.data?.tool);
    if (groupable.has(entry.type) && last && last.type === entry.type && last.turn_id === entry.turn_id && sameTool) last.items.push(entry);
    else groups.push({ type: entry.type, turn_id: entry.turn_id, integration: integrationOf(entry), items: [entry] });
  }
  return groups;
}

// The caller feeds its existing low-frequency observe result to observeUI.
// There are no session hooks, model calls, or delivery acknowledgements here.
const state = { agents: [], selected: null, requested: null, view: 'agent', error: '', opened: false, timer: null, pages: new Map(), controls: new Map(), folds: new Set(), scroll: new Map(), restore: false, generation: 0 };
const directory = { openOffset: 0, completedOffset: 0, offset: 0, loading: false, error: '', request: null, minute: 0, restore: null, actions: new Map(), confirmStopAll: false, stopFeedback: '' };
let toggleQueue = Promise.resolve();
const mergeSummaries = (agents) => {
  const previous = new Map(state.agents.map(agent => [idOf(agent), agent]));
  return summaries(agents).map(agent => ({ ...previous.get(idOf(agent)), ...agent }));
};
const failureText = (error) => safe(error?.message || error?.error?.message || error?.error || (typeof error === 'string' ? error : JSON.stringify(error)) || '连接未返回有效响应').slice(0, 400);
function restoreNativeOrder(live, history, positions) {
  const matched = new Map(), seen = new Set();
  for (const entry of history) {
    const index = positions.get(entryKey(entry));
    if (!entry.turn_id || index === undefined || seen.has(index)) continue;
    seen.add(index);
    if (!matched.has(entry.turn_id)) matched.set(entry.turn_id, []);
    matched.get(entry.turn_id).push(index);
  }
  let changed = false;
  for (const indices of matched.values()) {
    if (!indices.some((index, i) => i && index < indices[i - 1])) continue;
    // Reorder only same-turn rows that this native batch actually returned.
    // Live-only records and other turns retain their positions and identities.
    const records = indices.map(index => live[index]);
    indices.sort((a, b) => a - b);
    indices.forEach((slot, i) => { live[slot] = records[i]; positions.set(entryKey(records[i]), slot); });
    changed = true;
  }
  return changed;
}
function mountedTurn(page, id) {
  const belongs = entry => entry.turn_id === id;
  return page.renderedWindow?.entries.some(belongs) || page.upperBand?.entries?.some(belongs) || page.lowerBand?.entries?.some(belongs);
}
function releaseReadTurns(page, all = false) {
  if (!page.readTurns?.size) return false;
  let changed = false;
  for (const id of page.readTurns) {
    if (!all && mountedTurn(page, id)) continue;
    page.openTurns.delete(id);
    page.readTurns.delete(id);
    changed = true;
  }
  if (changed) page.timeline = null;
  return changed;
}
function mergeLive(page, entries, prepend = false, turns = []) {
  let changed = false;
  page.turns ??= new Map();
  for (const turn of turns) {
    const old = page.turns.get(turn.id);
    // History may return after a final stream notification, or be the first
    // source to learn that a formerly active turn has finished.
    const next = mergeTurnMetadata(old, turn, prepend);
    if (page.surface === 'desktop' && !page.followTail && !foldableTurn(old) && foldableTurn(next) &&
        !page.openTurns?.has(turn.id) && mountedTurn(page, turn.id)) {
      // Keep an already mounted process in place through completion. Only
      // these temporary openings are released, never a manual disclosure.
      (page.openTurns ??= new Set()).add(turn.id);
      (page.readTurns ??= new Set()).add(turn.id);
    }
    if (JSON.stringify(next) !== JSON.stringify(old)) { page.turns.set(turn.id, next); changed = true; }
  }
  if (!entries.length) {
    if (changed) page.timeline = null;
    return changed;
  }
  // Live deltas and deferred page reads can alternate throughout a long
  // turn. Build the lookup once; keep it aligned with the canonical array.
  let positions = page.livePositions;
  if (!positions) {
    positions = page.livePositions = new Map();
    for (let index = 0; index < page.live.length; index++) positions.set(entryKey(page.live[index]), index);
  }
  if (prepend) {
    const history = expandProcessReferences(entries);
    if (restoreNativeOrder(page.live, history, positions)) changed = true;
    // Insert gaps at the matching native record. The live cache can contain a
    // prompt and answer while some intervening process records are absent.
    const insertions = new Map(), seen = new Set();
    let pending = [], last = -1;
    const insert = index => {
      if (!pending.length) return;
      insertions.set(index, (insertions.get(index) ?? []).concat(pending)); pending = [];
    };
    for (const entry of history) {
      const key = entryKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      const index = positions.get(key);
      if (index === undefined) pending.push(entry);
      else {
        insert(index); last = index;
        const old = page.live[index];
        const origin = !messageOrigin(old) && messageOrigin(entry);
        const process = entry.type === 'turnProcessRef' && old.type === 'agentMessage' && !old.turn_process;
        const completeMessage = entry.message?.complete && (!old.message?.complete || entry.message.is_final && !old.message?.is_final ||
          entry.message.delivery === 'async' && old.message?.delivery !== 'async');
        if (origin || process || entry.turn_input && !old.turn_input || entry.completed_at_ms && !old.completed_at_ms || completeMessage) {
          page.live[index] = { ...old, ...(entry.completed_at_ms ? { completed_at_ms: entry.completed_at_ms } : {}),
            ...(origin ? { data: { ...old.data, message_origin: origin } } : {}), ...(entry.turn_input ? { turn_input: entry.turn_input } : {}),
            ...(process ? { turn_process: true } : {}),
            ...(completeMessage ? { data: entry.data, preview: entry.preview, message: entry.message } : {}) };
          changed = true;
        }
      }
    }
    insert(last + 1);
    if (insertions.size) {
      const merged = [];
      for (let i = 0; i <= page.live.length; i++) {
        const inserted = insertions.get(i);
        if (inserted) for (const entry of inserted) { positions.set(entryKey(entry), merged.length); merged.push(entry); }
        if (i < page.live.length) {
          const entry = page.live[i];
          positions.set(entryKey(entry), merged.length); merged.push(entry);
        }
      }
      page.live = merged; changed = true;
    }
    if (changed) { page.timeline = null; page.reconciledInputs = null; }
    return changed;
  }
  for (const entry of entries) {
    const index = positions.get(entryKey(entry));
    if (index === undefined) { positions.set(entryKey(entry), page.live.length); page.live.push(entry); changed = true; }
    else {
      const previous = page.live[index];
      const staleMessage = previous.message?.complete && entry.message && !entry.message.complete;
      const value = { ...(staleMessage ? previous : entry), ...(entry.started_at_ms == null && previous.started_at_ms != null ? { started_at_ms: previous.started_at_ms } : {}),
        ...(!messageOrigin(entry) && messageOrigin(previous) ? { data: { ...entry.data, message_origin: messageOrigin(previous) } } : {}),
        ...(!entry.turn_input && previous.turn_input ? { turn_input: previous.turn_input } : {}),
        ...(entry.type === 'agentMessage' && (previous.turn_process || previous.type === 'turnProcessRef') ? { turn_process: true } : {}),
        ...(entry.completed_at_ms == null && previous.completed_at_ms != null ? { completed_at_ms: previous.completed_at_ms } : {}) };
      if (previous.message?.delivery === 'async' && value.message && value.message.delivery !== 'async') {
        value.message = { ...value.message, delivery: 'async', is_final: false };
      }
      if (JSON.stringify(page.live[index]) !== JSON.stringify(value)) { page.live[index] = value; changed = true; }
    }
  }
  if (changed) { page.timeline = null; page.reconciledInputs = null; }
  return changed;
}
function fileStreamDetail(page, entry, path) {
  const loaded = page.fileDetails?.get(detailKey(entry, path));
  if (loaded?.chunks) return loaded;
  const change = entry.data?.changes?.find(item => item.path === path);
  const raw = change?.content ?? change?.unified_diff ?? change?.diff;
  if (entry.file_preview?.complete === false || entry.deferred || typeof raw !== 'string' || raw.length >= 4096 || raw.includes('[truncated]')) return loaded;
  const source = fileChangeSource(change);
  return { chunks: [{ offset: 0, ...source, rows: source.format === 'diff' ? parseUnifiedDiffDetailed(source.text) : undefined }], next_offset: null, offset: 0 };
}
function reconcileInputs(all) {
  if (!all.some(entry => ['parentMessage', 'directUserMessage', 'userMessage'].includes(entry.type) && String(entry.id).startsWith('action:'))) return all;
  const copies = new Map(), matchedActions = new Set(), nativeMetadata = new Map();
  for (const entry of all) {
    if (!entry.turn_id || !['userMessage', 'parentMessage', 'directUserMessage'].includes(entry.type)) continue;
    const attachments = entry.data?.attachments ?? entry.data?.content?.filter(part => ['localImage', 'mention'].includes(part.type)) ?? [];
    if (!entry.input_digest && (entry.deferred || (entry.preview?.length ?? 0) >= 4096)) continue;
    const key = JSON.stringify([entry.turn_id, entry.input_digest ?? [body(entry), attachments.map(part => part.path)]]);
    if (!copies.has(key)) copies.set(key, { parent: [], user: [], unknown: [], actions: [] });
    const group = copies.get(key);
    group[String(entry.id).startsWith('action:') ? 'actions' : messageOrigin(entry) ?? 'unknown'].push(entry);
  }
  const match = (native, action) => {
    matchedActions.add(action);
    nativeMetadata.set(native, { ...native, ...(!native.turn_input && action.turn_input ? { turn_input: action.turn_input } : {}),
      data: { ...native.data, message_origin: messageOrigin(action) } });
  };
  for (const group of copies.values()) {
    const pending = [];
    for (const action of group.actions) {
      const native = group[messageOrigin(action)]?.shift();
      if (native) match(native, action);
      else pending.push(action);
    }
    // With conflicting senders or multiple indistinguishable native records,
    // retain the original rows. An action must account for exactly one echo.
    if (group.unknown.length === 1 && pending.length && new Set(pending.map(messageOrigin)).size === 1) match(group.unknown[0], pending[0]);
  }
  return matchedActions.size ? all.filter(entry => !matchedActions.has(entry)).map(entry => nativeMetadata.get(entry) ?? entry) : all;
}
function conversationEntries(all, page) {
  const entries = page ? page.reconciledInputs ??= reconcileInputs(all) : reconcileInputs(all);
  if (!page) return orderWaits(entries);
  let timeline = turnTimeline(entries, page.turns, turnId => page.openTurns?.has(turnId), page.processPages, page.readTurns);
  // Until the first native page arrives, show one loading row in place.
  // Hundreds of pending IDs would displace the final reply and clamp the
  // scrollbar to the new, temporary end before any step was visible.
  const opening = page.openingProcess;
  if (opening) timeline = timeline.filter(item => item.type !== 'turnProcessPending' ||
    item.turn_id !== opening.turn_id || item.id === opening.id);
  return timeline.flatMap(entry => fileViewEntries(entry, page.agentId, { isOpen: key => state.folds.has(key), getDetail: path => fileStreamDetail(page, entry, path) }));
}
function refreshTimeline(page) {
  const old = drawnWindow(page), first = old.entries[0];
  page.timeline = conversationEntries(page.live, page);
  if (page.navigationTimeline) return;
  const indices = new Map(page.timeline.map((entry, index) => [entryKey(entry), index]));
  if (!page.followTail && first) {
    const key = entryKey(first), source = entryKey(first.fileView?.source ?? first);
    let start = indices.get(key) ?? -1;
    if (start < 0) start = page.timeline.findIndex(entry => entryKey(entry.fileView?.source ?? entry) === source);
    if (start >= 0) {
      // Hydrating the next tool page may split one file change into several
      // entries. Keep both ends of a measured window so those extra rows
      // cannot invalidate its height or its reverse path.
      const last = page.bandCore ? indices.get(entryKey(old.entries.at(-1))) : undefined;
      const size = Math.min(RAW_WINDOW_LIMIT, last >= start ? last - start + 1 :
        old.entries.length + Math.max(0, page.timeline.length - old.total));
      page.windowStart = start; page.windowEnd = start + size;
      page.windowSize = size;
    }
  }
  page.renderedGroups = page.renderedGroups?.flatMap(group => indices.has(group.key) ? [{ ...group, start: indices.get(group.key), end: indices.get(group.key) + group.end - group.start }] : []);
  page.renderedWindow = null;
}
function retainedHistoryWindow(page, previous) {
  const first = previous.entries[0];
  if (!first || page.followTail) return;
  const entries = page.timeline ??= conversationEntries(page.live, page);
  const start = entries.findIndex(entry => entryKey(entry) === entryKey(first));
  if (start < 0) return;
  const next = previous.entries[1];
  if (first.type === 'turnSummary' && first.open && next?.turn_id === first.turn_id) {
    // An older continuation of this turn inserts its records after the
    // summary. Advance the retained window from the first unchanged body row
    // so the newly available prefix can enter through normal navigation.
    const body = entries.findIndex(entry => entryKey(entry) === entryKey(next));
    if (body > start + 1) return { start: body, count: previous.entries.length - 1 };
  }
  return { start, count: previous.entries.length };
}

// Live rows are replaced, never edited in place. Fold headers are synthesized
// again when building a timeline, so compare their small display fields too.
function sameRows(before, after, start, end) {
  if (!before || start < 0 || end > after.length || end > before.length) return false;
  for (let i = start; i < end; i++) {
    const a = before[i], b = after[i];
    if (a === b) continue;
    if (a.type !== 'turnSummary' || b.type !== a.type || a.turn_id !== b.turn_id ||
        a.duration_ms !== b.duration_ms || a.status !== b.status || a.open !== b.open ||
        a.hasProcess !== b.hasProcess || a.firstPage !== b.firstPage) return false;
  }
  return true;
}
function reuseReadingBands(page, previous) {
  const all = page.timeline, upper = page.upperBand, lower = page.lowerBand;
  const end = lower?.groups?.at(-1)?.end;
  // Only suppress a repaint if both timelines extend beyond the fully
  // mounted neighbourhood. A change at either seam still needs a new tree.
  if (!page.liveBuffer || !lower?.open || page.windowAnchor || page.bandExposure || page.navigationTimeline ||
      !end || end >= previous.total || end >= all.length || lower.timeline !== previous.timeline ||
      upper && upper.timeline !== previous.timeline ||
      !sameRows(previous.timeline, all, upper?.groups?.[0]?.start ?? previous.start, end)) return false;
  page.renderedWindow = { ...previous, timeline: all, total: all.length };
  if (upper) upper.timeline = all;
  lower.timeline = all;
  if (page.lowerPrefix) page.lowerPrefix.timeline = all;
  return true;
}
function retainLiveReadingWindow(page, previous) {
  const all = page.timeline ??= conversationEntries(page.live, page);
  const oldEnd = previous.start + previous.entries.length;
  let start = previous.start, end = oldEnd;
  const matches = (index, entry) => all[index] && entry && entryKey(all[index]) === entryKey(entry);
  if (previous.entries.length && (!matches(start, previous.entries[0]) || !matches(end - 1, previous.entries.at(-1)))) {
    // Finishing a turn can fold hundreds of rows before the reader. Preserve
    // surviving groups by identity. Ordinary append and text deltas skip this scan.
    const indices = new Map(all.map((entry, index) => [entryKey(entry), index]));
    const position = entry => indices.get(entryKey(entry));
    const first = previous.entries.find(entry => indices.has(entryKey(entry)));
    const last = previous.entries.findLast(entry => indices.has(entryKey(entry)));
    if (first) {
      start = position(first); end = Math.max(start + 1, position(last) + 1);
      page.renderedGroups = page.renderedGroups?.flatMap(group => {
        const last = previous.entries[group.end - previous.start - 1];
        const from = indices.get(group.key), to = last && position(last);
        return from != null && to >= from ? [{ ...group, start: from, end: to + 1 }] : [];
      });
    } else {
      const summary = all.findIndex(entry => entry.turn_id === previous.entries[0].turn_id && entry.type === 'turnSummary');
      start = summary >= 0 ? summary : Math.min(start, Math.max(0, all.length - 1));
      end = Math.min(all.length, start + previous.entries.length);
      page.renderedGroups = null;
    }
  }
  // Measured Desktop windows have a downstream band. Other surfaces can put
  // the next records directly below the current groups up to the same budget.
  if (!page.hasHistoryBands && oldEnd === previous.total) end = Math.min(all.length, start + RAW_WINDOW_LIMIT);
  page.windowStart = start; page.windowEnd = end; page.windowSize = Math.max(1, end - start);
}
const PROCESS_PARALLEL_READS = 2;
const PROCESS_BATCH_SIZE = 4;
const PROCESS_CACHE_LIMIT = 16;
function currentProcessPane(id, page) {
  return state.opened && state.selected === id && state.pages.get(id) === page && !state.imagePreview;
}
function awaitingProcessLayout(page, view) {
  if (!page.openTurns?.size) return false;
  // The first paint precedes the read. Likewise the cache may be ready
  // before the placeholder has been replaced in the mounted timeline.
  const loading = entry => entry.type === 'turnProcessPending' && !entry.error;
  return view.entries.some(loading) || page.lowerBand?.entries?.some(loading);
}
function processViewportPages(page) {
  const view = drawnWindow(page), timeline = page.navigationTimeline ?? page.timeline;
  // The native bands can become the core without a navigation callback. Resolve
  // them before promotion, and never count warm pages against outstanding work.
  const band = frame => page.hasHistoryBands && view.timeline && frame?.timeline === view.timeline ? frame.entries : [];
  const upper = band(page.upperBand), lower = band(page.lowerBand);
  const candidates = new Map();
  const add = item => {
    const entry = item.fileView?.source ?? item;
    if (!entry.pageKey || candidates.has(entry.pageKey) || !page.openTurns.has(entry.turn_id)) return false;
    candidates.set(entry.pageKey, entry);
    return true;
  };
  const mounted = [...upper, ...view.entries, ...lower];
  const backward = page.processDirection < 0;
  for (const item of backward ? mounted.slice().reverse() : mounted) add(item);
  for (const step of backward ? [-1, 1] : [1, -1]) {
    let i = step < 0 ? view.start - upper.length - 1 : view.start + view.entries.length + lower.length;
    for (let checked = 0, added = 0; checked < 100 && timeline[i] && added < PROCESS_BATCH_SIZE; checked++, i += step) {
      if (add(timeline[i])) added++;
    }
  }
  return { candidates, mounted };
}
function queueProcessHydration($, id, page, delay = 0) {
  if (page.processHydration || !page.openTurns?.size) return;
  const generation = state.generation;
  const request = {};
  page.processHydration = request;
  $.clock.after(delay, () => {
    if (page.processHydration !== request) return;
    page.processHydration = null;
    if (state.generation === generation) hydrateVisibleProcess($, id, page);
  });
}
function revealCachedProcess($, page, mounted) {
  if (!page.processPages?.size) return;
  const layoutChanged = mounted.some(item => {
    const entry = item.fileView?.source ?? item;
    if (!entry.pageKey) return false;
    const cached = page.processPages.get(entry.pageKey), hydrated = cached?.records?.has(entry.id);
    return entry.type === 'turnProcessPending' ? hydrated || entry.error !== processPageError(cached) : !hydrated;
  });
  if (!layoutChanged) return;
  // A promoted strip has an explicit height. Do not clip real content to
  // the former one-line placeholder when a slow page arrives after a wheel.
  if (drawnWindow(page).entries.some(entry => entry.type === 'turnProcessPending' && page.processPages.get(entry.pageKey)?.records)) {
    page.bandCore = null; page.bandTrail = null; page.waitingBand = null;
  }
  refreshTimeline(page);
  void invalidateTailLayout($, page);
}
async function loadProcessPage($, id, ref, neighbors = []) {
  const page = pageFor(id), pages = page.processPages ??= new Map();
  const previous = pages.get(ref.pageKey), generation = state.generation;
  if (previous?.loading || previous?.records?.has(ref.id) || (page.processInFlight ?? 0) >= PROCESS_PARALLEL_READS || !page.openTurns?.has(ref.turn_id)) return;
  const request = { loading: true, turnId: ref.turn_id };
  const batch = [ref, ...neighbors];
  for (const item of batch) pages.set(item.pageKey, request);
  page.processInFlight = (page.processInFlight ?? 0) + 1;
  const current = () => state.generation === generation && currentProcessPane(id, page) && page.openTurns.has(ref.turn_id);
  try {
    if (previous?.error && current()) { refreshTimeline(page); await invalidate($); }
    if (!current() || pages.get(ref.pageKey) !== request) return;
    const result = await bridge($, 'ui_history', { target: id, process_page: ref.locator,
      ...(neighbors.length ? { process_neighbors: neighbors.map(item => item.locator) } : {}) });
    if (!current() || pages.get(ref.pageKey) !== request) return;
    if (!Array.isArray(result.entries)) throw new Error(failureText(result));
    for (const [index, item] of batch.entries()) {
      const entries = index ? result.neighbors?.[index - 1]?.entries : result.entries;
      if (!Array.isArray(entries) || pages.get(item.pageKey) !== request) break;
      const records = new Map(entries.map(entry => [entry.id, { ...entry, pageKey: item.pageKey }]));
      if (!(item.processIds ?? [item.id]).every(itemId => records.has(itemId))) {
        if (index) break;
        throw new Error('历史记录位置已变更');
      }
      pages.delete(item.pageKey);
      pages.set(item.pageKey, { records, turnId: item.turn_id });
    }
  } catch (error) {
    if (current() && pages.get(ref.pageKey) === request) {
      pages.set(ref.pageKey, { error: failureText(error), turnId: ref.turn_id });
    }
  } finally {
    page.processInFlight--;
    const opening = pages.get(page.openingProcess?.pageKey);
    if (opening?.records || opening?.error) page.openingProcess = null;
    // A legacy helper or a large page may return just the first result.
    for (const item of batch) if (pages.get(item.pageKey) === request) pages.delete(item.pageKey);
    if (!page.processInFlight && current() && !page.navigationTimeline && !page.disclosurePlacement?.running && !page.bandExposure) {
      revealCachedProcess($, page, processViewportPages(page).mounted);
    }
    if (currentProcessPane(id, page)) queueProcessHydration($, id, page, 12);
  }
}
function hydrateVisibleProcess($, id, page) {
  if (!currentProcessPane(id, page) || !page.openTurns?.size || page.disclosurePlacement?.running ||
      page.navigating || page.navigationRequest || page.bandExposure) return;
  const { candidates, mounted } = processViewportPages(page);
  const pages = page.processPages ??= new Map();
  for (const [key, value] of pages) {
    if (pages.size <= PROCESS_CACHE_LIMIT) break;
    if (!value.loading && !candidates.has(key)) pages.delete(key);
  }
  revealCachedProcess($, page, mounted);
  const pending = [...candidates.values()].filter(entry => entry.type === 'turnProcessPending' && !pages.has(entry.pageKey));
  for (let i = 0; i < pending.length && (page.processInFlight ?? 0) < PROCESS_PARALLEL_READS;) {
    const first = pending[i++], neighbors = [];
    while (neighbors.length < PROCESS_BATCH_SIZE - 1 && pending[i]?.turn_id === first.turn_id) neighbors.push(pending[i++]);
    void loadProcessPage($, id, first, neighbors);
  }
}
async function placeDisclosure($, id, page, { key, entry, generation, geometry, keepHeight = false, closing = keepHeight, inline = false }, apply) {
  if (state.generation !== generation || !currentProcessPane(id, page)) return;
  holdWindow(page);
  cancelNavigation(page, true);
  page.tailRequest = null;
  const wasFollowing = page.nativeFollowing;
  page.nativeFollowing = false;
  const scrollGeneration = ++page.scrollGeneration;
  const position = page.scrollGeometry ?? geometry;
  const offset = state.scroll.get(id) ?? geometry?.offset ?? 0;
  const preserve = page.surface === 'desktop' && Number.isFinite(position?.bodyRows);
  const placement = { key, running: preserve, minHeight: preserve && keepHeight ? offset + position.bodyRows : 0 };
  page.disclosurePlacement = placement;
  const current = () => state.generation === generation && currentProcessPane(id, page) && page.disclosurePlacement === placement;
  const canPlace = () => current() && page.scrollGeneration === scrollGeneration;
  let before, observed = false, suppressed = false;
  if (preserve) {
    for (const block of ['start', 'end']) {
      const probe = { probing: true, observe(e) {
        observed = true;
        const clipped = e.offset < 0 || (block === 'start' ? e.offset >= paneEnd(e) : e.offset === 0);
        if (!clipped) before = { block, offset: e.offset, viewport: Math.max(0, e.offset - e.by) };
        return { deny: probeDenial };
      } };
      const result = await scrollPane($, { to: { key }, block }, canPlace, probe).catch(() => ({ deny: 'not painted' }));
      suppressed = !observed && !result?.deny;
      if (suppressed || before || !canPlace()) break;
    }
  }
  if (!current()) return;
  const entryId = entryKey(entry);
  holdDisclosureWindow(page, entryId);
  // Some hosts invoke the Button callback without routing scroll events to
  // our hook. A stale or missing key, in contrast, can still be measured
  // with the new marker on the following paint.
  const marker = canPlace() && preserve && !suppressed ? `codex_read_anchor_${id}_${++navigationSequence}` : null;
  if (marker) {
    if (inline) placement.marker = marker;
    else { page.measureAnchor = entryId; page.measureKey = marker; }
  }
  let changed;
  try {
    const revision = paneRevision;
    changed = apply();
    if (revision === paneRevision) await invalidate($);
    if (marker) {
      for (const delay of [0, 16, 32, 64]) {
        if (!canPlace()) break;
        if (delay) await new Promise(resolve => $.clock.after(delay, resolve));
        if (!canPlace()) break;
        await refreshPaneGeometry($, page).catch(() => {});
        const targetOffset = e => {
          const clipped = e.offset < 0 || (before?.block === 'end' ? e.offset === 0 : e.offset >= paneEnd(e));
          const target = before && !clipped ? before.viewport + e.offset - before.offset : offset;
          return Math.max(0, Math.min(paneEnd(e), target));
        };
        const args = { to: { key: marker }, block: before?.block ?? 'start' };
        let sample;
        const probe = { probing: true, observe(e) {
          sample = { target: targetOffset(e), viewport: Math.max(0, e.offset - e.by) };
          return { deny: probeDenial };
        } };
        await scrollPane($, args, canPlace, probe).catch(() => {});
        if (!sample || !canPlace()) continue;
        // A same-cell commit rounds the native pixel position. Only move for
        // an actual displacement, or to release native end following.
        if (sample.target === sample.viewport && !wasFollowing) break;
        const result = await scrollPane($, args, canPlace, null, targetOffset).catch(() => ({ deny: 'not painted' }));
        if (!result?.deny) break;
      }
    }
  } finally {
    placement.running = false;
    placement.marker = null;
    if (marker && page.measureKey === marker && !page.navigationOwner) page.measureAnchor = null;
    if (current()) queueProcessHydration($, id, page);
  }
  if (closing && marker && canPlace() && reachesTail(page, drawnWindow(page))) {
    // Only a user-initiated collapse may resume at a shorter bottom. Do not
    // infer that intent from automatic folds or ordinary resize callbacks.
    const position = await readViewport($, canPlace);
    const view = drawnWindow(page);
    if (position && canPlace() && reachesTail(page, view) && !awaitingProcessLayout(page, view) &&
        atPaneBottom(position.offset, position.contentRows, position.bodyRows, 'desktop')) {
      resetTailWindow(page);
      await requestTail($, id);
    }
  }
  return changed;
}
async function toggleTurnProcess($, id, page, key, entry, generation, geometry) {
  if (Boolean(page.openTurns?.has(entry.turn_id)) !== entry.open) return;
  const applied = await placeDisclosure($, id, page, { key, entry, generation, geometry, keepHeight: entry.open }, () => {
    page.shortFillDirection = page.processDirection = 1;
    page.openTurns ??= new Set();
    page.openingProcess = !entry.open && page.hasHistoryBands ? entry.firstPage : null;
    if (entry.open) {
      page.openTurns.delete(entry.turn_id);
      for (const [pageKey, value] of page.processPages ?? []) {
        if (value.turnId === entry.turn_id && !value.records) page.processPages.delete(pageKey);
      }
    } else page.openTurns.add(entry.turn_id);
    refreshTimeline(page);
    return true;
  });
  if (applied && state.generation === generation && !entry.open && entry.firstPage) {
    const first = entry.firstPage;
    const next = new Map();
    const start = page.livePositions?.get(entryKey(first));
    if (page.openingProcess === first && start != null) {
      for (let i = start + 1; i < page.live.length && i <= start + 100; i++) {
        const item = page.live[i];
        if (item.turn_id !== first.turn_id || !item.locator || item.pageKey === first.pageKey || page.processPages?.has(item.pageKey)) continue;
        if (!next.has(item.pageKey)) next.set(item.pageKey, item);
        if (next.size === PROCESS_BATCH_SIZE - 1) break;
      }
    }
    void loadProcessPage($, id, first, [...next.values()]);
  }
}
function timelineWindow(page, count = page.windowSize ?? VISIBLE_ENTRIES, from) {
  const all = page.navigationTimeline ?? (page.timeline ??= conversationEntries(page.live, page));
  const tail = page.followedBandWindow;
  if (page.followTail && tail?.timeline === all && !page.windowAnchor && !page.adding) {
    return { entries: all.slice(tail.start, tail.end), start: tail.start, total: all.length };
  }
  if (page.adding) {
    const { direction, start, end, count } = page.adding;
    const from = direction < 0 ? Math.max(0, start - count) : start;
    const to = direction > 0 ? Math.min(all.length, end + count) : end;
    return { entries: all.slice(from, to), start: from, total: all.length };
  }
  const lastStart = Math.max(0, all.length - count);
  const anchor = page.windowAnchor ? all.findIndex(entry => entryKey(entry) === page.windowAnchor) : -1;
  // Budget retries shrink the count and pass the previous start. In tail mode
  // recalculate from the end for each retry, unless an expanded item is held.
  const preferred = page.followTail && anchor < 0 ? lastStart : (from ?? (page.followTail ? Math.max(0, Math.min(anchor - Math.floor(count / 2), lastStart)) : page.windowStart));
  const start = Math.max(0, Math.min(preferred, Math.max(0, all.length - 1)));
  return { entries: all.slice(start, page.windowEnd != null && !page.followTail ? Math.min(page.windowEnd, start + count) : start + count), start, total: all.length };
}
function drawnWindow(page) { return page.renderedWindow && page.renderedWindow.timeline === (page.navigationTimeline ?? page.timeline) ? page.renderedWindow : timelineWindow(page); }
function holdWindow(page) {
  const view = drawnWindow(page);
  page.windowStart = view.start; page.windowEnd = view.start + view.entries.length;
  page.windowSize = Math.max(1, view.entries.length); page.followTail = false;
}
function holdDisclosureWindow(page, key) {
  const view = drawnWindow(page);
  page.bandCore = null;
  holdWindow(page);
  page.windowAnchor = key;
  page.disclosurePrefix = { first: view.entries[0] && entryKey(view.entries[0]), key };
  const band = page.upperBand, last = band?.entries?.at(-1);
  if (last?.type === 'turnSummary' && entryKey(last) === key && band.timeline === view.timeline) {
    // Retain the physical summary immediately above the core. The newly
    // opened process belongs in the core that begins under it.
    const { seam, rows, columns, bodyRows, cost } = band;
    page.disclosurePrefix.upper = { seam, rows, columns, bodyRows, cost, count: band.entries.length, first: entryKey(band.entries[0]) };
  }
  if (view.entries.some(entry => entryKey(entry) === key)) return;
  const all = page.navigationTimeline ?? (page.timeline ??= conversationEntries(page.live, page));
  const index = all.findIndex(entry => entryKey(entry) === key);
  if (index < 0) return;
  const size = Math.min(all.length, Math.max(1, view.entries.length));
  const start = index < view.start ? index : Math.max(0, index - size + 1);
  page.disclosurePrefix.first = entryKey(all[start]);
  page.windowStart = start; page.windowEnd = start + size; page.windowSize = size;
  page.renderedWindow = null; page.renderedGroups = null;
}
const historyKey = (id, page) => `codex_history_${id}_${page.layoutRevision ?? 0}`;
const tailKey = (id, token) => `codex_tail_${id}_${token || 0}`;
let navigationSequence = 0;
let timelineKeySequence = 0;
let geometryPulse = false;
async function refreshPaneGeometry($, page) {
  if (page.surface !== 'desktop') return;
  // Desktop caches contentRows/keyed outside the props hash. A new tree with
  // unchanged scroll/size otherwise leaves the backend on the previous layout.
  // Retitle the same pane without changing its visible text or keyboard focus;
  // this public props update refreshes geometry without nudging the viewport.
  geometryPulse = !geometryPulse;
  await $.ui.open({ id: PANE, title: geometryPulse ? 'Codex ' : 'Codex', closeOnEscape: true, rows: 24 });
  await new Promise(resolve => $.clock.after(16, resolve));
}
function scrollPane($, args, valid = () => true, controller = null, targetOffset = null) {
  const id = state.selected, generation = state.generation;
  const request = { controller, targetOffset, restore: state.restore, valid: () => state.opened && state.selected === id && state.generation === generation && valid() };
  const run = async () => {
    if (!request.valid()) return { deny: 'obsolete navigation' };
    // Raw Button callbacks can suppress our own scroll hook. A disclosure's
    // keyed move still releases native following, so the next live revision
    // must be able to re-arm it when the reader is at the tail.
    if (!controller?.probing && args.to !== 'end' && state.pages.has(id)) state.pages.get(id).nativeFollowing = false;
    state.programmaticScroll = request;
    try {
      const result = await $.ui.scroll({ in: PANE, ...args });
      if (!result?.deny && request.valid()) {
        if (Number.isFinite(request.offset)) state.scroll.set(id, request.offset);
        if (request.restore) state.restore = false;
      }
      return result;
    }
    finally { if (state.programmaticScroll === request) state.programmaticScroll = null; }
  };
  const operation = (state.scrollQueue || Promise.resolve()).catch(() => {}).then(run);
  state.scrollQueue = operation.catch(() => {});
  return operation;
}
function cancelNavigation(page, keepBandCore = false) {
  page.followedBandWindow = null;
  if (!keepBandCore) page.bandTrail = null;
  if (page.bandExposure && !page.bandExposure.placed) page.bandExposure.frame.rows = page.bandExposure.rows;
  page.bandExposure = null;
  page.bandIntent = 0;
  page.resumeOnBandSize = false;
  if (!keepBandCore) page.bandCore = null;
  page.waitingBand = null;
  page.disclosurePrefix = null;
  page.navigationOwner = null; page.navigationRequest = null;
  page.navigationTimeline = null; page.adding = null; page.navigating = false;
  page.historyBlockedNavigation = null; page.obsoleteScroll = null;
  page.layoutFloor = null; page.measureAnchor = null; page.historyPositionedAt = null;
  page.scroller?.cancel(); page.scroller = null; page.edgeGesture = null; page.readingAnchor = null;
  page.historyApproach = 0; page.boundary = null; page.disclosurePlacement = null;
  page.pendingLowerRead = null; page.lowerExtent = null;
}
function resetTailWindow(page) {
  cancelNavigation(page);
  releaseReadTurns(page, true);
  page.liveBuffer = false;
  page.tailDirty = false;
  page.primeHistoryPages = 2;
  page.nativeFollowing = false;
  page.followTail = true; page.awayFromBottom = false; page.scrollGeneration++;
  page.upwardRead = null;
  page.shortFillDirection = null; page.measureAnchor = null;
  page.windowAnchor = null; page.windowEnd = null; page.windowSize = VISIBLE_ENTRIES; page.renderedWindow = null;
}
function atPaneBottom(offset, contentRows, bodyRows, surface) {
  // Desktop floors viewport rows, rounds scrollTop, and rounds content height
  // up. The physical end can be two cells short of the reported row maximum.
  return offset >= contentRows - bodyRows - (surface === 'desktop' ? 2 : 1);
}
const paneEnd = ({ contentRows, bodyRows }) => Math.max(0, contentRows - bodyRows);
const bandSeamRows = 0.5;
function reachesTail(page, view) {
  const band = page.lowerBand;
  return view && (view.start + view.entries.length >= view.total || band?.open &&
    (band.fluid || band.naturalRows > 0 && band.rows >= band.naturalRows) &&
    band.timeline === view.timeline && band.groups?.at(-1)?.end === view.total);
}
function promoteUpperBand(page, e) {
  const band = page.upperBand, all = page.timeline;
  if (!all || !band?.groups?.length || band.pending || !band.naturalRows || band.rows < band.naturalRows ||
      e.offset + e.bodyRows + 1 > band.rows || band.timeline !== all) return false;
  const first = band.groups[0], last = band.groups.at(-1);
  if (first.start <= 0 || last.end > drawnWindow(page).start) return false;
  // A restored upper strip can reserve more height than its current rows.
  // Pass that slack to the preceding records instead of baking a blank
  // prefix into the new core. Their combined native height stays unchanged.
  const spare = band.rows - band.naturalRows;
  page.bandCore = { first: first.key, last: last.key, lastItem: entryKey(band.entries.at(-1)), rows: band.naturalRows,
    ...(spare > 0 ? { prefixRows: spare } : {}),
    partRows: band.partRows?.slice(), naturalRows: band.naturalRows, partCounts: band.partCounts?.slice() };
  page.bandTrail = null;
  page.windowStart = first.start; page.windowEnd = last.end;
  page.windowSize = last.end - first.start;
  page.renderedWindow = null; page.renderedGroups = band.groups;
  page.upperBand = null; page.lowerBand = null; page.bandIntent = 0;
  page.readingAnchor = null; page.measureAnchor = null; page.historyApproach = -1;
  return true;
}
function promoteLowerBand(page, e) {
  const band = page.lowerBand, all = page.timeline;
  if (!band?.open || !band.naturalRows || band.rows < band.naturalRows || band.pending || band.timeline !== all) return false;
  const first = band.groups[0], last = band.groups.at(-1);
  if (!first || last.end >= all.length) return false;
  let core = page.bandCore, prefixRows;
  if (core) prefixRows = (page.upperBand?.rows ?? 0) + core.rows + bandSeamRows;
  else {
    // Opening a long turn can put the reader directly in a natural-height
    // core. Use its measured prefix instead of forcing a masked reflow at
    // every subsequent lower edge. Reverse travel restores the natural core.
    const prefix = page.lowerPrefix;
    if (!prefix?.rows || prefix.band !== band || prefix.timeline !== all || prefix.upperRows !== page.upperBand?.rows) return false;
    core = { first: prefix.first, last: prefix.last, natural: true };
    prefixRows = prefix.rows + bandSeamRows;
  }
  if (prefixRows > maxBandRows) return false;
  // Exclude the measured composer below the strip. Its height changes
  // with width, wrapping and attachments. A missing measurement is safe.
  if (paneEnd(e) - e.offset + e.bodyRows + 1 > band.rows + (page.processFooter?.rows ?? 0)) return false;
  const remember = frame => frame && { seam: frame.seam, columns: frame.columns, bodyRows: frame.bodyRows,
    rows: frame.rows, open: frame.open, token: ++navigationSequence };
  const trail = page.bandTrail ??= [];
  trail.push({ core, upper: remember(page.upperBand), lower: remember(band),
    end: Math.min(paneEnd(e), Math.max(2, prefixRows + band.rows - e.bodyRows)) });
  // Every component before this band has an explicit native height. Reuse
  // their real measured extent as the prefix for the next window. The older
  // window stays in the trail and is restored on approach from this side.
  page.bandCore = { first: first.key, last: last.key, lastItem: entryKey(band.entries.at(-1)), rows: band.rows, align: 'start', prefixRows };
  page.windowStart = first.start; page.windowEnd = last.end; page.windowSize = last.end - first.start;
  page.renderedWindow = null; page.renderedGroups = band.groups;
  page.upperBand = null; page.lowerBand = null; page.bandIntent = 1;
  page.historyApproach = 1; page.boundary = null; page.pendingLowerRead = null;
  return true;
}
// A scroll payload from the placeholder frame can be many screens out of
// date when the process arrives. Read the painted viewport in a registered
// dispatch so the probe is cancelled without writing a scroll position.
async function readViewport($, current) {
  let position;
  const probe = { probing: true, observe(e) {
    position = { offset: Math.max(0, e.offset - e.by), contentRows: e.contentRows, bodyRows: e.bodyRows };
    return { deny: probeDenial };
  } };
  await scrollPane($, { to: 'end' }, current, probe).catch(() => {});
  if (current()) return position;
}
// Desktop only supplies contentRows on scroll. A reflow can put the footer
// under a stationary viewport, after which there is no more wheel displacement.
function nearProcessEnd(page, extent) {
  return extent?.rows > 0 && page.historyApproach !== -1 && !page.followTail &&
    !page.disclosurePlacement?.running && (!page.edgeGesture || page.edgeGesture.settled) &&
    atPaneBottom(extent.offset, extent.rows, extent.bodyRows, 'desktop');
}
const lowerCheckRetries = 2;
function retryLowerCheck($, page) {
  // A remount can lose the Client post at the one position where the reader
  // cannot generate more movement. Reuse the existing poll, at most twice.
  const extent = page.lowerExtent;
  if (!extent?.request || extent.request !== page.boundary?.token || extent.request === page.lastEdgeRequest ||
      extent.scroll !== page.scrollGeneration || extent.retry >= lowerCheckRetries || page.navigating || page.navigationRequest ||
      page.tailRequest || page.followTail || state.imagePreview) return;
  extent.retry++;
  extent.request = null;
  void invalidate($);
}
async function confirmLowerEdge($, id, page) {
  const generation = state.generation, scroll = page.scrollGeneration, extent = page.lowerExtent;
  const current = () => currentProcessPane(id, page) && state.generation === generation && page.scrollGeneration === scroll &&
    !page.followTail && !page.tailRequest && !page.navigationRequest && !page.navigating && !page.bandExposure;
  if (!current()) return false;
  await refreshPaneGeometry($, page).catch(() => {});
  const position = await readViewport($, current);
  if (!current() || reachesTail(page, drawnWindow(page))) return false;
  if (!position) {
    // The edge post was consumed but Desktop did not supply a viewport.
    // Ask again on a fresh paint, sharing the lost-post retry allowance.
    if (extent && extent === page.lowerExtent && extent.scroll === scroll && extent.retry < lowerCheckRetries) {
      extent.retry++;
      page.historyApproach = 1; page.pendingLowerRead = scroll;
      await invalidate($);
    }
    return false;
  }
  const { offset, contentRows, bodyRows } = position;
  if (awaitingProcessLayout(page, drawnWindow(page))) {
    page.historyApproach = 1; page.pendingLowerRead = scroll;
    return false;
  }
  if (paneEnd(position) - offset > historyMargin(position, true)) return false;
  if (promoteLowerBand(page, position)) {
    await invalidate($);
    queueProcessHydration($, id, page);
    return false;
  }
  return atPaneBottom(offset, contentRows, bodyRows, 'desktop');
}
function restoreBandOnApproach(page, e) {
  const trail = page.bandTrail, all = page.timeline;
  let core = page.bandCore, step;
  while (trail?.length && core?.prefixRows != null && e.offset <= core.prefixRows + e.bodyRows * 2 &&
      e.offset + 1 < trail.at(-1).end) {
    step = trail.pop(); core = step.core;
  }
  if (!step) return false;
  const start = all.findIndex(entry => entryKey(entry) === core.first), last = all.findIndex(entry => entryKey(entry) === (core.lastItem ?? core.last));
  if (start < 0 || last < start) { trail.length = 0; return false; }
  page.bandCore = core.natural ? null : core; page.upperBand = step.upper; page.lowerBand = step.lower;
  page.windowStart = start; page.windowEnd = last + 1; page.windowSize = last - start + 1;
  page.renderedWindow = null; page.renderedGroups = null; page.bandIntent = -1;
  return true;
}
function waitForUpperBand($, id, page) {
  const core = page.waitingBand = page.bandCore, generation = state.generation;
  $.clock.after(600, () => {
    if (!state.opened || state.selected !== id || generation !== state.generation || page.waitingBand !== core) return;
    page.waitingBand = null;
    if ((state.scroll.get(id) || 0) <= 1) return requestHistoryNavigation($, id, -1);
  });
}
// A short remainder at the head of the cache may be smaller than the
// viewport. Join the next cursor first so the two paint positions don't
// overlap during the transfer.
function needsEarlierBatch(page, bodyRows) {
  const band = page.upperBand;
  return band?.groups?.[0]?.start === 0 && page.cursor && !page.historyError &&
    (!band.naturalRows || band.naturalRows - band.rows < 3 * bodyRows);
}
async function resumeUpperBand($, id, page) {
  const geometry = page.scrollGeometry, offset = state.scroll.get(id) ?? 0, band = page.upperBand;
  if (!geometry || !band?.groups?.length || offset > historyMargin(geometry, true)) return false;
  if (promoteUpperBand(page, { ...geometry, offset })) {
    if (offset <= 1) waitForUpperBand($, id, page);
    await invalidate($);
    return true;
  }
  if (needsEarlierBatch(page, geometry.bodyRows)) {
    page.historyApproach = -1;
    await history($, id);
    return true;
  }
  if (band.naturalRows > band.rows) {
    return exposeUpperBand($, id, page, offset);
  }
  if (!band.naturalRows) { page.resumeOnBandSize = true; return true; }
  return band.groups[0].start === 0 && !page.cursor;
}
const reversalSlop = 2;
function exposeUpperBand($, id, page, offset) {
  if (page.bandExposure) return true;
  const frame = page.upperBand, delta = frame.naturalRows - frame.rows;
  if (delta <= 0) return false;
  const token = ++navigationSequence;
  const bodyRows = page.scrollGeometry?.bodyRows || 0;
  const coverRows = offset + bodyRows + 1 + reversalSlop;
  const from = Math.max(0, offset - Math.max(2 * bodyRows, 24));
  const exposure = page.bandExposure = { token, frame, rows: frame.rows, delta, offset, minOffset: offset, attempt: 0, coverRows,
    extent: (page.scrollGeometry?.contentRows || 0) + delta,
    marker: `codex_band_exposure_${id}_${token}`, strip: page.captureBandStrip?.(coverRows, from) };
  frame.rows += delta; page.historyApproach = 0; page.bandIntent = 0;
  page.waitingBand = null; page.resumeOnBandSize = false;
  void invalidate($);
  const retry = () => {
    if (page.bandExposure !== exposure || exposure.running) return;
    if (exposure.attempt++ < 2) { void invalidate($); $.clock.after(350, retry); }
    else { frame.rows = exposure.rows; page.bandExposure = null; void invalidate($); void requestHistoryNavigation($, id, -1); }
  };
  $.clock.after(350, retry);
  return true;
}
async function placeExposedBand($, id, page, token) {
  const exposure = page.bandExposure;
  // Retries redraw the same immutable extent/marker. A delayed first post
  // is just as valid as the most recent one once the native key is present.
  if (!exposure || exposure.running || typeof token !== 'string' || !token.startsWith(`${exposure.token}/`)) return;
  exposure.running = true;
  const current = () => state.opened && state.selected === id && page.bandExposure === exposure && page.upperBand === exposure.frame;
  try {
    // With room ahead, commit just after a wheel packet or once the gesture
    // has gone quiet. A late paint ACK between packets can otherwise replace
    // a newer native scroll with the offset sampled before it.
    const age = Date.now() - page.lastWheelAt;
    if (exposure.offset > 2 * page.scrollGeometry.bodyRows && age > 32 && age < desktopWheelQuietMs) {
      await new Promise(resolve => {
        exposure.onMovement = resolve;
        $.clock.after(desktopWheelQuietMs - age, resolve);
      });
      exposure.onMovement = null;
    }
    for (const delay of [0, 16, 32, 64, 128, 192]) {
      if (!current()) break;
      if (delay) { await new Promise(resolve => $.clock.after(delay, resolve)); await refreshPaneGeometry($, page); }
      const controller = { pending: true, observe: e => {
        // The host can see a wheel before its person event has reached the
        // plugin. Never undo that movement with the earlier frame's offset.
        const native = e.offset - e.by;
        const origin = native >= 0 && native < exposure.offset - reversalSlop &&
          native >= exposure.offset - 2 * e.bodyRows ? native : exposure.offset;
        const target = origin + exposure.delta;
        if (paneEnd(e) < target) return { deny: 'unpainted extent' };
        exposure.target = target;
        return { ...e, offset: target };
      } };
      const result = await scrollPane($, { to: { key: exposure.marker }, block: 'start' }, current, controller).catch(() => ({ deny: 'unpainted' }));
      if (!result?.deny && current() && exposure.target != null) { exposure.placed = true; state.scroll.set(id, exposure.target); break; }
    }
  } finally {
    if (page.bandExposure === exposure) {
      if (!exposure.placed) exposure.frame.rows = exposure.rows;
      page.bandExposure = null; page.historyApproach = 0;
      await invalidate($);
      queueProcessHydration($, id, page);
      if (!exposure.placed) void requestHistoryNavigation($, id, -1);
    }
  }
}
const historyMargin = (geometry, desktop) => desktop ? Math.max(2, Math.ceil(paneEnd(geometry) / 5)) : Math.max(2, (geometry.bodyRows || 12) * 2);
const samePaneGeometry = (a, b) => a && a.contentRows === b.contentRows && a.bodyRows === b.bodyRows;
const desktopWheelQuietMs = 180;
function desktopMovement(e, offset, oldGeometry) {
  const from = e.offset - e.by;
  const projected = Math.min(offset, paneEnd(e));
  const current = Math.abs(from - offset) <= 2;
  if (!e.by || !current && Math.abs(from - projected) > 2 || e.offset === projected) return 0;
  // A changed bottom can move the native scrollbar without a wheel event.
  if (atPaneBottom(e.offset, e.contentRows, e.bodyRows, 'desktop') && oldGeometry && !samePaneGeometry(oldGeometry, e) &&
      (Math.abs(e.offset - projected) <= 2 || atPaneBottom(offset, oldGeometry.contentRows, oldGeometry.bodyRows, 'desktop'))) return 0;
  return projected === offset || !current ? e.by : e.offset - projected;
}
function currentTail(id, page, request) {
  return currentProcessPane(id, page) && page.tailRequest === request && page.followTail &&
    request.generation === state.generation && request.scrollGeneration === page.scrollGeneration;
}
function awaitTailPaint($, page, request) {
  // The last update may be the only one. A suspended Client can lose its
  // post; ask for the same paint again, never scroll from a timer callback.
  if (page.surface !== 'desktop' || request.running || request.paintTimer) return;
  let retries = 0;
  const retry = () => {
    request.paintTimer = null;
    if (page.surface !== 'desktop' || request.running || !currentTail(page.agentId, page, request)) return;
    if (++retries > 2) {
      page.tailRequest = null;
    } else {
      request.attempt++;
      request.paintTimer = $.clock.after(900, retry);
    }
    return invalidate($);
  };
  request.paintTimer = $.clock.after(500, retry);
}
function requestTail($, id, placement = null) {
  const page = pageFor(id);
  page.tailDirty = false;
  const pending = page.tailRequest;
  if (placement || !pending || pending.generation !== state.generation || pending.scrollGeneration !== page.scrollGeneration) {
    page.tailRequest = { token: ++navigationSequence, attempt: 0, layoutRevision: 0, generation: state.generation, scrollGeneration: page.scrollGeneration, placement,
      before: { ...page.scrollGeometry, offset: state.scroll.get(id) } };
    page.tailMarkerToken = page.tailRequest.token;
  } else {
    if (page.surface === 'desktop') pending.layoutRevision++;
    if (!pending.running) pending.attempt++;
  }
  awaitTailPaint($, page, page.tailRequest);
  return invalidate($);
}
function invalidateTailLayout($, page) {
  // A background repaint can extend the pane without a native scroll event.
  if (page.surface === 'desktop' && page.followTail && !page.windowAnchor && !page.navigating &&
      !page.navigationRequest && !page.scroller?.pending && !state.opening && !state.imagePreview && !state.restoringPreview) {
    return requestTail($, page.agentId);
  }
  return invalidate($);
}
async function revealTail($, id, token, paintedFrame) {
  const page = pageFor(id), request = page.tailRequest;
  if (!request || request.token !== token) return;
  const desktop = page.surface === 'desktop', jump = desktop && request.placement === 'jump';
  if (desktop && paintedFrame) {
    if (request.frame?.token !== paintedFrame) return;
    request.frame.painted = true;
  }
  if (request.running) return;
  const current = () => currentTail(id, page, request);
  request.paintTimer?.cancel?.();
  request.paintTimer = null;
  request.running = true;
  const continuing = desktop && page.nativeFollowing && !request.placement;
  const startingRevision = request.layoutRevision;
  const desktopDelays = [0, 32, 64, 128, 256, 512, 512];
  const delays = desktop ? desktopDelays : [0, 32, 64, 128];
  const currentFrame = frame => !desktop || frame && frame === request.frame && frame.timeline === page.timeline && frame.layoutRevision === request.layoutRevision;
  const newestDrawn = frame => currentFrame(frame) && reachesTail(page, page.renderedWindow);
  const beforeMove = event => Math.max(0, Math.min(paneEnd(event), event.offset - event.by));
  const geometry = (event, offset) => ({ contentRows: event.contentRows, bodyRows: event.bodyRows, offset });
  const readGeometry = async (args, frame, probeOnly = true) => {
    let sample;
    const capture = event => {
      sample = geometry(event, probeOnly ? beforeMove(event) : paneEnd(event));
      return sample.offset;
    };
    const probe = probeOnly ? { probing: true, observe(event) { capture(event); return { deny: probeDenial }; } } : null;
    const valid = () => current() && currentFrame(frame);
    const result = await scrollPane($, args, valid, probe, probeOnly ? null : capture).catch(() => ({ deny: 'not painted' }));
    if (valid() && (probeOnly ? result?.deny === probeDenial : !result?.deny)) return sample;
  };
  const measureMarker = frame => readGeometry({ to: { key: tailKey(id, frame?.token ?? page.tailMarkerToken) }, block: 'end' }, frame, desktop);
  let ready = false, readyFrame, finished = false;
  try {
    for (const [attempt, delay] of delays.entries()) {
      if (delay) await new Promise(resolve => $.clock.after(delay, resolve));
      if (!current()) break;
      await refreshPaneGeometry($, page).catch(() => {});
      if (!current()) break;
      const frame = request.frame;
      const measured = await measureMarker(frame);
      if (!current()) break;
      const previous = desktop ? frame?.sample : request.sample;
      const stable = measured && samePaneGeometry(previous, measured);
      if (measured) {
        request.sample = measured;
        if (desktop) frame.sample = measured;
      }
      if (!desktop) {
        if (delay >= 64 && stable) break;
        continue;
      }
      const painted = frame?.painted;
      if (continuing && painted && measured && newestDrawn(frame) && measured.offset === paneEnd(measured)) {
        // Native following already kept up. A redundant write rounds the
        // viewport again, and may fight a wheel waiting to be delivered.
        page.scrollGeometry = { contentRows: measured.contentRows, bodyRows: measured.bodyRows };
        state.scroll.set(id, measured.offset);
        finished = true;
        return;
      }
      // A live frame's new marker proves this tree is mounted. Opening or
      // jumping swaps whole windows and still needs the stabilization pass.
      if (newestDrawn(frame) && (stable || measured && (attempt === delays.length - 1 || painted && !request.placement) || painted && delay >= 64)) {
        ready = true;
        readyFrame = frame;
        break;
      }
      // The viewport client may lose its first post during the window swap.
      if (!painted && !measured && delay >= 64 && attempt < delays.length - 1) {
        request.attempt++;
        await invalidate($);
      }
    }
    if (!ready) return;
    // Give an accepted layout its own bounded end retries. A refusal can race
    // a surface report even if the first usable paint was the last probe.
    for (const [attempt, delay] of desktopDelays.entries()) {
      if (!current()) break;
      if (delay) {
        await new Promise(resolve => $.clock.after(delay, resolve));
        if (!current()) break;
        await refreshPaneGeometry($, page).catch(() => {});
      }
      const frame = request.frame;
      if (!current() || !newestDrawn(frame)) continue;
      if (frame !== readyFrame && !frame.painted) {
        const measured = await measureMarker(frame);
        if (!current() || !newestDrawn(frame)) continue;
        if (!measured && !frame.painted) {
          if (attempt < desktopDelays.length - 1) {
            request.attempt++;
            await invalidate($);
          }
          continue;
        }
      }
      let target;
      const valid = () => current() && newestDrawn(frame);
      const end = await scrollPane($, { to: 'end' }, valid, null, event => {
        target = geometry(event, event.offset);
        if (jump) request.target = target;
        request.sample = geometry(event, beforeMove(event));
        return event.offset;
      }).catch(() => ({ deny: 'scroll refused' }));
      if (!valid() || !target || end?.deny) {
        if (request.target === target) request.target = null;
        continue;
      }
      // The accepted coordinate can still refer to the previous native
      // extent. Read the actual position after the write and current paint.
      let placed;
      for (const delay of jump ? [0, 64, 128] : [0]) {
        if (delay) await new Promise(resolve => $.clock.after(delay, resolve));
        if (!valid()) break;
        await refreshPaneGeometry($, page).catch(() => {});
        const measured = await readGeometry({ to: 'end' }, frame);
        if (measured && atPaneBottom(measured.offset, measured.contentRows, measured.bodyRows, 'desktop')) {
          placed = measured;
          break;
        }
      }
      if (!valid() || !placed) continue;
      page.scrollGeometry = { contentRows: placed.contentRows, bodyRows: placed.bodyRows };
      state.scroll.set(id, placed.offset);
      page.nativeFollowing = true;
      page.jumpSettledAt = jump ? Date.now() : undefined;
      finished = true;
      break;
    }
  } finally {
    if (page.tailRequest === request) {
      if (!finished && current() && request.layoutRevision !== startingRevision) {
        // A layout update near the end of the retry window needs its own paint.
        request.running = false;
        request.attempt++;
        awaitTailPaint($, page, request);
      } else page.tailRequest = null;
      // The ordinary follow operation changes no visible controls. Clearing
      // its internal token alone should not rebuild every Markdown portal.
      if ((!finished || !continuing || page.edgeKey || page.cursor && paneEnd(page.scrollGeometry) <= 2) &&
          state.opened && state.selected === id && state.generation === request.generation) await invalidate($);
    }
  }
}
function retryNavigationPost($, request) {
  if (!request?.ready || Date.now() < request.retryAt) return;
  request.attempt++;
  request.retryAt = Date.now() + 800;
  void invalidate($);
}
async function requestHistoryNavigation($, id, direction, automatic = false) {
  const page = pageFor(id), generation = state.generation;
  if (page.navigating || state.imagePreview) return;
  if (page.navigationRequest?.direction === direction && page.navigationRequest.generation === generation) return;
  page.shortFillDirection = direction;
  const request = { token: ++navigationSequence, direction, generation, scrollGeneration: page.scrollGeneration, resumeTail: automatic && page.followTail };
  page.navigationRequest = request; holdWindow(page);
  const current = () => state.opened && state.selected === id && state.generation === generation
    && page.navigationRequest === request && !state.imagePreview && !page.followTail;
  const needsHistory = () => direction < 0 && drawnWindow(page).start === 0 && page.cursor;
  if (needsHistory()) await invalidate($);
  let retry = !automatic;
  const prepare = async () => {
    if (!current()) return;
    if (needsHistory() && (retry || !page.historyError)) {
      retry = false;
      await history($, id, request);
      if (!current()) return;
      if (needsHistory() && !page.historyError) {
        $.clock.after(0, prepare);
        return;
      }
    }
    const view = drawnWindow(page);
    if (direction < 0 ? view.start === 0 : view.start + view.entries.length >= view.total) {
      page.navigationRequest = null;
      if (page.edgeGesture) page.edgeGesture.settled = true;
      if (request.resumeTail && page.scrollGeneration === request.scrollGeneration) page.followTail = true;
      queueProcessHydration($, id, page);
    } else {
      request.ready = true;
      request.attempt = 0;
      request.retryAt = Date.now() + 350;
      // Desktop may discard the one surface post during a remount. Redraw
      // the same token; only its first registered dispatch can claim it.
      let retries = 0;
      const retryPaint = () => {
        if (!current()) return;
        retryNavigationPost($, request);
        if (++retries < 3) $.clock.after(850, retryPaint);
      };
      $.clock.after(400, retryPaint);
    }
    await invalidate($);
  };
  await prepare();
}
function scrollController($, id, page) {
  if (page.scroller) return page.scroller;
  const controller = paneScroll({
    scroll: args => scrollPane($, args, () => !controller.disposed, controller), later: (ms, fn) => $.clock.after(ms, fn),
    valid: () => state.opened && state.selected === id && state.pages.get(id) === page,
    position: offset => state.scroll.set(id, offset),
    refresh: () => refreshPaneGeometry($, page),
    settleBeforeCommit: page.surface === 'desktop',
    synchronousLayout: () => page.synchronousFileLayout === true,
  });
  return page.scroller = controller;
}
async function resizeWindow($, id, page, owner) {
  const scroller = scrollController($, id, page), gen = state.generation;
  const oldView = drawnWindow(page);
  const oldGroups = page.renderedGroups;
  const start = oldView.start, end = start + oldView.entries.length;
  const above = owner.direction < 0;
  // The boundary next to the incoming history survives opposite-side
  // eviction. That marker measures the exact prefix change in both directions.
  const anchorGroup = above ? oldGroups?.find(group => group.start === start) : oldGroups?.findLast(group => group.end === end);
  const anchored = !!anchorGroup;
  const block = page.surface === 'desktop' && !above && anchored ? 'end' : 'start';
  if (anchored && page.measureAnchor !== anchorGroup.key) {
    page.measureAnchor = anchorGroup.key;
    // Desktop drops press keys longer than 256 characters. An item identity
    // may include a full file path; only the compact token travels to the host.
    page.measureKey = `codex_read_anchor_${id}_${++navigationSequence}`;
    await invalidate($);
  }
  const measurementKey = () => anchored ? page.measureKey : historyKey(id, page);
  const before = await scroller.measure(measurementKey(), null, false, anchored, block);
  if (!before || !state.opened || state.selected !== id || gen !== state.generation || page.navigationOwner !== owner) return false;
  // Native wheel frames can be ahead of the host's last accepted position.
  // Carry the actual boundary crossing through a slow fetch and both layouts.
  if (page.surface === 'desktop') before.offset = page.edgeGesture?.offset ?? owner.preparingOffset ?? before.offset;
  page.followTail = false; page.windowAnchor = null;
  const anchorSize = anchored ? anchorGroup.end - anchorGroup.start : 0;
  page.adding = { direction: owner.direction, start, end, count: RAW_WINDOW_LIMIT - anchorSize };
  page.layoutRevision = (page.layoutRevision ?? 0) + 1;
  page.readingAnchor = null;
  if (anchored) page.measureKey = `codex_read_anchor_${id}_${++navigationSequence}`;
  if (!above) page.layoutFloor = before.contentRows;
  owner.staged = true; owner.movement = 0;
  const atEdge = above ? before.offset <= 2 : atPaneBottom(before.offset, before.contentRows, before.bodyRows, page.surface);
  const accept = (offset, sample) => {
    const newView = drawnWindow(page), newEnd = newView.start + newView.entries.length;
    const progressed = above ? newView.start < start : newEnd > end;
    const trimmed = above ? newEnd < end : newView.start > start;
    const clippedRows = above ? offset - paneEnd(sample) : -offset;
    // If the far-side cut would land inside a tall visible group, keep its
    // old frame and wait until the reader has actually passed that cut.
    owner.blocked = progressed && anchored && trimmed && clippedRows > 2 && !atEdge
      ? { direction: owner.direction, offset: before.offset + owner.movement, requiredDistance: Math.ceil(clippedRows) } : null;
    return progressed && !owner.blocked;
  };
  scroller.stage(before, above, anchored, () => owner.movement, { accept, singleShift: anchored });
  await invalidate($);
  const after = await scroller.measure(measurementKey(), before, above, anchored, block);
  if (after && page.navigationOwner === owner) {
    page.historyBlockedNavigation = null;
    if (page.surface === 'desktop') page.historyPositionedAt = Date.now();
    if (page.edgeGesture) page.edgeGesture.offset = after.offset;
    // Wheel displacement during the swap can exhaust the new buffer too.
    // Re-arm only a measured, still-clamped edge, never the original gesture.
    if (page.hasHistoryBands && Math.sign(owner.movement) === owner.direction &&
        (above ? after.offset <= 1 : atPaneBottom(after.offset, after.contentRows, after.bodyRows, 'desktop'))) {
      page.historyApproach = owner.direction;
      page.edgeGesture = null;
    }
    if (anchored && page.surface === 'desktop' && !page.synchronousFileLayout) {
      page.readingAnchor = { key: measurementKey(), distance: after.offset - after.anchorOffset + owner.movement - (after.movement ?? 0),
        block: after.block, anchorOffset: after.anchorOffset, movement: 0, contentRows: after.contentRows, bodyRows: after.bodyRows, sizes: new Map() };
    }
  }
  if (!after && state.opened && state.selected === id && gen === state.generation && page.navigationOwner === owner) {
    // Never reveal an unpositioned candidate when a keyed sample was refused.
    if (owner.blocked) page.historyBlockedNavigation = owner.blocked;
    page.windowStart = start; page.windowEnd = end;
    page.windowSize = Math.max(1, oldView.entries.length); page.renderedGroups = oldGroups;
    page.renderedWindow = { ...oldView, timeline: page.navigationTimeline };
    page.adding = null; page.layoutRevision++;
    await invalidate($);
    if (!state.opened || state.selected !== id || gen !== state.generation || page.navigationOwner !== owner) return false;
    await refreshPaneGeometry($, page);
    if (!state.opened || state.selected !== id || gen !== state.generation || page.navigationOwner !== owner) return false;
    const restoreOffset = () => Math.max(0, Math.min(paneEnd(before), before.offset + owner.movement));
    state.scroll.set(id, restoreOffset());
    await scrollPane($, { to: 'start' }, () => page.navigationOwner === owner, null, restoreOffset);
  }
  owner.staged = false;
  if (page.navigationOwner === owner) page.layoutFloor = null;
  return !!after && state.opened && state.selected === id && gen === state.generation && page.navigationOwner === owner;
}
async function reconcileReadingAnchor($, id, key, sensor, rows) {
  const page = pageFor(id), anchor = page.readingAnchor;
  const gesture = page.edgeGesture;
  const current = () => page.readingAnchor === anchor && state.opened && state.selected === id && !page.navigating && !page.navigationRequest && !state.imagePreview;
  if (!anchor || anchor.key !== key || !Number.isSafeInteger(rows) || rows <= 0 || !current() || anchor.sizes.get(sensor) === rows) return;
  anchor.sizes.set(sensor, rows);
  anchor.dirty = true;
  if (anchor.measuring) return;
  anchor.measuring = true;
  let retries = 0;
  try {
    while (anchor.dirty && current()) {
      anchor.dirty = false;
      await refreshPaneGeometry($, page);
      if (!current()) break;
      let sample;
      const block = anchor.block ?? 'start';
      const committed = await scrollPane($, { to: { key }, block }, current, null, event => {
        if (block === 'end' && event.offset === 0) {
          sample = { clipped: true };
          return null;
        }
        const marker = paneMarkerOffset(event, block);
        // The host reports browser scroll anchoring and wheel displacement in
        // the same way. An initial native move matching the marker's shift
        // already includes the prefix growth, so account for it only once.
        const shift = marker - anchor.anchorOffset, layout = anchor.layoutDisplacement;
        const browserDisplacement = Number.isFinite(layout) && Math.sign(shift) === Math.sign(layout) && Math.abs(shift - layout) <= 1 ? layout : 0;
        const viewport = Math.max(0, event.offset - event.by);
        const movement = anchor.movement;
        const readerDisplacement = shift === 0 ? viewport - marker - anchor.distance : movement - browserDisplacement;
        const offset = Math.max(0, Math.min(marker + anchor.distance + readerDisplacement, paneEnd(event)));
        sample = { offset, marker, movement, readerDisplacement, contentRows: event.contentRows, bodyRows: event.bodyRows };
        // The host may commit an accepted request after several more wheel
        // events. A marker that is already in place has nothing to write.
        return offset === viewport ? null : offset;
      });
      if (current() && (!committed?.deny || committed.deny === probeDenial) && sample) {
        if (sample.clipped) { anchor.block = 'start'; anchor.dirty = true; continue; }
        anchor.anchorOffset = sample.marker;
        anchor.distance += sample.readerDisplacement;
        anchor.movement -= sample.movement;
        anchor.layoutDisplacement = null;
        anchor.release ||= sample.readerDisplacement !== 0;
        anchor.contentRows = sample.contentRows; anchor.bodyRows = sample.bodyRows;
        if (anchor.movement) anchor.dirty = true;
        if (gesture && page.edgeGesture === gesture) gesture.offset = sample.offset;
        retries = 0;
      } else if (current() && retries++ < 2) {
        anchor.dirty = true;
        await new Promise(resolve => $.clock.after(32 * retries, resolve));
      }
    }
  } finally {
    anchor.measuring = false;
    if (anchor.release && current()) { page.readingAnchor = null; page.measureAnchor = null; }
  }
}
function finishHistoryNavigation(page, owner) {
  if (page.navigationOwner !== owner) return false;
  const previous = drawnWindow(page), first = previous.entries[0], last = previous.entries.at(-1);
  const snapshot = page.navigationTimeline;
  if (first && page.disclosurePrefix?.upper && entryKey(first) !== page.disclosurePrefix.key) page.disclosurePrefix = null;
  page.navigationTimeline = null; page.adding = null; page.navigating = false; page.navigationOwner = null;
  page.layoutFloor = null;
  page.bandIntent = 0;
  if (!page.readingAnchor) page.measureAnchor = null;
  if (page.edgeGesture) { page.edgeGesture.settled = true; page.edgeGesture.lastAt = Date.now(); }
  if (snapshot && !page.followTail && first && last) {
    const all = page.timeline ??= conversationEntries(page.live, page);
    if (all !== snapshot) {
      const indices = new Map(all.map((entry, index) => [entryKey(entry), index]));
      const start = indices.get(entryKey(first)), end = indices.get(entryKey(last));
      if (start !== undefined && end >= start) {
        page.windowStart = start; page.windowEnd = end + 1; page.windowSize = end - start + 1;
      }
      page.renderedGroups = page.renderedGroups?.flatMap(group => {
        const start = indices.get(group.key), last = snapshot[group.end - 1];
        const end = last && indices.get(entryKey(last));
        return start !== undefined && end >= start ? [{ ...group, start, end: end + 1 }] : [];
      });
    }
  }
  return true;
}
async function browseHistory($, id, owner) {
  const page = pageFor(id), gen = state.generation;
  if (page.navigating || state.imagePreview) return;
  const { direction } = owner; page.navigationOwner = owner;
  page.readingAnchor = null;
  page.navigating = true; holdWindow(page);
  try {
    let view = drawnWindow(page);
    if (direction < 0 && view.start === 0 && page.cursor) {
      await history($, id);
      if (gen !== state.generation || state.selected !== id || page.navigationOwner !== owner) return;
      view = drawnWindow(page);
    }
    if (direction < 0 ? view.start === 0 : view.start + view.entries.length >= view.total) return;
    // Polls can keep merging into the cache. Measure both frames against the
    // same transcript so no unrelated layout change enters their displacement.
    page.navigationTimeline = page.timeline ??= conversationEntries(page.live, page);
    return await resizeWindow($, id, page, owner);
  } finally {
    if (finishHistoryNavigation(page, owner) && state.opened && state.selected === id && gen === state.generation) {
      void invalidate($);
      queueProcessHydration($, id, page);
    }
  }
}
let actionSequence = 0;
let stoppingAll;
const actionId = () => `ui-${Date.now().toString(36)}-${++actionSequence}-${Math.random().toString(36).slice(2)}`;
const controlFor = (id) => {
  if (!state.controls.has(id)) state.controls.set(id, { draft: '', attachments: [], attachmentVersion: 0, picking: false, pathEntry: false, attachmentNotice: '', inputVersion: 0, sending: false, stopping: false, stopEpoch: 0, mutationEpoch: 0, sendResult: '' });
  return state.controls.get(id);
};
const active = (agent) => ['running', 'waiting', 'starting', 'compacting'].includes(agent?.status);
function deliveryChoice(agent, control) {
  const running = active(agent);
  const continuing = !!agent.parent_continuation_pending;
  const scope = running ? `active:${agent.turn_id}:${agent.turn_origin}` : `next:${agent.last_activity_at_ms}:${continuing}`;
  const locked = agent.status === 'unknown' || (running && (agent.turn_origin !== 'user' || !agent.turn_id || agent.status !== 'running'));
  const applied = running ? agent.turn_origin === 'parent' || !!agent.final_report_pending : continuing;
  const checked = !locked && control.reportDraft?.scope === scope ? control.reportDraft.checked : applied;
  return { scope, locked, checked };
}
const interruptible = (agent) => (!agent?.user_paused && active(agent)) || agent?.status === 'unknown' || ['stopping', 'unconfirmed'].includes(agent?.user_control_status);
function updateAgent(id, fields) {
  const agent = state.agents.find((a) => idOf(a) === id);
  if (!agent) return false;
  let changed = false;
  for (const key of summaryFields) {
    if (!Object.hasOwn(fields, key) || agent[key] === fields[key]) continue;
    agent[key] = fields[key];
    if (key !== 'last_activity_at_ms' || agent.status !== 'running') changed = true;
  }
  return changed;
}
async function stopAgent($, id) {
  const control = controlFor(id);
  if (control.stopping) return;
  control.stopping = true; control.stopEpoch++; control.mutationEpoch++; updateAgent(id, { user_control_status: 'stopping' }); await invalidate($);
  try {
    const result = await bridge($, 'ui_interrupt', { target: id }, { requestId: actionId() });
    const status = result.user_control_status ?? result.status;
    const known = ['stopping', 'stopped', 'unconfirmed'].includes(status);
    if (state.controls.get(id) === control) updateAgent(id, { ...(typeof result.user_paused === 'boolean' ? { user_paused: result.user_paused } : known ? { user_paused: true } : {}), user_control_status: known ? status : 'unconfirmed' });
  } catch { if (state.controls.get(id) === control) updateAgent(id, { user_control_status: 'unconfirmed' }); }
  finally { control.stopping = false; if (state.opened && state.selected === id) await invalidate($); }
}
const directoryOpen = () => state.opened && state.view === 'directory';
const canStopAllFromDirectory = () => directoryOpen() && !directory.loading && !directory.error && !stoppingAll &&
  state.agents.some(agent => agent.user_control_status === 'unconfirmed' || (!agent.user_paused && agent.user_control_status !== 'stopping'));

async function stopAllAgents($) {
  if (stoppingAll) return stoppingAll;
  directory.confirmStopAll = false;
  directory.stopFeedback = '';
  const operation = (async () => {
    try {
      const result = await bridge($, 'ui_interrupt_all', {}, { requestId: actionId() });
      if (result.offline) return { text: '当前会话的 Codex 助手未运行，已有记录保留。' };
      if (result.error || !Array.isArray(result.results)) return { text: `停止结果未确认：${failureText(result)}` };
      if (stoppingAll === operation) {
        // A list started before the stop can still contain the old pause state.
        directory.request = null;
        for (const item of result.results) {
          const status = item.user_control_status ?? item.status;
          if (['stopped', 'stopping', 'unconfirmed'].includes(status)) {
            updateAgent(item.agent_id, { user_paused: item.user_paused ?? true, user_control_status: status });
          }
        }
        const listed = await bridge($, 'ui_list', {}).catch(() => null);
        if (stoppingAll === operation && Array.isArray(listed?.agents)) {
          directory.loading = false; directory.error = '';
          await observeUI($, listed);
        }
      }
      if (!result.results.length) return { text: '当前会话没有 Codex 代理。' };
      const stopped = result.results.filter(item => (item.user_control_status ?? item.status) === 'stopped').length;
      const stopping = result.results.filter(item => (item.user_control_status ?? item.status) === 'stopping').length;
      const unconfirmed = result.results.length - stopped - stopping;
      return { text: [stopped && `已停止 ${stopped} 个`, stopping && `正在停止 ${stopping} 个`, unconfirmed && `停止未确认 ${unconfirmed} 个`].filter(Boolean).join('；') + ' Codex 代理（含所属子代理）。' };
    } catch (error) { return { text: `停止结果未确认：${failureText(error)}` }; }
  })();
  stoppingAll = operation;
  if (directoryOpen()) void invalidate($);
  try {
    const result = await operation;
    if (stoppingAll === operation) directory.stopFeedback = result.text;
    return result;
  } finally {
    if (stoppingAll === operation) {
      stoppingAll = null;
      if (state.opened) await invalidate($);
    }
  }
}
async function sendAgent($, id) {
  const control = controlFor(id), message = control.draft, attachments = [...control.attachments], attachmentVersion = control.attachmentVersion, stopEpoch = control.stopEpoch;
  let refreshActivity = false;
  const selected = state.agents.find((agent) => idOf(agent) === id);
  if (!selected || control.sending || control.stopping || selected.user_control_status === 'stopping' || (!message.trim() && !attachments.length)) return;
  const choice = deliveryChoice(selected, control);
  const route = choice.locked ? {} : { report_to_parent: choice.checked };
  if (active(selected) && selected.turn_id) route.expected_turn_id = selected.turn_id;
  else if (!active(selected) && !choice.locked) route.expected_turn_id = null;
  const generation = state.generation;
  const page = pageFor(id); cancelNavigation(page); page.scrollGeneration++;
  control.sending = true; control.mutationEpoch++; control.sendResult = '发送中…'; await invalidate($);
  try {
    const result = await bridge($, 'ui_send', { target: id, message, ...route, ...(attachments.length ? { attachments: attachments.map((path) => ({ path })) } : {}) }, { requestId: actionId() });
    if (result.error || result.offline) {
      control.sendResult = result.offline || result.error?.code === 'action_status_unknown' ? '发送状态未知，请查看活动后再试。' : `发送失败：${safe(result.error?.message || result.error).slice(0, 600)}。草稿已保留。`;
    } else if (result.agent_id === id && result.status === 'steer_unconfirmed') {
      refreshActivity = true;
      control.sendResult = '发送结果未确认。请查看同一代理的活动后再试。草稿已保留。';
    } else if (result.agent_id === id && typeof result.status === 'string') {
      refreshActivity = true; control.sendResult = '';
      delete control.reportDraft;
      if (control.draft === message) { control.draft = ''; control.inputVersion++; }
      if (control.attachmentVersion === attachmentVersion) { control.attachments = []; control.attachmentVersion++; }
      if (state.controls.get(id) === control && control.stopEpoch === stopEpoch) {
        const { status, ...fields } = result;
        updateAgent(id, status === 'steered' ? fields : result);
        const confirmed = result.delivery === 'started' && !['failed', 'interrupted', 'unknown'].includes(status)
          || result.delivery === 'steered' && result.report_changed;
        if (confirmed && state.opened && state.selected === id && generation === state.generation) {
          const notice = result.final_reply_to_parent === false ? '本轮回复不会发给 Claude'
            : result.final_reply_to_parent === true && result.report_changed ? '已改为将本轮回复发给 Claude' : '';
          if (notice) {
            try { await $.ui.toast(notice, { timeoutMs: 1600 }); } catch { /* A toast cannot change a confirmed send. */ }
          }
        }
      }
    } else control.sendResult = '发送状态未知，请查看活动后再试。';
  } catch (error) { control.sendResult = `发送状态未知：${safe(error?.message || error).slice(0, 600)}。请查看活动后再试，草稿已保留。`; }
  finally {
    control.sending = false;
    if (state.opened && state.selected === id && state.controls.get(id) === control) {
      if (refreshActivity) await poll($, true);
      if (state.opened && state.selected === id && state.controls.get(id) === control) await invalidate($);
    }
  }
}
function addAttachments(control, paths) {
  const additions = paths.filter((path) => typeof path === 'string' && path.trim());
  if (!additions.length) return;
  const selected = [...new Set([...control.attachments, ...additions])];
  if (selected.length > 20) { control.attachmentNotice = '每条消息最多添加 20 个附件，请分次发送。'; return; }
  control.attachments = selected;
  control.attachmentVersion++; control.attachmentNotice = '';
}
async function chooseAttachments($, id, source = 'file') {
  const control = controlFor(id);
  if (control.picking) return;
  control.picking = true; control.attachmentNotice = ''; await invalidate($);
  try {
    const result = await (source === 'clipboard' ? pasteAttachments($) : pickFiles($));
    if (state.controls.get(id) !== control) return;
    if (source === 'clipboard' && result.unsupported) control.attachmentNotice = '当前平台不支持粘贴附件，请添加文件。';
    else if (source === 'clipboard' && result.error) control.attachmentNotice = `无法读取剪贴板：${safe(result.error?.message || result.error).slice(0, 300)}`;
    else if (source === 'clipboard' && !result.paths?.length) control.attachmentNotice = '剪贴板中没有可添加的截图或文件。';
    else if (result.unsupported) { control.pathEntry = true; control.attachmentNotice = '请输入文件的绝对路径。'; }
    else if (result.error) control.attachmentNotice = '无法选择文件，请输入文件路径。', control.pathEntry = true;
    else if (Array.isArray(result.paths)) addAttachments(control, result.paths);
  } catch { if (state.controls.get(id) === control) { control.pathEntry = source !== 'clipboard'; control.attachmentNotice = source === 'clipboard' ? '无法读取剪贴板，请添加文件。' : '无法选择文件，请输入文件路径。'; } }
  finally { control.picking = false; if (state.opened && state.selected === id) await invalidate($); }
}
  const pageFor = (id) => {
    if (!state.pages.has(id)) state.pages.set(id, { agentId: id, live: [], windowStart: 0, followTail: true, revision: undefined, historyChecked: false, cursor: null, liveError: '', historyError: '', busy: false, historyLoading: false, historyGeneration: 0, scrollGeneration: 0, detailSequence: 0, details: new Map(), detailRequests: new Map() });
    const page = state.pages.get(id); state.pages.delete(id); state.pages.set(id, page);
    while (state.pages.size > 16) {
      const old = state.pages.keys().next().value; state.pages.delete(old); state.scroll.delete(old);
      for (const key of state.folds) if (key.startsWith(`${old}:`)) state.folds.delete(key);
    }
    return page;
  };
  const toggle = (key) => { if (!state.folds.delete(key)) { state.folds.add(key); if (state.folds.size > 512) state.folds.delete(state.folds.values().next().value); } };
  function invalidate($) {
    // Reading this key in the pane renderer subscribes only that render site.
    // Event-wide invalidation also rebuilds the host conversation's tool rows.
    return $.state.set(PANE_REVISION, ++paneRevision).catch(() => {});
  }
  function invalidateEntry($) {
    const signature = `${state.opened}:${state.agents.length}`;
    if (signature === entrySignature) return Promise.resolve();
    const revision = ++entryRevision;
    return $.state.set(ENTRY_REVISION, revision).then(result => {
      if (result?.isSet !== false && revision === entryRevision) entrySignature = signature;
    }).catch(() => {});
  }
  function stopPane() {
    state.opened = false; state.opening = false; state.imagePreview = null; state.generation++;
    state.timer?.cancel(); state.timer = null; directory.request = null; directory.loading = false; directory.restore = null; directory.confirmStopAll = false;
    for (const page of state.pages.values()) { cancelNavigation(page); page.tailRequest = null; }
  }
  function startPanePolling($) {
    if (!state.timer) state.timer = $.clock.every(1000, () => (state.view === 'directory' ? refreshDirectory($) : poll($)).catch(() => {}));
  }
  function directoryFailure(result) {
    const code = result.error?.code;
    if (code === 'helper_restart_required' || code === 'bridge_version_mismatch') {
      return '旧版 Codex 后台暂时无法切换。请重试，仍失败可重启 Claude。若有任务在运行，请先等它结束。';
    }
    if (result.offline || code === 'helper_restarting') return '暂时连不上 Codex 后台，正在自动重试。';
    return result.error ? failureText(result) : 'Codex 后台未返回代理列表，正在自动重试。';
  }
  async function refreshDirectory($) {
    if (!directoryOpen() || directory.request || stoppingAll) return;
    const request = { generation: state.generation }; directory.request = request;
    try {
      const result = await bridge($, 'ui_list', {});
      if (directory.request !== request || !state.opened || state.view !== 'directory' || request.generation !== state.generation) return;
      if (result.error || result.offline || !Array.isArray(result.agents)) throw new Error(directoryFailure(result));
      const before = JSON.stringify(state.agents);
      const dirty = directory.loading || directory.error || directory.minute !== Math.floor(Date.now() / 60000);
      directory.loading = false; directory.error = ''; directory.minute = Math.floor(Date.now() / 60000);
      await observeUI($, result);
      if (dirty && before === JSON.stringify(state.agents)) await invalidate($);
    } catch (error) {
      if (directory.request !== request || request.generation !== state.generation) return;
      const message = failureText(error), dirty = directory.loading || directory.error !== message;
      directory.loading = false; directory.error = message; directory.confirmStopAll = false;
      if (dirty) await invalidate($);
    } finally { if (directory.request === request) directory.request = null; }
  }
  export async function openDirectory($) {
    const previous = state.pages.get(state.selected); if (previous) { cancelNavigation(previous); previous.tailRequest = null; }
    state.opened = true; state.opening = false; state.view = 'directory'; state.selected = null; state.requested = null; state.restore = false; state.imagePreview = null;
    const generation = ++state.generation;
    directory.request = null; directory.loading = true; directory.error = ''; directory.confirmStopAll = false;
    directory.restore = { token: ++navigationSequence, generation, offset: directory.offset };
    await invalidateEntry($); await invalidate($);
    await $.ui.open({ id: PANE, title: 'Codex', focus: true, closeOnEscape: true, rows: 24 });
    if (!state.opened || state.generation !== generation) return;
    startPanePolling($);
    // Open with cached summaries immediately; fetching never holds the click.
    void refreshDirectory($);
  }
  function toggleDirectory($) {
    const toggle = async () => {
      const panes = await $.ui.panes();
      if (panes.some(pane => pane.id === PANE)) {
        const result = await $.ui.close({ id: PANE });
        if (!result?.deny) { stopPane(); await invalidateEntry($); }
      } else await openDirectory($);
    };
    const operation = toggleQueue.then(toggle);
    toggleQueue = operation.catch(() => {});
    return operation.catch(() => { $.ui.toast('无法切换 Codex 侧栏，请重试。'); });
  }
  async function latestHistory($, id) {
    const page = pageFor(id), gen = state.generation, historyGen = page.historyGeneration;
    if (page.historyChecked) return;
    page.historyChecked = true;
    try {
      const result = await bridge($, 'ui_history', { target: id, limit: RAW_WINDOW_LIMIT, character_budget: 64000, fold_turns: true });
      if (!state.opened || state.selected !== id || state.generation !== gen || page.historyGeneration !== historyGen) return;
      if (result.error || result.offline || !Array.isArray(result.entries)) throw new Error(failureText(result));
      const before = drawnWindow(page);
      const changed = mergeLive(page, result.entries, true, result.turns), cursorChanged = JSON.stringify(page.cursor) !== JSON.stringify(result.next_cursor ?? null);
      const retained = changed && retainedHistoryWindow(page, before);
      if (retained) {
        page.windowStart = retained.start;
        page.windowEnd = retained.start + retained.count;
        page.windowSize = Math.max(1, retained.count);
      }
      const hadError = page.historyError;
      page.cursor = result.next_cursor ?? null; page.historyError = '';
      if (!state.opening && (changed || cursorChanged || hadError)) await invalidateTailLayout($, page);
      queueHistoryPrefetch($, id);
    } catch (error) {
      if (state.opened && state.selected === id && state.generation === gen) {
        page.historyError = `无法读取已保存的对话：${failureText(error)}。请重试。`; await invalidate($);
      }
    }
  }
  async function poll($, afterSend = false) {
    const id = state.selected, gen = state.generation;
    if (!state.opened || !id) return;
    const page = pageFor(id), control = controlFor(id), mutationEpoch = control.mutationEpoch;
    if (afterSend) { resetTailWindow(page); page.afterSendGeneration = gen; page.afterSendScrollGeneration = page.scrollGeneration; }
    if (page.busy) { if (afterSend) page.refreshAfterPoll = true; return; }
    page.busy = true;
    try {
      const result = await bridge($, 'ui_revision', { target: id, revision: page.revision });
      if (!state.opened || state.selected !== id || state.generation !== gen) return;
      if (result.error || result.offline) throw new Error(failureText(result));
      const changed = result.agent && control.mutationEpoch === mutationEpoch && !control.stopping && !control.sending && updateAgent(id, result.agent);
      const selected = state.agents.find((agent) => idOf(agent) === id);
      const activity = selected && JSON.stringify([selected.turn_id, selected.status, selected.user_paused]);
      const phaseChanged = page.activity !== undefined && activity !== page.activity;
      page.activity = activity;
      let dirty = changed || Boolean(page.liveError);
      page.liveError = '';
      const reading = !page.followTail && !page.navigationRequest && !page.navigationOwner && !page.disclosurePlacement?.running && page.renderedWindow;
      const hadRevision = page.revision !== undefined;
      let entriesChanged = reading && releaseReadTurns(page), appended = false;
      if ((result.entries || result.turns) && result.revision !== page.revision) {
        if (result.history_gap) {
          const left = page.live.findLast(nativeGapAnchor);
          if (left) page.historyGap = restartHistoryGap(page.historyGap, entryKey(left), left.turn_id);
        }
        appended = result.entries?.some(entry => !page.livePositions?.has(entryKey(entry)));
        entriesChanged = mergeLive(page, result.entries ?? [], false, result.turns) || entriesChanged;
        page.revision = result.revision;
      }
      if (entriesChanged) {
        // A short pane borrows the reading window to fill older history.
        // Live activity takes precedence while the reader still follows it.
        const fill = page.navigationRequest ?? page.navigationOwner;
        if (fill?.resumeTail && fill.scrollGeneration === page.scrollGeneration) resetTailWindow(page);
        else if (reading) retainLiveReadingWindow(page, reading);
        if (!reading || dirty || !reuseReadingBands(page, reading)) dirty = true;
        if (page.hasHistoryBands && !page.followTail) page.liveBuffer = true;
      }
      if (appended && page.followTail) page.windowAnchor = null;
      // A paused task or Claude starting another turn can change the layout
      // without adding an item. Retain one outstanding placement if busy.
      page.tailDirty = page.followTail && (page.tailDirty || hadRevision && (entriesChanged || phaseChanged));
      const missingFirstPaint = page.surface === 'desktop' && page.tailRequest?.placement === 'open' &&
        !page.tailRequest.running && !page.tailRequest.paintTimer;
      if ((page.tailDirty || missingFirstPaint) && canFollowLive(page)) {
        // A successful end move doesn't guarantee the host will keep following
        // the next tree. Paint each accepted live change with its tail request.
        await requestTail($, id);
      } else if (dirty && !state.opening) await invalidate($);
      if (selected && selected.status !== 'starting' && !page.historyChecked) await latestHistory($, id);
      if (state.opened && state.selected === id && state.generation === gen) {
        void readHistoryGap($, id, page, gen);
        hydrateVisibleProcess($, id, page);
        retryLowerCheck($, page);
      }
    } catch (error) {
      if (state.opened && state.selected === id && state.generation === gen) {
        const message = `无法更新对话：${failureText(error)}。请重试。`;
        if (page.liveError !== message) { page.liveError = message; await invalidate($); }
      }
    } finally {
      page.busy = false;
      if (page.refreshAfterPoll) {
        page.refreshAfterPoll = false;
        if (state.opened && state.selected === id && state.generation === gen) await poll($);
        else delete page.afterSendGeneration;
      } else if (page.afterSendGeneration !== undefined) {
        const sentGeneration = page.afterSendGeneration;
        delete page.afterSendGeneration;
        if (sentGeneration === gen && state.opened && state.selected === id && state.generation === gen && page.followTail && page.afterSendScrollGeneration === page.scrollGeneration && !state.imagePreview) await requestTail($, id);
      }
    }
  }
  function canFollowLive(page) {
    return !state.opening && page.followTail && !page.navigating && !page.scroller?.pending && !page.windowAnchor &&
      page.afterSendGeneration === undefined && !state.imagePreview;
  }
  async function readHistoryGap($, id, page, generation) {
    const gap = page.historyGap;
    if (!gap || page.historyGapReading) return;
    if (gap.misses >= HISTORY_GAP_PROBE_LIMIT) { page.historyGap = null; return; }
    const current = () => state.opened && state.selected === id && state.generation === generation && page.historyGap === gap;
    page.historyGapReading = true;
    try {
      const result = await bridge($, 'ui_history', { target: id, cursor: gap.cursor, limit: 100, character_budget: 32000, fold_turns: true, request_budget: 6 });
      if (!current()) return;
      if (result.error || result.offline || !Array.isArray(result.entries)) { gap.misses++; return; }
      const position = entry => page.livePositions.get(entryKey(entry));
      const left = page.livePositions.get(gap.leftKey);
      const rightFloor = page.livePositions.get(gap.rightFloorKey);
      if (left === undefined || rightFloor === undefined) { page.historyGap = null; return; }
      const hasLiveSuffix = !gap.seam && page.live.findLastIndex(nativeGapAnchor) > rightFloor;
      const batch = collectHistoryGap(gap, result, { left, rightFloor, hasLiveSuffix, position });
      if (batch?.done) page.historyGap = null;
      if (!batch?.entries?.length) return;
      if (batch.before) {
        const seam = page.live[position(batch.before)];
        if (!seam) { page.historyGap = null; return; }
        batch.entries.push(seam);
      }
      const reading = !page.followTail && !page.navigationRequest && !page.navigationOwner && !page.windowAnchor && page.renderedWindow;
      if (!mergeLive(page, batch.entries, true, batch.turns)) return;
      if (reading) retainLiveReadingWindow(page, reading);
      if (canFollowLive(page)) await requestTail($, id);
      else await invalidate($);
    } catch {
      // The next revision poll can retry within the same bounded repair.
      if (current()) gap.misses++;
    } finally { page.historyGapReading = false; }
  }
  function prefetchHistory($, id) {
    const page = pageFor(id), cursor = page.cursor, cursorKey = JSON.stringify(cursor);
    if (!cursor || !state.opened || state.selected !== id) return;
    const cache = page.historyPrefetches ??= new Map(), generation = state.generation;
    const start = value => {
      const key = JSON.stringify(value);
      if (!cache.has(key)) {
        cache.set(key, { promise: bridge($, 'ui_history', { target: id, cursor: value, limit: RAW_WINDOW_LIMIT, character_budget: 64000, fold_turns: true }).catch(error => ({ error: { message: failureText(error) } })) });
        while (cache.size > 2) cache.delete(cache.keys().next().value);
      }
      return cache.get(key);
    };
    const entry = start(cursor);
    if (!entry.warmed) {
      entry.warmed = true;
      void entry.promise.then(result => {
        if (state.opened && state.selected === id && state.generation === generation && !result.error && result.next_cursor && JSON.stringify(result.next_cursor) !== cursorKey) start(result.next_cursor);
      });
    }
    return entry.promise;
  }
  function queueHistoryPrefetch($, id) {
    if (!pageFor(id).cursor) return;
    const gen = state.generation;
    $.clock.after(0, () => { if (state.opened && state.selected === id && state.generation === gen) prefetchHistory($, id); });
  }
  async function history($, id, navigation = null) {
    const page = pageFor(id), gen = state.generation, cursor = page.cursor;
    if (!cursor) return;
    if (page.historyLoading) return page.historyRequest?.promise;
    const scrollGen = page.scrollGeneration, request = {};
    request.promise = new Promise(resolve => { request.finish = resolve; });
    let continueHistory = false, changed = false, loaded = false;
    page.historyLoading = true; page.historyRequest = request;
    if (!navigation) void invalidate($);
    try {
      const result = await prefetchHistory($, id);
      if (!state.opened || state.selected !== id || state.generation !== gen) return;
      page.historyPrefetches?.delete(JSON.stringify(cursor));
      if (result.error || result.offline || !Array.isArray(result.entries)) throw new Error(failureText(result));
      if (result.next_cursor && JSON.stringify(result.next_cursor) === JSON.stringify(cursor)) throw new Error('历史读取位置未推进');
      const previous = drawnWindow(page);
      changed = mergeLive(page, result.entries, true, result.turns);
      const retained = changed && retainedHistoryWindow(page, previous);
      if (retained) {
        const drop = previous.entries.length - retained.count, delta = retained.start - previous.start - drop;
        page.windowStart = retained.start; page.windowEnd = retained.start + retained.count;
        page.windowSize = Math.max(1, retained.count);
        if (page.renderedGroups) page.renderedGroups = page.renderedGroups.filter(group => group.start >= previous.start + drop)
          .map(group => ({ ...group, start: group.start + delta, end: group.end + delta }));
      } else if (changed && !page.followTail && !previous.entries.length) {
        // There was no readable anchor to preserve (for example a page of
        // filtered reasoning records). Do not retain an empty [0, 0) window.
        const count = Math.min(VISIBLE_ENTRIES, timelineWindow(page).total);
        page.windowStart = 0; page.windowEnd = count; page.windowSize = Math.max(1, count);
      }
      page.cursor = result.next_cursor ?? null; page.historyError = '';
      page.historyPage = (page.historyPage ?? 0) + 1;
      continueHistory = !changed && Boolean(page.cursor) && page.scrollGeneration === scrollGen;
      loaded = true;
    } catch (error) { if (state.opened && state.selected === id && state.generation === gen) page.historyError = `无法读取对话记录：${failureText(error)}。请重试。`; }
    finally {
      try {
        if (page.historyRequest === request) {
          page.historyLoading = false; page.historyRequest = null;
          if (state.opened && state.selected === id && state.generation === gen) {
            // The owning edge request paints loading and readiness once. A
            // cursor containing only folded operations has nothing to redraw.
            if (!navigation || page.navigationRequest !== navigation) {
              if (changed) await invalidateTailLayout($, page);
              else await invalidate($);
            }
            if (loaded) queueHistoryPrefetch($, id);
            if (continueHistory && !page.navigationRequest && !page.navigating && page.scrollGeneration === scrollGen) $.clock.after(0, () => history($, id));
          }
        }
      } finally { request.finish(); }
    }
  }
  async function select($, id) {
    state.selected = id; state.imagePreview = null;
    const page = pageFor(id); page.historyLoading = false; page.historyRequest = null;
    resetTailWindow(page);
    page.scrollGeometry = null;
    state.scroll.delete(id);
    page.detailRequests.clear();
    // The opening tail request paints the merged live and saved timeline.
    // Avoid painting a partial history between the two reads.
    await poll($);
  }
  async function showImagePreview($, id, preview) {
    if (!state.opened || state.selected !== id || !state.folds.has(preview.foldKey)) return;
    const page = pageFor(id); if (!page.followTail) holdWindow(page); cancelNavigation(page); page.scrollGeneration++;
    page.tailRequest = null;
    state.imagePreview = { ...preview, agentId: id, scrollOffset: state.scroll.get(id) || 0 }; await invalidate($);
  }
  async function closeImagePreview($, id) {
    const preview = state.imagePreview, gen = state.generation;
    if (!preview || preview.agentId !== id) return;
    const page = pageFor(id);
    state.imagePreview = null; state.restoringPreview = true;
    state.scroll.set(id, preview.scrollOffset); state.restore = true;
    page.layoutRevision = (page.layoutRevision || 0) + 1;
    try {
      await invalidate($);
      for (const delay of [0, 32, 64, 128]) {
        if (!state.opened || state.selected !== id || state.generation !== gen || !state.restore) break;
        if (delay) await new Promise(resolve => $.clock.after(delay, resolve));
        await refreshPaneGeometry($, page);
        await scrollPane($, { to: { key: historyKey(id, page) }, block: 'start' }).catch(() => {});
      }
    } finally { state.restoringPreview = false; }
  }
  export async function openAgent($, id) {
    directory.request = null; directory.restore = null;
    const previous = state.pages.get(state.selected);
    if (previous) { cancelNavigation(previous); previous.tailRequest = null; }
    state.view = 'agent';
    state.opened = true; state.selected = null; state.opening = true; state.restore = false; state.requested = id || null; state.error = ''; const gen = ++state.generation;
    const current = () => state.opened && state.generation === gen && state.view === 'agent';
    await invalidate($);
    if (!current()) return;
    try {
      const list = await bridge($, 'ui_list', {});
      if (!state.opened || state.generation !== gen) return;
      if (list.error || list.offline || !Array.isArray(list.agents)) throw new Error(failureText(list));
      state.agents = mergeSummaries(list.agents);
    } catch (error) { if (current()) state.error = `无法读取代理列表：${failureText(error)}。请重试。`; }
    if (!state.opened || state.generation !== gen) return;
    await invalidateEntry($);
    if (!current()) return;
    const selected = id ? state.agents.find((agent) => idOf(agent) === id) : mostRecentAgent(state.agents);
    if (selected) await select($, idOf(selected));
    else { state.selected = null; state.opening = false; if (!state.error) state.error = id ? '未找到此代理。请重新读取代理列表。' : '当前会话没有可打开的 Codex 代理。'; await invalidate($); }
    if (!current()) return;
    const result = await $.ui.open({ id: PANE, title: 'Codex', focus: true, closeOnEscape: true, rows: 24 });
    if (!current()) return;
    geometryPulse = false;
    state.opening = false;
    if (result.isPlaced === false) { state.opened = false; state.generation++; return; }
    if (state.selected) await requestTail($, state.selected, 'open');
    if (!current()) return;
    startPanePolling($);
  }
  async function detail($, id, entry, offset = 0, foldKey = `${id}:${entryKey(entry)}`, filePath, background = false, view) {
    const page = pageFor(id), key = detailKey(entry, filePath, view), gen = state.generation, historyGen = page.historyGeneration, request = ++page.detailSequence;
    page.detailRequests.set(key, request);
    while (page.detailRequests.size > MAX_DETAILS) page.detailRequests.delete(page.detailRequests.keys().next().value);
    const fetch = async () => {
      if (request !== page.detailRequests.get(key) || state.selected !== id || !state.opened || state.generation !== gen || !state.folds.has(foldKey)) return;
      const result = await bridge($, 'ui_detail', { target: id, turn_id: entry.turn_id, item_id: entry.id, offset, ...(filePath !== undefined ? { file_path: filePath } : view ? { view } : outputTypes.has(entry.type) ? { view: 'output' } : {}) }).catch((error) => ({ error: { message: failureText(error) } }));
      if (request !== page.detailRequests.get(key)) return;
      page.detailRequests.delete(key);
      if (state.selected !== id || !state.opened || state.generation !== gen || page.historyGeneration !== historyGen || !state.folds.has(foldKey)) return;
      if (result.error || result.offline || (result.next_offset != null && (!Number.isInteger(result.next_offset) || result.next_offset <= offset))) cacheDetail(page, key, { text: `无法读取内容：${result.error || result.offline ? failureText(result) : '读取位置未推进'}`, error: true, next_offset: null, offset });
      else cacheDetail(page, key, { text: result.text || '', next_offset: result.next_offset, previous_offset: result.previous_offset, rows: result.rows, offset, format: result.format, startLine: result.start_line });
      await invalidate($);
    };
    if (background) $.clock.after(0, fetch);
    await invalidate($);
    if (!background) await fetch();
  }
  async function loadFileStream($, id, entry, path, foldKey, expectedOffset) {
    const page = pageFor(id), key = detailKey(entry, path), gen = state.generation;
    const cached = fileStreamDetail(page, entry, path);
    const offset = cached?.chunks?.length ? cached.next_offset : 0;
    if (page.detailRequests.has(key) || offset == null || expectedOffset !== undefined && expectedOffset !== offset) return;
    const request = ++page.detailSequence;
    page.detailRequests.set(key, request);
    const current = () => page.detailRequests.get(key) === request && state.selected === id && state.opened && state.generation === gen && state.folds.has(foldKey);
    try {
      let position = offset;
      // Two transport pages ahead: reading the next screen normally uses cache.
      for (let ahead = 0; ahead < 2 && position != null; ahead++) {
        const result = await bridge($, 'ui_detail', { target: id, turn_id: entry.turn_id, item_id: entry.id, file_path: path, offset: position });
        if (!current()) return;
        if (result.error || result.offline || typeof result.text !== 'string') throw new Error(failureText(result));
        const next = appendFilePage(fileStreamDetail(page, entry, path), result, position);
        cacheFileDetail(page, key, next, foldKey);
        refreshTimeline(page);
        await invalidate($);
        position = next.next_offset;
      }
    } catch (error) {
      if (current()) {
        cacheFileDetail(page, key, { ...fileStreamDetail(page, entry, path), error: `无法读取文件内容：${failureText(error)}` }, foldKey);
      }
    } finally {
      if (current()) {
        page.detailRequests.delete(key);
        refreshTimeline(page);
        await invalidate($);
      } else if (page.detailRequests.get(key) === request) page.detailRequests.delete(key);
    }
  }
  function copyFile($, id, entry, path, foldKey, surface) {
    const cached = fileStreamDetail(pageFor(id), entry, path);
    const chunks = cached?.chunks;
    const text = chunks?.length && cached.next_offset === null && chunks.reduce((sum, chunk) => sum + chunk.text.length, 0) <= MAX_CLIPBOARD_LENGTH
      ? chunks.map(chunk => chunk.text).join('') : undefined;
    copyWithFeedback($, id, `diff:${foldKey}`, surface, text, { turn_id: entry.turn_id, item_id: entry.id, file_path: path });
  }
  const localCopyFile = url => typeof url === 'string' && /^file:\/\/[^<>\r\n]+$/i.test(url);
  function copyWithFeedback($, id, key, surface, text, source) {
    if (!state.opened || state.selected !== id) return;
    const page = pageFor(id), generation = state.generation;
    if (page.pendingCopy?.key === key && page.pendingCopy.generation === generation) return;
    const intent = ++copyIntent, feedback = { key, intent, generation };
    const current = () => intent === copyIntent && state.opened && state.selected === id && state.generation === generation;
    const toast = surface === 'desktop';
    const update = (phase, extra) => {
      if (!current()) return;
      page.copyFeedback = { ...feedback, phase, ...extra };
      void invalidate($);
    };
    const prepare = async copy => {
      const value = await bridge($, 'ui_detail', { target: id, ...source, copy });
      if (value.error || value.offline) throw new Error(failureText(value));
      if (localCopyFile(value.file_url)) return { fileUrl: value.file_url };
      if (copy === true && typeof value.text === 'string' && value.next_offset == null) return { text: value.text };
      throw new Error('未能读取完整内容');
    };
    const execute = async () => {
      try {
        const value = source && (typeof text !== 'string' || text.length > MAX_CLIPBOARD_LENGTH) ? await prepare(true) : { text };
        if (!current()) return;
        if (value.fileUrl) { update('file', value); return; }
        if (typeof value.text !== 'string' || value.text.length > MAX_CLIPBOARD_LENGTH) throw new Error('内容超过剪贴板大小限制');
        const result = await $.ui.copy({ text: value.text, surface });
        if (!current()) return;
        if (result?.isCopied !== true) {
          if (source && clipboardUnavailable.has(result?.reason)) {
            const file = await prepare('file');
            update('file', file);
            return;
          }
          throw new Error(result?.reason || '剪贴板未确认复制成功');
        }
        if (toast) {
          if (page.copyFeedback?.key === key) {
            page.copyFeedback = null;
            page.renderCache = null;
          }
          $.ui.toast('已复制', { timeoutMs: 1600 });
          return;
        }
        update('copied');
        $.clock.after(1600, async () => {
          if (!current() || page.copyFeedback?.intent !== intent) return;
          page.copyFeedback = null;
          await invalidate($);
        });
      } catch (error) {
        if (!current()) return;
        const message = `复制失败：${failureText(error)}`;
        if (toast) $.ui.toast(message);
        else update('failed', { text: message });
      } finally {
        if (page.pendingCopy === feedback) page.pendingCopy = null;
      }
    };
    page.pendingCopy = feedback;
    if (!toast) page.copyFeedback = { ...feedback, phase: 'pending' };
    // Keep the clipboard call in the native Button's own closure so desktop
    // can associate it with the press. The host need not await clipboard I/O.
    void execute();
    if (!toast && page.copyFeedback?.phase === 'pending') void invalidate($);
  }
  function copyMessage($, id, entry, surface) {
    const cached = detailFor(pageFor(id), entry, undefined, 'message');
    const text = !entry.message?.truncated && !entry.deferred && typeof entry.data?.text === 'string' ? entry.data.text
      : !cached?.external && !cached?.error && typeof cached?.text === 'string' && cached.total_length === cached.text.length ? cached.text : undefined;
    copyWithFeedback($, id, entryKey(entry), surface, text, { turn_id: entry.turn_id, item_id: entry.id, view: 'message' });
  }
  async function expandBody($, id, entry, view, foldKey) {
    const page = pageFor(id), key = detailKey(entry, undefined, view), gen = state.generation, historyGen = page.historyGeneration;
    if (page.detailRequests.has(key)) return;
    const request = ++page.detailSequence;
    page.detailRequests.set(key, request);
    while (page.detailRequests.size > MAX_DETAILS) page.detailRequests.delete(page.detailRequests.keys().next().value);
    try {
      const result = await bridge($, 'ui_detail', { target: id, turn_id: entry.turn_id, item_id: entry.id, view, expand: true, offset: 0 });
      if (page.detailRequests.get(key) !== request || !state.opened || state.selected !== id || state.generation !== gen || page.historyGeneration !== historyGen || !state.folds.has(foldKey)) return;
      if (result.error || result.offline || typeof result.text !== 'string' || (result.external && typeof result.file_url !== 'string')) throw new Error(failureText(result));
      cacheDetail(page, key, result);
    } catch (error) {
      if (page.detailRequests.get(key) === request && state.opened && state.selected === id && state.generation === gen && state.folds.has(foldKey)) cacheDetail(page, key, { error: true, text: `无法读取内容：${failureText(error)}` });
    } finally {
      if (page.detailRequests.get(key) === request) { page.detailRequests.delete(key); await invalidate($); }
    }
  }
  async function loadMedia($, id, entry, foldKey, offset = 0) {
    const page = pageFor(id), key = detailKey(entry, undefined, 'media'), gen = state.generation, historyGen = page.historyGeneration;
    if (page.detailRequests.has(key)) return;
    const request = ++page.detailSequence, previous = page.details.get(key);
    page.detailRequests.set(key, request);
    try {
      const result = await bridge($, 'ui_detail', { target: id, turn_id: entry.turn_id, item_id: entry.id, view: 'media', offset });
      if (page.detailRequests.get(key) !== request || !state.opened || state.selected !== id || state.generation !== gen || page.historyGeneration !== historyGen || !state.folds.has(foldKey)) return;
      if (result.error || result.offline || !Array.isArray(result.images) || (result.next_offset != null && (!Number.isSafeInteger(result.next_offset) || result.next_offset <= offset))) throw new Error(failureText(result));
      cacheDetail(page, key, { images: result.images, offset, next_offset: result.next_offset, ...(typeof result.notice === 'string' ? { notice: result.notice } : {}) });
    } catch (error) {
      if (page.detailRequests.get(key) === request && state.opened && state.selected === id && state.generation === gen && state.folds.has(foldKey)) cacheDetail(page, key, { ...previous, error: `无法读取图片：${failureText(error)}`, retryOffset: offset });
    } finally {
      if (page.detailRequests.get(key) === request) { page.detailRequests.delete(key); await invalidate($); }
    }
  }
export function registerUI(on) {
  on('command.run', { command: 'codex-stop' }, async ($) => stopAllAgents($));
  on('command.run', { command: 'codex-agents' }, async ($) => {
    await openDirectory($);
    return {};
  });
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) { stopPane(); await invalidateEntry($); }
    return next(e);
  });
  on('ui.scroll', { requestId: PANE }, ($, e, next) => {
    // Claude suppresses the registration that raised a nested event. Programmatic
    // measurements must therefore be observed by a DIFFERENT registration below.
    if (e.origin.kind !== 'person') return next(e);
    if (state.view === 'directory') {
      if (!directory.restore) directory.offset = e.offset;
      return next(e);
    }
    if (state.opening || state.imagePreview || state.restoringPreview) return next(e);
    const id = state.selected;
    const page = id && pageFor(id), gen = state.generation;
    const now = Date.now(), direction = Math.sign(e.by);
    const desktop = page?.surface === 'desktop', originOffset = e.offset - e.by;
    const oldGeometry = page?.scrollGeometry, geometry = { contentRows: e.contentRows, bodyRows: e.bodyRows };
    const viewportOffset = state.scroll.get(id) ?? Math.max(0, originOffset);
    const owner = page?.navigationOwner;
    if (page && desktop && direction) page.lastWheelAt = now;
    if (page?.bandExposure) {
      const transaction = page.bandExposure;
      if (transaction.target != null || !direction || Math.abs(originOffset - transaction.offset) > 2) return next(e);
      transaction.onMovement?.();
      // Carry wheel motion while the old strip is visible. A small rebound
      // should not tear down the preload and restart it on the next tick.
      transaction.minOffset = Math.min(transaction.minOffset, e.offset);
      if (e.offset - transaction.minOffset <= reversalSlop) {
        transaction.offset = e.offset;
        state.scroll.set(id, e.offset);
        page.scrollGeometry = geometry;
        return next(e);
      }
      transaction.frame.rows = transaction.rows; page.bandExposure = null; void invalidate($);
    }
    const nativeTarget = owner?.staged ? page.scroller?.nativeTarget : null;
    // Only a real placement can reset the native origin during a transaction.
    // Once a packet starts there, later packets must continue from its end.
    const fromCommit = nativeTarget && samePaneGeometry(nativeTarget, e) && Math.abs(originOffset - nativeTarget.offset) <= 2;
    const movement = desktop ? desktopMovement(e, fromCommit && Math.abs(originOffset - viewportOffset) > 2 ? nativeTarget.offset : viewportOffset, oldGeometry) : e.by;
    if (desktop && owner) {
      if (!movement) return next(e);
      owner.resumeTail = false;
      if (fromCommit) page.scroller.consumeNativeTarget();
      const reversing = Math.sign(movement) !== owner.direction;
      if (owner.staged) {
        // After staging only displacement is portable between the two frames.
        // Scrolling toward more history is as intentional as going back.
        owner.movement += movement;
        if (reversing) { page.edgeGesture = null; page.shortFillDirection = Math.sign(movement); }
        page.scrollGeneration++;
        page.scrollGeometry = geometry;
        state.scroll.set(id, e.offset);
        return next(e);
      }
      if (!reversing) {
        owner.preparingOffset = e.offset;
        if (page.edgeGesture) page.edgeGesture.offset = e.offset;
        state.scroll.set(id, e.offset);
        page.scrollGeometry = geometry;
        return next(e);
      }
      page.edgeGesture = null;
      page.shortFillDirection = Math.sign(movement);
      page.scroller?.cancel(); page.scroller = null;
      finishHistoryNavigation(page, owner);
      void invalidate($);
    }
    const gesture = page?.edgeGesture;
    const anchor = page?.readingAnchor;
    const sameGesture = desktop && gesture && direction === gesture.direction && (!gesture.settled || now - gesture.lastAt < desktopWheelQuietMs);
    if (desktop && direction && Math.abs(originOffset - viewportOffset) > 2 && (!samePaneGeometry(oldGeometry, e) || !movement)) {
      const obsolete = page.obsoleteScroll;
      // Keep suppressing inertia from a replaced window only within one
      // physical burst. A later visit to a clamped edge can be identical.
      const repeated = obsolete?.offset === e.offset && obsolete.by === e.by && samePaneGeometry(obsolete, e)
        && now - obsolete.at < desktopWheelQuietMs;
      if (repeated || anchor?.measuring || now - (page.historyPositionedAt ?? -Infinity) < desktopWheelQuietMs) {
        page.obsoleteScroll = { ...geometry, offset: e.offset, by: e.by, at: now };
        return next({ ...e, offset: viewportOffset });
      }
    }
    if (movement) page.obsoleteScroll = null;
    const pendingDirection = page?.navigationRequest?.direction ?? (gesture && !gesture.settled ? gesture.direction : 0);
    // After a short process page replaces a much taller prefix, Desktop can
    // clamp the viewport to the new end and report that as an upward wheel.
    // No further downward displacement is possible until we refill this edge.
    if (desktop && page.hasHistoryBands && (page.openTurns?.size || page.liveBuffer) && !page.followTail && !page.tailRequest &&
        !pendingDirection && direction < 0 && originOffset > paneEnd(e) + 2 &&
        atPaneBottom(e.offset, e.contentRows, e.bodyRows, 'desktop') && !reachesTail(page, drawnWindow(page))) {
      state.scroll.set(id, e.offset);
      page.scrollGeometry = geometry;
      page.historyApproach = 1; page.pendingLowerRead = page.scrollGeneration;
      page.edgeGesture = null;
      queueProcessHydration($, id, page);
      void invalidate($);
      return next(e);
    }
    if (desktop && direction && direction === pendingDirection) retryNavigationPost($, page.navigationRequest);
    if (desktop && pendingDirection && direction === -pendingDirection && !movement) return next({ ...e, offset: viewportOffset });
    const anchorLayoutChanged = anchor && !samePaneGeometry(anchor, e);
    if (anchorLayoutChanged && !movement && !(direction > 0 && page.hasHistoryBands &&
        atPaneBottom(e.offset, e.contentRows, e.bodyRows, 'desktop') && !reachesTail(page, drawnWindow(page)))) {
      // The prefix's size report accounts for layout-driven movement. Keep
      // the measured geometry so a wheel that arrives first can coexist with it.
      return next(e);
    }
    // Desktop sends RAF-coalesced movement, not wheel phases. Packets from
    // the same physical burst may reference either side of the prepend.
    if (sameGesture && (!gesture.settled || !movement)) {
      if (!gesture.settled) {
        // A slow cache read has not changed the drawn window. Let the reader
        // reach its real edge and carry that last position into the prepend.
        gesture.lastAt = now;
        gesture.offset = e.offset; state.scroll.set(id, e.offset);
      }
      return next({ ...e, offset: gesture?.offset ?? state.scroll.get(id) ?? Math.max(0, e.offset - e.by) });
    }
    if (direction && gesture) {
      const remaining = direction < 0 ? e.offset : paneEnd(e) - e.offset;
      const margin = historyMargin(e, desktop);
      const crossed = remaining <= margin && remaining + Math.abs(movement) > margin;
      if (!sameGesture || gesture.settled && movement && (crossed || remaining <= 2)) page.edgeGesture = null;
    }
    const atBottom = atPaneBottom(e.offset, e.contentRows, e.bodyRows, page?.surface);
    const tail = page?.tailRequest;
    const end = desktop ? paneEnd(e) : null;
    // Shortening the pane can move the scrollbar backward at its lower limit.
    // Preserve a real upward move even a row above that new limit.
    const clampedToEnd = desktop && page.followTail && !page.windowAnchor && direction < 0 && oldGeometry &&
      end < paneEnd(oldGeometry) && atBottom && viewportOffset >= end && !movement &&
      atPaneBottom(viewportOffset, oldGeometry.contentRows, oldGeometry.bodyRows, 'desktop') && Math.abs(originOffset - viewportOffset) <= 2;
    if (desktop && page.nativeFollowing && !page.windowAnchor) {
      if (direction >= 0 || clampedToEnd) {
        page.scrollGeometry = geometry;
        state.scroll.set(id, end);
        return next({ ...e, offset: end });
      }
      // A queued wheel from the replaced window can arrive just after the
      // jump. Forgive one mismatched start while that packet can be in flight.
      const justJumped = now - page.jumpSettledAt < 150;
      page.jumpSettledAt = undefined;
      if (justJumped && Math.abs(originOffset - end) > 2) return next({ ...e, offset: end });
    }
    if (page) page.scrollGeometry = geometry;
    if (tail?.placement) {
      const prior = tail.sample ?? tail.before;
      const sameFrame = samePaneGeometry(prior, e);
      // Native clamping during the window swap also arrives as person input.
      // Genuine wheel input from the measured viewport can cancel the jump.
      const startsAt = sample => sample && Math.abs(originOffset - sample.offset) <= 2 &&
        (samePaneGeometry(sample, e) || direction < 0 && !atBottom);
      const fromCurrent = startsAt(prior) || startsAt(tail.target);
      if (desktop ? !fromCurrent : !tail.sample || !sameFrame && (direction >= 0 || atBottom)) return next(e);
    }
    // Desktop reports content growth/resizing as person scrolls even when the
    // viewport did not move. That is not an instruction to stop live following.
    const view = page && drawnWindow(page);
    const newest = reachesTail(page, view) && !(page.hasHistoryBands && awaitingProcessLayout(page, view));
    const grew = oldGeometry && e.contentRows - e.bodyRows > oldGeometry.contentRows - oldGeometry.bodyRows;
    if (page && !page.scroller?.pending && (e.by === 0 || clampedToEnd || page.followTail && tail && !page.windowAnchor && newest && direction > 0)) {
      // A mounted Markdown leaf can grow after the first placement and before
      // any new message arrives. One request covers repeated resize reports.
      if (page.followTail && grew && !atBottom && state.opened &&
          !tail && !page.navigating && !page.navigationRequest && !page.windowAnchor) void requestTail($, id);
      if (clampedToEnd) state.scroll.set(id, e.offset);
      return next(e);
    }
    const controller = page && scrollController($, id, page);
    const intent = controller?.intent, observed = controller?.observe(e);
    if (controller && controller.intent === intent) return next(observed);
    if (direction && page) {
      if (anchor && movement && !page.hasHistoryBands && (anchorLayoutChanged || anchor.measuring || anchor.movement)) {
        // The browser can report a wheel after the prefix grew, while the
        // size observer is still in flight. Preserve the reader's motion as
        // well as the growth, then release the reconciled marker.
        if (anchorLayoutChanged) anchor.layoutDisplacement ??= movement;
        anchor.movement += movement;
        if (anchor.measuring) anchor.dirty = true;
      } else if (anchor) { page.readingAnchor = null; page.measureAnchor = null; }
      page.historyApproach = direction; page.boundary = null; page.pendingLowerRead = null;
      if (movement && page.openTurns?.size) {
        page.processDirection = direction;
        queueProcessHydration($, id, page);
      }
      if (movement && page.disclosurePlacement?.minHeight) { page.disclosurePlacement.minHeight = 0; void invalidate($); }
    }
    if (e.origin.kind === 'person' && id) {
      const wasFollowing = page.followTail;
      page.nativeFollowing = false;
      page.tailRequest = null;
      if (page.navigationRequest && movement && Math.sign(movement) !== page.navigationRequest.direction) {
        page.navigationRequest = null;
        page.shortFillDirection = Math.sign(movement);
        void invalidate($);
      }
      const previousOffset = state.scroll.get(id);
      state.scroll.set(id, e.offset); page.scrollGeneration++;
      if (sameGesture && gesture.settled) gesture.offset = e.offset;
      const stableGeometry = !oldGeometry || samePaneGeometry(oldGeometry, e);
      // An actual upward move is observable even inside the rounding margin.
      // Native end-follow may store the nominal maximum, one or two rows
      // beyond the actual wheel origin. Require a return only to that origin.
      const returnTo = stableGeometry && page.upwardRead ? page.upwardRead.returnTo : originOffset;
      const fromReading = page.upwardRead && originOffset === previousOffset && grew && e.by > 2;
      const rebound = stableGeometry && page.upwardRead && e.by > 0 && e.offset < returnTo;
      if (e.by !== 0 || !stableGeometry) {
        page.upwardRead = atBottom && (rebound || e.by < 0 && stableGeometry && e.offset < previousOffset)
          ? { offset: e.offset, contentRows: e.contentRows, bodyRows: e.bodyRows, returnTo } : null;
      }
      page.windowAnchor = null;
      holdWindow(page);
      if (page.windowEnd == null) page.windowStart = view.start;
      // A downward move to the end of the newest window resumes following.
      // Layout clamps and repeated reports at an unchanged offset do not.
      page.followTail = atBottom && newest && e.by > 0 && !rebound && (!desktop || movement > 0 || fromReading);
      if (page.followTail && page.lowerBand?.open && view.start + view.entries.length < view.total) {
        page.followedBandWindow = { timeline: view.timeline, start: view.start, end: view.start + view.entries.length };
      } else if (!page.followTail) page.followedBandWindow = null;
      page.awayFromBottom = !page.followTail;
      if (!wasFollowing && page.followTail && page.surface === 'desktop') {
        if (page.readTurns?.size) resetTailWindow(page);
        void requestTail($, id);
      }
    }
    // Return the wheel dispatch immediately. History, state writes and paint
    // barriers run outside the host's scroll request chain.
    if (direction && id && state.opened && !page.navigating && !page.navigationRequest && !page.edgeGesture) {
      const threshold = historyMargin(e, desktop);
      if (e.by < 0 && e.offset <= threshold && page.cursor) prefetchHistory($, id);
      const earlier = direction < 0 && e.offset <= threshold && (view.start > 0 || page.cursor);
      const nearEnd = e.offset >= paneEnd(e) - threshold;
      const later = direction > 0 && nearEnd && !newest;
      const blocked = page.historyBlockedNavigation;
      const atEdge = direction < 0 ? e.offset <= 1 : atBottom;
      const retryDistance = Math.max(1, blocked?.requiredDistance || 0, Math.min(e.bodyRows, Math.ceil(threshold / 3)));
      if (page.hasHistoryBands && direction < 0 && restoreBandOnApproach(page, e)) {
        void invalidate($); return next(e);
      }
      if (direction < 0 && page.upperBand?.forward && !page.bandTrail?.length && e.offset <= page.upperBand.rows + e.bodyRows) {
        // Refill offscreen history before crossing the reserved prefix.
        page.bandIntent = -1;
        void invalidate($);
        if (!atEdge) return next(e);
      }
      // Several pending pages can fit on one line each. Moving the whole
      // window past them would skip the steps the reader just expanded.
      if (page.hasHistoryBands && later && awaitingProcessLayout(page, view)) {
        if (atBottom) page.pendingLowerRead = page.scrollGeneration;
        queueProcessHydration($, id, page);
        return next(e);
      }
      if (page.hasHistoryBands && later && promoteLowerBand(page, e)) {
        void invalidate($); return next(e);
      }
      if (later && atBottom && page.lowerExtent) {
        // A wheel from the old placeholder can arrive after hydration. Give
        // the new lower strip a chance to report its size before swapping.
        page.pendingLowerRead = page.scrollGeneration;
        void invalidate($);
        return next(e);
      }
      const spare = page.upperBand?.naturalRows ? page.upperBand.rows - page.upperBand.naturalRows : 0;
      const approachingGap = direction < 0 && spare > 0 && e.offset <= spare + 2 * e.bodyRows;
      if (page.hasHistoryBands && (earlier || approachingGap) && promoteUpperBand(page, e)) {
        if (atEdge) waitForUpperBand($, id, page);
        void invalidate($);
        return next(e);
      }
      if (page.hasHistoryBands && earlier && atEdge && page.upperBand?.groups?.[0]?.start === 0 &&
          !page.cursor && page.upperBand.rows >= page.upperBand.naturalRows && page.upperBand.naturalRows > 0) {
        return next(e);
      }
      if (page.hasHistoryBands && earlier && needsEarlierBatch(page, e.bodyRows)) {
        // Restoring a previous window already sets the upward direction.
        // Its first record can still be the start of the local cache. Merge
        // the next cursor on approach, independently of direction changes.
        page.historyApproach = -1;
        void history($, id);
        return next(e);
      }
      if (page.hasHistoryBands && earlier && page.upperBand?.naturalRows > page.upperBand.rows) {
        exposeUpperBand($, id, page, e.offset);
        return next(e);
      }
      if (page.hasHistoryBands && (earlier || later) && !atEdge) {
        // The adjacent native rows already belong to the scrollable pane.
        // Warm the continuation while the reader crosses them. Rebuilding the
        // in-flow window here would displace the visible text by whole cells.
        if (page.bandIntent !== direction) {
          page.bandIntent = direction;
          if (later && page.lowerBand) {
            page.lowerBand.open = true;
            if (page.lowerBand.naturalRows) page.lowerBand.rows = page.lowerBand.naturalRows + 1;
          }
          void invalidate($);
        }
        return next(e);
      }
      if ((earlier || later) && (!blocked || blocked.direction !== direction || atEdge || (e.offset - blocked.offset) * direction >= retryDistance)) {
        page.historyApproach = 0;
        page.readingAnchor = null; page.measureAnchor = null;
        const gesture = page.edgeGesture = { direction, lastAt: now, offset: e.offset, settled: false };
        $.clock.after(0, () => {
          if (state.opened && state.selected === id && gen === state.generation && page.edgeGesture === gesture) return requestHistoryNavigation($, id, direction);
        });
      }
    }
    return next(e);
  });
  on('ui.scroll', { requestId: PANE, origin: { kind: 'plugin' } }, ($, e, next) => {
    const transfer = state.programmaticScroll;
    if (transfer && !transfer.valid()) return { deny: 'obsolete navigation' };
    if (state.view === 'directory') {
      const offset = directory.restore?.offset ?? e.offset;
      directory.offset = offset;
      return next({ ...e, offset });
    }
    const id = state.selected, page = id && pageFor(id);
    if (!page) return next(e);
    if (transfer?.controller?.probing) return transfer.controller.observe(e);
    page.scrollGeometry = { contentRows: e.contentRows, bodyRows: e.bodyRows };
    if (transfer?.targetOffset) {
      transfer.offset = transfer.targetOffset(e);
      if (transfer.offset === null) return { deny: probeDenial };
      return next({ ...e, offset: transfer.offset });
    }
    // Keyed placements release Desktop's native end-follow mode.
    page.nativeFollowing = false;
    if (transfer?.controller?.pending) {
      const observed = transfer.controller.observe(e);
      return observed.deny ? observed : next(observed);
    }
    if (state.restore) return next({ ...e, offset: state.scroll.get(id) || 0 });
    // A cancelled header measurement must never become an actual jump to top.
    if (e.offset === 0 && state.scroll.has(id)) return next({ ...e, offset: state.scroll.get(id) });
    if (state.imagePreview) return next(e);
    state.scroll.set(id, e.offset);
    return next(e);
  });
  on('ui.press', { requestId: PANE }, async ($, e, next) => {
    const action = state.opened && (state.view === 'directory' ? directory.actions.get(e.element) : state.controls.get(state.selected)?.navigationActions?.get(e.element));
    // Run navigation under this registered frame, rather than the Button's raw
    // callback origin (which suppresses every hook owned by this plugin).
    if (!action) return next(e);
    await action();
    return { element: e.element };
  });
  on('ui.message', { requestId: PANE }, async ($, e, next) => {
    if (state.opened && e.data?.action === 'open-agent' && e.element?.startsWith('directory_hit_')) {
      const id = e.element.slice('directory_hit_'.length);
      if (state.agents.some(agent => idOf(agent) === id)) await openAgent($, id);
      return {};
    }
    if (state.opened && state.view === 'directory' && e.element === 'codex_directory_sync') {
      const request = directory.restore;
      if (e.data?.action !== 'navigate' || !request || e.data.token !== request.token) return {};
      await refreshPaneGeometry($, directory);
      if (state.view !== 'directory' || directory.restore !== request || state.generation !== request.generation) return {};
      await $.ui.scroll({ in: PANE, to: 'start' });
      if (directory.restore === request) { directory.restore = null; await invalidate($); }
      return {};
    }
    if (!state.opened || !state.selected) return next(e);
    if (e.data?.action === 'history-band-part-size') {
      const frame = pageFor(state.selected).upperBand, { key, part, rows } = e.data;
      if (frame?.token === key && Number.isInteger(part) && part >= 0 && part < (frame.partCounts?.length ?? 0) &&
          e.element === `codex_band_part_${state.selected}_${part}` && Number.isFinite(rows) && rows > 0) frame.partRows[part] = rows;
      return {};
    }
    if (e.element === `codex_navigation_sync_${state.selected}` && e.data?.action === 'expose-band') {
      await placeExposedBand($, state.selected, pageFor(state.selected), e.data.token);
      return {};
    }
    if (e.data?.action === 'history-band-size') {
      const page = pageFor(state.selected);
      if (e.element === `codex_band_size_${state.selected}_extent`) {
        const extent = page.lowerExtent;
        if (!extent || extent.token !== e.data.key || !Number.isSafeInteger(e.data.rows) || e.data.rows <= 0 || extent.rows === e.data.rows) return {};
        extent.rows = e.data.rows;
        if (nearProcessEnd(page, extent)) await invalidate($);
        return {};
      }
      if (e.element === `codex_band_size_${state.selected}_footer`) {
        const footer = page.processFooter;
        if (footer && footer.token === e.data.key && Number.isSafeInteger(e.data.rows) && e.data.rows > 0) footer.rows = e.data.rows;
        return {};
      }
      if (e.element === `codex_band_size_${state.selected}_prefix`) {
        const prefix = page.lowerPrefix;
        if (prefix && prefix.token === e.data.key && Number.isFinite(e.data.rows) && e.data.rows > 0 && e.data.rows <= maxBandRows) prefix.rows = e.data.rows;
        return {};
      }
      const upper = e.element === `codex_band_size_${state.selected}_above`;
      const lower = e.element === `codex_band_size_${state.selected}_below`;
      const frame = upper ? page.upperBand : lower ? page.lowerBand : null;
      if (frame && frame.token === e.data.key && Number.isSafeInteger(e.data.rows) && e.data.rows > 0) {
        if (e.data.rows + (lower ? 1 : 0) > maxBandRows) {
          // A single native band requires an explicit Box height. Use the
          // ordinary measured window at this width when the content exceeds it.
          page.bandGeometryLimit = frame.columns;
          page.bandTrail = null;
          page.waitingBand = null;
          page.resumeOnBandSize = false;
          if (page.bandExposure?.frame === frame) page.bandExposure = null;
          await invalidateTailLayout($, page);
          return {};
        }
        frame.naturalRows = e.data.rows;
        if (lower && frame.open && frame.rows !== frame.naturalRows + 1) {
          frame.rows = frame.naturalRows + 1; await invalidateTailLayout($, page);
        }
        if (upper && (page.resumeOnBandSize || page.historyApproach === -1 && !page.followTail &&
            !page.windowAnchor && !page.bandExposure && !page.navigating && !page.navigationRequest && !page.tailRequest &&
            !page.historyLoading && !page.historyError && !page.edgeGesture && !page.disclosurePlacement?.running &&
            frame.naturalRows > frame.rows)) {
          page.resumeOnBandSize = false;
          if (await resumeUpperBand($, state.selected, page)) return {};
        }
        if (upper && page.waitingBand && page.waitingBand === page.bandCore && frame.rows === 0) {
          page.waitingBand = null;
          const offset = state.scroll.get(state.selected) || 0;
          if (offset <= 1) exposeUpperBand($, state.selected, page, offset);
        }
        if (upper && page.followTail && !page.navigationOwner && !page.navigationRequest) {
          const rows = frame.naturalRows;
          if (rows > frame.rows) { frame.rows = rows; await invalidateTailLayout($, page); }
          if (page.primeHistoryPages > 0 && frame.groups?.[0]?.start === 0 && page.cursor && !page.historyLoading && !page.historyError) {
            page.primeHistoryPages--; void history($, state.selected);
          }
        }
      }
      return {};
    }
    if (e.data?.action === 'history-size' && (e.element === `codex_prefix_size_${state.selected}_timeline` || e.element === `codex_prefix_size_${state.selected}_file`)) {
      await reconcileReadingAnchor($, state.selected, e.data.key, e.element, e.data.rows);
      return {};
    }
    if (e.element === `codex_navigation_sync_${state.selected}` && e.data?.action === 'edge') {
      const id = state.selected, page = pageFor(id), generation = state.generation;
      const boundary = page.boundary?.token === e.data.token ? page.boundary : null;
      if (!e.data.token || (e.data.token !== page.edgeKey && !boundary) || page.lastEdgeRequest === e.data.token || page.navigating || page.navigationRequest || page.tailRequest || state.imagePreview) return {};
      if (page.lowerExtent?.request === e.data.token && (!boundary || page.lowerExtent.scroll !== page.scrollGeneration)) return {};
      page.lastEdgeRequest = e.data.token;
      const direction = e.data.direction === 1 ? 1 : -1;
      if (boundary) {
        page.historyApproach = 0;
        page.boundary = null;
        if (direction < 0 && page.hasHistoryBands && await resumeUpperBand($, id, page)) return {};
        if (direction > 0 && page.hasHistoryBands && (page.openTurns?.size || page.liveBuffer)) {
          page.pendingLowerRead = null;
          if (!await confirmLowerEdge($, id, page)) return {};
        }
      }
      const scrollGeneration = page.scrollGeneration;
      $.clock.after(0, () => {
        if (!state.opened || state.selected !== id || state.generation !== generation || page.scrollGeneration !== scrollGeneration || page.navigationRequest || page.navigating || page.tailRequest || state.imagePreview) return;
        if (boundary) page.edgeGesture = { direction, lastAt: Date.now(), offset: boundary.offset, settled: false };
        return requestHistoryNavigation($, id, direction, true);
      });
      return {};
    }
    if (e.element === `codex_navigation_sync_${state.selected}` && e.data?.action === 'tail') {
      await revealTail($, state.selected, e.data.token, e.data.frame ?? 0);
      return {};
    }
    if (e.element === `codex_navigation_sync_${state.selected}` && e.data?.action === 'navigate') {
      const page = pageFor(state.selected), request = page.navigationRequest;
      if (!request?.ready || request.token !== e.data.token || request.generation !== state.generation) return {};
      page.navigationRequest = null;
      // surface.post creates a fresh registered dispatch. Timers and raw
      // callbacks can lose their originating registration after it returns,
      // which would suppress all our scroll observers. Keep this frame alive
      // until both measurements complete; never run a probe from a timer.
      await browseHistory($, state.selected, request);
      if (request.resumeTail && page.scrollGeneration === request.scrollGeneration && state.generation === request.generation && !page.followTail) {
        const view = drawnWindow(page);
        if (view.start + view.entries.length === view.total) {
          page.followTail = true;
          await requestTail($, state.selected);
        }
      }
      return {};
    }
    const file = controlFor(state.selected).fileActions?.get(e.element);
    if (file && e.data?.action === 'file-load' && file.token === e.data.token) {
      await loadFileStream($, state.selected, file.source, file.path, file.key, file.offset);
      return {};
    }
    const preview = controlFor(state.selected).imageActions?.get(e.element);
    if (preview && e.data?.action === 'preview' && state.folds.has(preview.foldKey) && !state.imagePreview) {
      await showImagePreview($, state.selected, preview); return {};
    }
    const disclosure = controlFor(state.selected).iconActions?.get(e.element);
    if (disclosure && e.data?.action === disclosure.action) {
      if (disclosure.expanded === e.data.expanded) await disclosure.onPress(e);
      return {};
    }
    if (e.element !== `codex_action_${state.selected}` || e.data?.action !== 'activate') return next(e);
    await controlFor(state.selected).actions?.activate();
    return {};
  });
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e);
    await $.state.get(PANE_REVISION);
    return renderPane($, e, next);
  });
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const inherited = await next(e);
    if (e.surface !== 'desktop') return inherited;
    await $.state.get(ENTRY_REVISION);
    const { Box, Button } = $.ui.resolve(e);
    return Box({ flexDirection: 'row', children: [inherited, Button({ key: 'codex_directory_toggle', plain: true, label: `Codex·${state.agents.length}`, onPress: () => toggleDirectory($) })] });
  });
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const inherited = await next(e);
    if (e.surface === 'desktop' || e.props?.hasSurvey) return inherited;
    await $.state.get(ENTRY_REVISION);
    const { Box, Button } = $.ui.resolve(e);
    return Box({ flexDirection: 'column', children: [inherited, Button({ key: 'codex_directory_toggle', plain: true, label: `Codex·${state.agents.length}`, onPress: () => toggleDirectory($) })] });
  });
}
function renderPane($, e, next) {
    if (e.requestId !== PANE) return next(e);
    if (state.view === 'directory') {
      const ui = $.ui.resolve(e), { Box, Client } = ui;
      directory.surface = e.surface; directory.actions.clear();
      if (typeof Client !== 'function') directory.restore = null;
      const onPage = async (group, offset) => {
        directory[group === 'open' ? 'openOffset' : 'completedOffset'] = Math.max(0, offset);
        directory.offset = 0;
        directory.restore = { token: ++navigationSequence, generation: state.generation, offset: 0 };
        await invalidate($);
      };
      const onRetry = async () => { directory.error = ''; directory.loading = true; await invalidate($); await refreshDirectory($); };
      const onRequestStop = async () => {
        if (!canStopAllFromDirectory() || directory.confirmStopAll) return;
        directory.confirmStopAll = true; directory.stopFeedback = ''; await invalidate($);
      };
      const onCancelStop = async () => {
        if (!directoryOpen() || !directory.confirmStopAll) return;
        directory.confirmStopAll = false; await invalidate($);
      };
      const onConfirmStop = async () => {
        if (directory.confirmStopAll && canStopAllFromDirectory()) await stopAllAgents($);
      };
      const stopAll = { available: canStopAllFromDirectory(), confirming: directory.confirmStopAll, pending: !!stoppingAll, feedback: directory.stopFeedback, onRequest: onRequestStop, onCancel: onCancelStop, onConfirm: onConfirmStop };
      for (const agent of state.agents) directory.actions.set(`directory_open_${idOf(agent)}`, () => openAgent($, idOf(agent)));
      directory.actions.set('directory_retry', onRetry);
      directory.actions.set('directory_stop_all', onRequestStop);
      directory.actions.set('directory_stop_all_cancel', onCancelStop);
      directory.actions.set('directory_stop_all_confirm', onConfirmStop);
      return Box({ key: 'codex_directory', position: 'relative', overflow: 'hidden', flexDirection: 'column', gap: 'sm', children: [
        ...(typeof Client === 'function' && directory.restore ? [Box({ position: 'absolute', top: Math.max(0, e.props?.scroll?.offset || 0), left: 0, width: 1, height: 1, children: [Client({ key: 'codex_directory_sync', module: './navigation-sync.js', props: { token: directory.restore.token }, width: 1, height: 1 })] })] : []),
        renderAgentDirectory(ui, { agents: state.agents, surface: e.surface, columns: e.props?.bodyColumns, openOffset: directory.openOffset, completedOffset: directory.completedOffset, loading: directory.loading, error: directory.error, onOpen: id => openAgent($, id), onPage, onRetry, stopAll }),
      ] });
    }
    // A native scroll already schedules a render. Reuse the entire transcript
    // and handler tree on those frames; only the small overlay wrapper moves.
    // No scroll timer, state write, Markdown parsing or list regrouping here.
    const currentPage = state.pages.get(state.selected);
    const now = new Date();
    const frameKey = JSON.stringify([state.generation, paneRevision, now.toDateString(), e.surface, e.props?.bodyColumns, e.props?.scroll?.bodyRows, currentPage?.navigationRequest?.token, currentPage?.navigationRequest?.attempt, currentPage?.tailRequest?.token]);
    const cached = state.pages.get(state.selected)?.renderCache;
    const draft = state.controls.get(state.selected)?.draft;
    if (cached?.key === frameKey && cached.draft === draft) return cached.draw(e.props?.scroll);
    const id = state.selected, generation = state.generation;
    const native = $.ui.resolve(e);
    const budget = nativeRenderBudget(native, {
      copy: (text, key) => {
        if (state.generation === generation) copyWithFeedback($, id, `full-content:${key}`, e.surface, text);
      },
      copyLabelWidth,
      copyLabel: key => {
        const feedback = state.pages.get(id)?.copyFeedback;
        return feedback?.key === `full-content:${key}` && feedback.generation === generation ? copyLabels[feedback.phase] : null;
      },
    });
    const { Box, Text, Button, Input, Markdown, Image, Code, Svg, Client } = budget.ui;
    const selected = state.agents.find((agent) => idOf(agent) === id);
    if (state.opening) return Text({ size: 'caption', dimColor: true, children: ['正在打开对话…'] });
    if (!selected) return Box({ key: 'codex_recovery', flexDirection: 'column', gap: 'sm', children: [Text({ size: 'caption', dimColor: true, children: [state.error || '重新读取代理列表以恢复对话。'] }), Button({ key: 'codex_retry', variant: 'secondary', label: '重新读取', onPress: () => openAgent($, state.requested) })] });
    const page = pageFor(id), control = controlFor(id);
    page.surface = e.surface;
    const copyTarget = e.surface === 'desktop' ? retainedCopyButtons(page, generation, native.Button, budget) : Button;
    control.iconActions = new Map();
    control.imageActions = new Map();
    control.fileActions = new Map();
    control.navigationActions = new Map();
    if (state.imagePreview?.agentId === id) {
      const preview = state.imagePreview, columns = e.props?.bodyColumns, rows = e.props?.scroll?.bodyRows;
      const maxColumns = Number.isFinite(columns) && columns > 0 ? Math.max(1, Math.floor(columns) - 4) : 48;
      const maxRows = Number.isFinite(rows) && rows > 0 ? Math.max(1, Math.floor(rows) - 4) : 18;
      const size = imageSize(preview.image, columns, Math.min(255, maxColumns), Math.min(255, maxRows));
      control.navigationActions.set('codex_image_preview_close', () => closeImagePreview($, id));
      return Box({ key: 'codex_image_preview', flexDirection: 'column', gap: 'sm', children: [
        Box({ key: 'codex_image_preview_header', flexDirection: 'row', justifyContent: 'flex-end', children: [Button({ key: 'codex_image_preview_close', role: 'dismiss', label: '×', onPress: () => {} })] }),
        ...(e.surface === 'desktop' ? (preview.image.desktop_preview ? [Markdown({ key: 'codex_image_preview_image', text: `![图片](${preview.image.desktop_preview})` })] : []) : [Image({ key: 'codex_image_preview_image', source: { file: preview.image.path, format: 'png' }, ...size, alt: safe(preview.image.alt || '图片') })]),
        ...(preview.image.file_url ? [Markdown({ key: 'codex_image_preview_original', text: `[打开原图](${preview.image.file_url})` })] : []),
        ...(preview.image.notice ? [Text({ key: 'codex_image_preview_notice', size: 'caption', children: [safe(preview.image.notice)] })] : []),
      ] });
    }
    let view = timelineWindow(page), entries = view.entries;
    const jump = async (registered = false) => {
      if (state.generation !== generation || state.selected !== id || page.tailRequest?.placement === 'jump') return;
      resetTailWindow(page);
      const invalidation = requestTail($, id, 'jump');
      const token = page.tailRequest.token;
      await invalidation;
      // Keep the registered click frame alive even if a window swap suspends
      // the sync Client. Both paths share the same request.
      if (e.surface === 'desktop' && registered) await revealTail($, id, token);
    };
    const navigation = [], composer = [];
    const caption = (key, value) => Text({ key, size: 'caption', dimColor: true, children: [safe(value)] });
    const previewImage = (key, image, foldKey) => {
      const size = imageSize(image, e.props?.bodyColumns), actionKey = `image_action_${key}`;
      control.imageActions.set(actionKey, { image, foldKey });
      const imageNode = e.surface === 'desktop'
        ? Markdown({ key: `image_view_${key}`, text: image.desktop_thumbnail ? `![图片](${image.desktop_thumbnail})` : image.file_url ? `[打开图片](${image.file_url})` : '图片预览暂不可用' })
        : Image({ key: `image_view_${key}`, source: { file: image.path, format: 'png' }, ...size, alt: safe(image.alt || '图片') });
      if (typeof Client !== 'function') return Box({ key: `image_region_${key}`, flexDirection: 'column', children: [imageNode, Button({ key: actionKey, plain: true, label: '查看大图', onPress: () => showImagePreview($, id, { image, foldKey }) })] });
      return Box({ key: `image_region_${key}`, position: 'relative', width: size.columns, ...(e.surface === 'desktop' ? {} : { height: size.rows }), children: [imageNode,
        Box({ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, children: [Client({ key: actionKey, width: size.columns, ...(e.surface === 'desktop' ? { flexGrow: 1 } : { height: size.rows }), module: './image-control.js', props: { rows: size.rows, natural: e.surface === 'desktop' } })] }),
      ] });
    };
    const hint = (key, child, label, width = 18, left = 0, visible = false) => Box({ key, position: 'relative', alignSelf: 'center', children: [child, Box({ position: 'absolute', bottom: 1, left, width, display: visible ? 'flex' : 'none', hover: { display: 'flex' }, children: [Text({ size: 'caption', inverse: true, children: [label] })] })] });
    const iconFor = (key, icon) => e.surface === 'desktop' && typeof Svg === 'function' ? Svg({ key, source: icon.source, alt: icon.alt, width: 14, height: 14, ...(icon.animated ? { isInteractive: true } : {}) }) : caption(key, icon.glyph);
    const agentMark = (key, agentId) => {
      const visual = agentVisual(agentId);
      return e.surface === 'desktop' && typeof Svg === 'function' ? Svg({ key, source: visual.source, alt: visual.alt, width: 16, height: 16 }) : caption(key, agentIcon(agentId));
    };
    const iconButton = (key, { source, label, onPress, action = 'activate', expanded = false, width = 2, height = 1, size = 12, align = 'center' }) => {
      control.iconActions.set(key, { action, expanded, onPress });
      return Box({ key: `icon_region_${key}`, position: 'relative', width, height, flexShrink: 0, hover: { backgroundColor: 'rgba(128,128,128,0.12)' }, children: [
        Box({ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, flexDirection: 'row', alignItems: 'center', justifyContent: align, children: [Svg({ key: `icon_${key}`, source, alt: label, width: size, height: size })] }),
        Box({ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, children: [Client({ key, module: './icon-control.js', width, height, props: { expanded, action, rows: height } })] }),
      ] });
    };
    const copyStatus = key => page.copyFeedback?.key === key && page.copyFeedback.generation === state.generation ? page.copyFeedback : null;
    const copyNotice = (key, feedbackKey, label) => {
      const feedback = copyStatus(feedbackKey);
      if (feedback?.phase === 'file') return Markdown({ key, text: `[${label}](<${feedback.fileUrl}>)` });
      if (feedback?.phase === 'failed') return caption(key, feedback.text);
    };
    const copyButton = (key, feedbackKey, label, onPress, { alignTooltipRight = false } = {}) => {
      const feedback = copyStatus(feedbackKey);
      const status = copyLabels[feedback?.phase];
      const name = status || label;
      const press = event => { if (state.generation === generation) onPress(event); };
      const labelPadding = Math.max(label.length, copyLabelWidth) - name.length;
      if (e.surface !== 'desktop' || typeof Svg !== 'function') return budget.reserveChars(Button({ key, plain: true, label: name, onPress: press }), labelPadding);
      const source = copyIcons[feedback?.phase] || copyIcon;
      const width = 3, tooltipWidth = 18;
      const control = nativeGraphicButton({ Box, Button: copyTarget }, { key, label: name, onPress: press, width, children: [
        Svg({ key: `${key}_icon`, source, alt: name, width: 15, height: 15 }),
      ] });
      // Feedback paints over the same control. Budget for the largest icon and
      // label from the first frame so copy cannot change the transcript window.
      return budget.reserveChars(hint(`${key}_hint`, control, name, tooltipWidth, alignTooltipRight ? width - tooltipWidth : 0, !!status), 3 * labelPadding, 3 * labelPadding + copyIconSize - source.length);
    };
    // A single tool row repeats its agent/turn/item identity in its wrapper,
    // label, icon and hit targets. Intern long native keys across adjacent
    // paints only. Never recycle an alias for a different action. The data,
    // fold state and reading anchors continue to use the original IDs.
    const previousKeys = control.timelineKeys, timelineKeys = control.timelineKeys = new Map();
    const timelineKey = key => {
      if (key.length <= 64) return key;
      const alias = timelineKeys.get(key) ?? previousKeys?.get(key) ?? `~${(++timelineKeySequence).toString(36)}`;
      timelineKeys.set(key, alias);
      return alias;
    };
    const disclosure = (key, label, onPress, entry, integration = false, expanded) => {
      const activate = entry && entry.type !== 'turnSummary' ? (...args) => {
        if (e.surface === 'desktop') {
          // Plain command rows have no chevron but still open a disclosure.
          const closing = expanded ?? state.folds.has(`${id}:${entryKey(entry)}`);
          return placeDisclosure($, id, page, { key, entry, generation, geometry: e.props?.scroll, closing }, () => onPress(...args));
        }
        page.scrollGeneration++; page.readingAnchor = null; page.historyApproach = 0; page.boundary = null;
        if (!page.followTail) holdWindow(page); page.windowAnchor = entryKey(entry);
        // Request the reading anchor without blocking the visible disclosure.
        if (!page.scroller?.pending) scrollPane($, { to: { key }, block: 'nearest' }).catch(() => {});
        return onPress(...args);
      } : onPress;
      const vector = typeof expanded === 'boolean' && e.surface === 'desktop' && typeof Svg === 'function' && typeof Client === 'function';
      if (entry?.type === 'turnSummary' && e.surface === 'desktop') {
        return nativeGraphicButton({ Box, Button: copyTarget }, { key, label, onPress: activate, gap: 0, dimColor: true, children: [
          Text({ key: `label_${key}`, dimColor: true, children: [label] }),
          typeof Svg === 'function' ? Svg({ key: `icon_${key}`, source: disclosureIcon(expanded), alt: expanded ? '收起过程' : '展开过程', width: 12, height: 12 })
            : caption(`icon_${key}`, expanded ? '⌄' : '›'),
        ] });
      }
      if (entry && e.surface === 'desktop' && typeof Client === 'function') control.navigationActions.set(key, activate);
      const button = Button({ key, plain: true, dimColor: true, label: `${label}${typeof expanded === 'boolean' && !vector ? ` ${expanded ? '⌄' : '›'}` : ''}`, onPress: activate });
      const children = [button];
      if (vector) {
        const hitKey = `chevron_${key}`;
        children.push(iconButton(hitKey, { source: disclosureIcon(expanded), label: expanded ? '收起' : '展开', onPress: activate, action: 'toggle', expanded, width: 1.5, align: 'flex-start' }));
      }
      const title = vector ? Box({ key: `title_${key}`, flexDirection: 'row', alignItems: 'center', gap: 0, minWidth: 0, children }) : button;
      if (entry?.type === 'turnSummary') return title;
      return entry ? Box({ key: `row_${key}`, flexDirection: 'row', alignItems: 'center', gap: 'xs', children: [iconFor(`icon_${key}`, activityIcon(entry, integration)), title] }) : button;
    };
    const sourceCode = (key, source) => {
      const value = safe(source);
      let language = 'text';
      if (/^\s*[\[{]/.test(value)) { try { JSON.parse(value); language = 'json'; } catch { /* Opaque tool text stays plain text. */ } }
      return typeof Code === 'function' ? Code({ key, source: value, language, format: 'source', wrap: 'wrap' }) : Text({ key, mono: true, size: 'caption', children: [value] });
    };
    const stopStatus = selected?.user_control_status;
    // Keep handler identity stable across activity updates. Typing updates the
    // draft without invalidating the pane or the host conversation.
    control.actions ??= {
      stop: () => stopAgent($, id), attach: () => chooseAttachments($, id), paste: () => chooseAttachments($, id, 'clipboard'),
      input: (value) => { const wasEmpty = !control.draft.trim(); control.draft = value; if (wasEmpty !== !value.trim()) return invalidate($); },
      submit: (value) => {
        control.draft = value;
        return sendAgent($, id);
      },
      activate: () => {
        const agent = state.agents.find((item) => idOf(item) === id);
        if (control.stopping || agent?.user_control_status === 'stopping') return;
        if (!control.draft.trim() && !control.attachments.length && interruptible(agent)) return stopAgent($, id);
        return sendAgent($, id);
      },
    };
    const canStop = interruptible(selected);
    const friendlyModel = displayLabel(selected?.model, 256).replace(/^gpt-([\d.]+)-(.+)$/, (_all, version, name) => `GPT-${version} ${name.split('-').filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(' ')}`);
    const rawEffort = displayLabel(selected?.reasoning_effort, 64);
    const effort = rawEffort ? rawEffort[0].toUpperCase() + rawEffort.slice(1) : '';
    const model = [friendlyModel, effort].filter(Boolean).join(' · ');
    const backToDirectory = () => openDirectory($);
    control.navigationActions.set('codex_back_directory', backToDirectory);
    navigation.push(Button({ key: 'codex_back_directory', plain: true, label: '‹ 代理列表', onPress: backToDirectory }));
    navigation.push(Box({ key: `codex_title_row_${id}`, flexDirection: 'row', alignItems: 'center', gap: 'xs', children: [agentMark(`codex_title_icon_${id}`, id), Text({ key: `codex_title_${id}`, size: 'body', weight: 'semibold', children: [safe(agentDisplayName(selected.name || 'Codex'))] })] }));
    const sourceLabel = ({ new: '新建', claude: '继承 Claude', codex: 'Codex 历史', unknown: '来源未记录' })[selected.context_source];
    if (sourceLabel) navigation.push(caption(`codex_origin_${id}`, sourceLabel));
    let hasEarlier = view.start > 0 || !!page.cursor;
    const jumpControl = suffix => {
      const key = `codex_jump_${id}_${suffix}`;
      if (e.surface === 'desktop' && typeof Svg === 'function' && typeof Client === 'function') {
        return hint(`codex_jump_hint_${id}_${suffix}`, iconButton(key, { source: jumpIcon, label: '回到最新消息', size: 28, width: 4, height: 2, onPress: () => jump(true) }), '回到最新消息', 18, -7);
      }
      if (e.surface === 'desktop') control.navigationActions.set(key, () => jump(true));
      return Button({ key, plain: true, label: '↓ 最新消息', onPress: () => jump() });
    };
    // The host owns scrolling. History controls stay in the transcript; the
    // single jump control is positioned by the cheap frame wrapper below.
    const historyBusy = page.historyLoading || page.navigating || page.navigationRequest;
    const historySpinner = e.surface === 'desktop' && typeof Svg === 'function'
      ? Svg({ key: `codex_history_spinner_${id}`, source: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="none" stroke="#888" stroke-opacity=".25" stroke-width="1.5"/><path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="#888" stroke-width="1.5"><animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur=".8s" repeatCount="indefinite"/></path></svg>', alt: '正在加载历史消息', width: 14, height: 14, isInteractive: true })
      : caption(`codex_history_loading_label_${id}`, '…');
    navigation.push(Box({ key: `codex_history_bar_${id}`, height: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', children: [
      Box({ flexDirection: 'row', alignItems: 'center', gap: 'xs', children: [
        Box({ position: 'absolute', top: 0, left: 0, width: 1, height: 0, overflow: 'hidden', children: [Button({ key: historyKey(id, page), plain: true, label: '·', onPress: () => {} })] }),
        Box({ key: `codex_history_loading_${id}`, width: 2, height: 1, children: historyBusy ? [historySpinner] : [] }),
      ] }),
    ] }));
    if (state.error) navigation.push(caption('codex_open_error', state.error));
    if (state.error || page.liveError || page.historyError) {
      if (page.liveError) navigation.push(caption('codex_update_error', page.liveError));
      if (page.historyError) navigation.push(caption('codex_history_error', page.historyError));
      navigation.push(disclosure('codex_retry_conversation', '重新读取', async () => { if (state.error) return openAgent($, id); if (page.cursor && page.historyError) return history($, id); page.historyChecked = false; await poll($); }));
    }
    const fileBuffer = (key, children) => Box({ key: `file_buffer_${key}`, flexDirection: 'column', gap: 0, minWidth: 0, children });
    const markerGroup = (start, key, children) => Box({ key: `activity_read_anchor_${id}:${start}`, position: 'relative', flexDirection: 'column', minWidth: 0, children: [
      Box({ position: 'absolute', top: 0, left: 0, width: 1, height: 0, overflow: 'hidden', children: [Button({ key, plain: true, label: '·', onPress: () => {} })] }), ...children,
    ] });
    const measureBodies = e.surface === 'desktop' && Number.isFinite((page.scrollGeometry ?? e.props?.scroll)?.bodyRows);
    const bodyAnchor = key => compactKey(`codex_body_start_${key}`, 200);
    const bodyContent = (key, node, truncated) => {
      if (!measureBodies || !truncated) return node;
      const anchor = bodyAnchor(key), placement = page.disclosurePlacement;
      return markerGroup(key, (placement?.key === anchor && placement.marker) || anchor, [node]);
    };
    const bodyToggle = (buttonKey, key, label, entry, collapsing, change) => {
      if (!measureBodies) return disclosure(buttonKey, label, async () => {
        const pending = change();
        await invalidate($);
        return pending;
      });
      // The control moves to the end of the expanded text. Measure the original
      // passage instead so opening it never asks the host to reveal its new end.
      const activate = () => placeDisclosure($, id, page, {
        key: bodyAnchor(key), entry, generation, geometry: e.props?.scroll, keepHeight: collapsing, inline: true,
      }, () => { void change(); });
      control.navigationActions.set(buttonKey, activate);
      return disclosure(buttonKey, label, activate);
    };
    const groupCost = (node, notice) => {
      const cost = budget.cost(node);
      const extra = budget.cost(notice);
      // The reading marker wraps its group. Either prefix observer can wrap
      // another group once, since the timeline prefix excludes the anchor file.
      return { depth: cost.depth + 1,
        nodes: cost.nodes - Math.min(extra.nodes, copyNoticeAllowance.nodes),
        chars: cost.chars - Math.min(extra.chars, copyNoticeAllowance.chars),
        wireChars: cost.wireChars - Math.min(extra.wireChars, copyNoticeAllowance.wireChars) };
    };
    const renderGroup = record => {
      const group = record.group;
      const first = group.items[0], groupKey = `${id}:${entryKey(first)}:group`, folded = !state.folds.has(groupKey);
      const groupRows = [], rowGap = e.surface === 'desktop' ? 0.7 : 'sm';
      let notice;
      const addCopyNotice = (children, key, feedbackKey, label) => {
        const feedback = copyNotice(key, feedbackKey, label);
        if (feedback) { notice = feedback; children.push(feedback); }
      };
      const groupBox = (children) => {
        const key = entryKey(first), props = { key: `activity_group_${timelineKey(`${id}:${key}`)}`, flexDirection: 'column', rowGap, minWidth: 0 };
        const groupTree = Box({ ...props, children });
        // Leave room for both neighbours. A single nearly-full tree otherwise
        // rejects every prepend/append and traps navigation on the same item.
        const paginate = (limit = pageGroupLimit) => {
          if (budget.fits(groupTree, limit)) return groupTree;
          const parts = budget.pages(groupTree, limit);
          page.contentPages ??= new Map();
          const current = Math.max(0, Math.min(page.contentPages.get(key) ?? 0, parts.length - 1));
          const turn = value => { page.contentPages.set(key, value); return invalidate($); };
          return Box({ ...props, key: `activity_paged_${id}:${key}`, children: [parts[current], Box({ key: `content_pages_${id}:${key}`, flexDirection: 'row', gap: 'sm', children: [
            ...(current > 0 ? [Button({ key: `content_prev_${id}:${key}`, plain: true, label: '上一页内容', onPress: () => turn(current - 1) })] : []),
            caption(`content_page_${id}:${key}`, `内容 ${current + 1} / ${parts.length}`),
            ...(current + 1 < parts.length ? [Button({ key: `content_next_${id}:${key}`, plain: true, label: '下一页内容', onPress: () => turn(current + 1) })] : []),
          ] })] });
        };
        const node = paginate();
        // Adjacent file chunks share one wrapper in the final tree. Counting
        // it with each chunk keeps the planner safe even for scattered files.
        const cost = groupCost(first.fileView?.kind === 'chunk' ? fileBuffer(first.fileView.key, [node]) : node, node === groupTree ? notice : undefined);
        return { node, cost, ...(first.fileView ? {} : { paginate }) };
      };
      if (first.type === 'turnProcessPending') {
        const key = `turn_process_page_${id}:${entryKey(first)}`;
        if (!first.error) return groupBox([caption(key, '正在读取过程…')]);
        return groupBox([caption(key + '_error', first.error), disclosure(key, '重新读取这段过程', () => loadProcessPage($, id, first), first)]);
      }
      if (group.items.length > 1 || group.integration) {
        const groupLabel = group.integration ? `已使用 ${safe(group.integration)} 集成` : group.type === 'webSearch' ? '搜索' : safe(description(first)).slice(0, 120);
        groupRows.push(disclosure(`group_${timelineKey(groupKey)}`, `${groupLabel}${!group.integration ? ` (${group.items.length})` : ''}`, () => { toggle(groupKey); return invalidate($); }, first, Boolean(group.integration), !folded));
        if (folded) return groupBox(groupRows);
      }
      const itemRows = [];
      for (const entry of group.items) {
        if (entry.type === 'turnSummary') {
          const key = `turn_process_${id}:${entry.turn_id}`, label = durationLabel(entry.duration_ms, entry.status);
          if (!entry.hasProcess) {
            if (Number.isFinite(entry.duration_ms)) itemRows.push(caption(key, label));
          } else {
            const activate = () => toggleTurnProcess($, id, page, key, entry, generation, e.props?.scroll);
            control.navigationActions.set(key, activate);
            itemRows.push(disclosure(key, label, activate, entry, false, entry.open));
          }
          continue;
        }
        if (['collabAgentToolCall', 'collabToolCall', 'subAgentActivity'].includes(entry.type) && !entry.communication) {
          const d = entry.data || {}, target = d.agentThreadId || d.agent_id || d.agentId || d.agents?.[0]?.id || d.receiverThreadIds?.[0] || d.name || d.names?.[0] || entry.id;
          const waiting = d.tool === 'wait';
          itemRows.push(Box({ key: `activity_${id}:${entryKey(entry)}`, flexDirection: 'row', alignItems: 'center', gap: 'xs', children: [waiting ? iconFor(`wait_icon_${id}:${entryKey(entry)}`, activityIcon(entry)) : agentMark(`agent_icon_${id}:${entryKey(entry)}`, target), caption(`activity_label_${id}:${entryKey(entry)}`, description(entry))] }));
          continue;
        }
        if (entry.type === 'contextCompaction') { itemRows.push(Box({ key: `activity_${id}:${entryKey(entry)}`, flexDirection: 'row', alignItems: 'center', gap: 'xs', children: [iconFor(`icon_${id}:${entryKey(entry)}`, activityIcon(entry)), caption(`activity_label_${id}:${entryKey(entry)}`, description(entry))] })); continue; }
        const key = `${id}:${entryKey(entry)}`, expanded = state.folds.has(key);
        if (['agentMessage', 'userMessage', 'parentMessage', 'directUserMessage', 'plan'].includes(entry.type)) {
          const view = 'message', cacheKey = detailKey(entry, undefined, view), bodyKey = `${key}:body`, bodyOpen = state.folds.has(bodyKey);
          const loaded = detailFor(page, entry, undefined, view), local = String(entry.id).startsWith('action:');
          const rawBody = body(entry), truncated = Boolean(entry.message?.truncated || entry.deferred || (entry.preview?.length ?? 0) >= 4096 || (local && rawBody.length > 4096));
          const message = [];
          if (['userMessage', 'parentMessage', 'directUserMessage'].includes(entry.type)) message.push(caption(`author_${key}`, description(entry)));
          const incoming = ['userMessage', 'parentMessage', 'directUserMessage'].includes(entry.type);
          const shown = bodyOpen && loaded && !loaded.error ? loaded : null;
          const text = safe(shown?.text ?? (local && truncated && !bodyOpen ? rawBody.slice(0, 4096) : rawBody));
          message.push(bodyContent(key, shown?.external ? Text({ key: `message_${key}`, size: 'body', children: [text] }) : Markdown({ key: `message_${key}`, text: normalizeMessageMarkdown(text, { nativeMath: e.surface === 'desktop' }) }), truncated));
          if (entry.type === 'agentMessage' && entry.message?.is_final) {
            const copy = (press = {}) => copyMessage($, id, entry, press.surface ?? e.surface);
            const action = copyButton(`message_copy_${key}`, entryKey(entry), '复制回复', copy);
            const time = finalTimestamp(entry.completed_at_ms ?? page.turns?.get(entry.turn_id)?.completed_at_ms, now);
            message.push(Box({ key: `message_actions_${key}`, flexDirection: 'row', alignItems: 'center', gap: 'xs', justifyContent: 'flex-start',
              children: [action, ...(time ? [caption(`message_time_${key}`, time)] : [])] }));
            addCopyNotice(message, `message_copy_error_${key}`, entryKey(entry), '打开完整回复');
          }
          const attachments = Array.isArray(entry.data?.attachments) ? entry.data.attachments : Array.isArray(entry.data?.content) ? entry.data.content.filter((part) => ['localImage', 'mention'].includes(part?.type)) : [];
          if (attachments.length) message.push(Box({ key: `attachments_${key}`, flexDirection: 'row', flexWrap: 'wrap', gap: 'sm', children: attachments.map((part, index) => {
            const path = part?.path, name = part?.name || (typeof path === 'string' ? path.split(/[\\/]/).at(-1) : '') || '文件';
            return Box({ key: `sent_attachment_${key}_${index}`, flexDirection: 'column', children: [...(typeof Image === 'function' && typeof path === 'string' && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path) && /\.png$/i.test(path) ? [Image({ key: `sent_image_${key}_${index}`, source: { file: path, format: 'png' }, columns: 12, rows: 5, alt: safe(name) })] : []), caption(`sent_name_${key}_${index}`, `附件：${safe(attachmentName(name, index))}`)] });
          }) }));
          if (bodyOpen && loaded?.error) message.push(caption(`message_error_${key}`, loaded.text));
          if (bodyOpen && shown?.external) message.push(Markdown({ key: `message_link_${key}`, text: `[打开完整正文](${shown.file_url})` }));
          const bodyActive = bodyOpen && (local || Boolean(loaded) || page.detailRequests.has(cacheKey));
          if (truncated) message.push(bodyToggle(`item_${key}`, key, bodyActive && !loaded?.error ? '收起' : loaded?.error && bodyOpen ? '重试读取正文' : '展开全文', entry, bodyActive, () => {
            if (bodyActive && !loaded?.error) { state.folds.delete(bodyKey); page.detailRequests.delete(cacheKey); return; }
            state.folds.add(bodyKey);
            if (local || (loaded && !loaded.error)) return;
            return expandBody($, id, entry, view, bodyKey);
          }));
          const content = Box({ key: `message_content_${key}`, flexDirection: 'column', gap: 'sm', ...(incoming ? { flexShrink: 1, minWidth: 0, borderStyle: 'round', borderDimColor: true, padding: 1, ...(e.surface === 'desktop' ? { backgroundColor: 'rgba(128,128,128,0.08)' } : {}) } : { width: '100%', paddingY: e.surface === 'desktop' ? 0.8 : 1 }), children: message });
          const bounded = incoming ? Box({ key: `message_limit_${key}`, width: '85%', minWidth: 0, flexDirection: 'row', justifyContent: 'flex-end', children: [content] }) : content;
          itemRows.push(Box({ key: `message_container_${key}`, flexDirection: 'row', minWidth: 0, justifyContent: incoming ? 'flex-end' : 'flex-start', children: [bounded] }));
          continue;
        }
        if (entry.fileView) {
          const file = entry.fileView, fileKey = file.key, original = file.source;
          const loaded = fileStreamDetail(page, original, file.path);
          if (file.kind === 'header') {
            const open = state.folds.has(fileKey);
            const deferred = original.deferred || original.file_preview?.complete === false;
            const summary = file.summary ?? fileChangeSummary(deferred ? { ...file.change, diff: undefined, content: undefined, unified_diff: undefined } : file.change);
            itemRows.push(disclosure(`file_${timelineKey(fileKey)}`, changeLabel(summary), async () => {
              if (!page.followTail) holdWindow(page);
              toggle(fileKey);
              if (open) page.detailRequests.delete(detailKey(original, file.path));
              refreshTimeline(page);
              await invalidate($);
              if (!open && !loaded?.chunks) await loadFileStream($, id, original, file.path, fileKey);
            }, { ...entry, type: 'fileChange' }, false, open));
          } else if (file.kind === 'chunk') {
            const copy = file.isFirst ? copyButton(`diff_copy_${fileKey}`, `diff:${fileKey}`, '复制差异', (press = {}) => copyFile($, id, original, file.path, fileKey, press.surface ?? e.surface)) : undefined;
            const diff = file.format === 'diff' && Array.isArray(file.rows)
              ? renderDiff({ Box, Text, Button }, { key: `file_diff_${fileKey}:${file.chunkIndex}`, rows: file.rows, source: file.text, framed: false, lineWidth: file.lineWidth, copyControl: copy })
              : null;
            if (diff) itemRows.push(diff);
            else if (file.format !== 'diff') itemRows.push(Box({ key: `file_source_${key}`, flexDirection: 'column', children: [
              ...(copy ? [copy] : []), sourceCode(`file_code_${fileKey}:${file.chunkIndex}`, file.text),
            ] }));
          } else if (file.error) {
            itemRows.push(caption(`file_error_${fileKey}`, file.error));
            itemRows.push(disclosure(`file_retry_${fileKey}`, '重试读取', () => loadFileStream($, id, original, file.path, fileKey)));
          } else {
            itemRows.push(caption(`file_loading_${fileKey}`, '正在读取文件内容…'));
          }
          if ((file.prefetch || file.kind === 'tail') && !loaded?.error && (loaded?.next_offset != null || !loaded?.chunks)) {
            const offset = loaded?.chunks?.length ? loaded.next_offset : 0;
            const token = JSON.stringify([state.generation, fileKey, offset]);
            const controlKey = `file_load_${key}`;
            control.fileActions.set(controlKey, { ...file, token, offset });
            if (typeof Client === 'function') itemRows.push(Box({ position: 'relative', height: 0, children: [Box({ position: 'absolute', top: 0, left: 0, width: 1, height: 1, children: [Client({ key: controlKey, module: './file-stream-control.js', width: 1, height: 1, props: { token } })] })] }));
          }
          if (file.isFirst) addCopyNotice(itemRows, `diff_copy_error_${fileKey}`, `diff:${fileKey}`, '打开完整差异');
          continue;
        }
        const toolStart = itemRows.length;
        if (entry.communication && typeof entry.communication.text === 'string') {
          const view = 'communication', cacheKey = detailKey(entry, undefined, view);
          const bodyKey = `${key}:body`, bodyOpen = state.folds.has(bodyKey);
          itemRows.push(disclosure(`item_${timelineKey(key)}`, safe(description(entry)).slice(0, 120), async () => {
            toggle(key);
            if (expanded) { page.detailRequests.delete(cacheKey); state.folds.delete(bodyKey); }
            await invalidate($);
          }, entry, false, expanded));
          if (expanded) {
            const loaded = detailFor(page, entry, undefined, view), shown = bodyOpen && loaded && !loaded.error ? loaded : null;
            const text = safe(shown?.text ?? entry.communication.text);
            const contents = [bodyContent(key, shown?.external ? Text({ key: `communication_${key}`, size: 'body', children: [text] }) : Markdown({ key: `communication_${key}`, text: normalizeMessageMarkdown(text, { nativeMath: e.surface === 'desktop' }) }), entry.communication.truncated)];
            const failure = communicationFailure(entry);
            if (failure) contents.push(caption(`communication_failure_${key}`, `发送异常：${failure}`));
            if (bodyOpen && loaded?.error) contents.push(caption(`communication_error_${key}`, loaded.text));
            const rawKey = `${key}:raw`, sections = toolSections(entry);
            if (sections.length) {
              contents.push(Box({ key: `tool_raw_row_${key}`, flexDirection: 'row', children: [hint(`tool_raw_hover_${key}`, disclosure(`tool_raw_${key}`, '‹/›', () => { toggle(rawKey); return invalidate($); }), state.folds.has(rawKey) ? '收起原始调用' : '显示原始调用', 16)] }));
              if (state.folds.has(rawKey)) sections.forEach((section, index) => contents.push(...(section.compact ? [caption(`tool_status_${key}:${index}`, section.source)] : [caption(`tool_label_${key}:${index}`, section.label), sourceCode(`tool_raw_source_${key}:${index}`, section.source)])));
            }
            itemRows.push(Box({ key: `tool_content_${key}`, flexDirection: 'column', rowGap: e.surface === 'desktop' ? 0.7 : 'sm', paddingX: 1, children: contents }));
            const bodyActive = bodyOpen && (Boolean(loaded) || page.detailRequests.has(cacheKey));
            if (entry.communication.truncated) itemRows.push(bodyToggle(`communication_detail_${key}`, key, bodyActive && !loaded?.error ? '收起' : bodyOpen && loaded?.error ? '重试读取正文' : '展开全文', entry, bodyActive, () => {
              if (bodyActive && !loaded?.error) { state.folds.delete(bodyKey); page.detailRequests.delete(cacheKey); return; }
              state.folds.add(bodyKey);
              if (loaded && !loaded.error) return;
              return expandBody($, id, entry, view, bodyKey);
            }));
            if (shown?.external) {
              itemRows.push(Markdown({ key: `communication_link_${key}`, text: `[打开完整正文](${shown.file_url})` }));
            }
          }
          itemRows.push(Box({ key: `tool_entry_${key}`, flexDirection: 'column', rowGap: e.surface === 'desktop' ? 0.5 : 'sm', children: itemRows.splice(toolStart) }));
          continue;
        }
        itemRows.push(disclosure(`item_${timelineKey(key)}`, safe(description(entry)).slice(0, 120), async () => {
          toggle(key); if (expanded) { page.detailRequests.delete(detailKey(entry)); page.detailRequests.delete(detailKey(entry, undefined, 'media')); }
          if (!expanded && (entry.media?.has_images || entry.media?.omitted || (entry.deferred && ['mcpToolCall', 'dynamicToolCall', 'functionCallOutput'].includes(entry.type))) && !detailFor(page, entry, undefined, 'media')) loadMedia($, id, entry, key);
          if (!expanded && entry.deferred && outputTypes.has(entry.type) && !detailFor(page, entry)) return detail($, id, entry, 0, key, undefined, true);
          await invalidate($);
        }, entry));
        if (expanded) {
          const loaded = detailFor(page, entry), loading = page.detailRequests.has(detailKey(entry));
          const sections = toolSections(entry);
          const mediaState = detailFor(page, entry, undefined, 'media'), mediaLoading = page.detailRequests.has(detailKey(entry, undefined, 'media'));
          const hasMedia = entry.media?.has_images || mediaState?.images?.length;
          const output = loaded && !loaded.error ? [{ label: '输出', source: loaded.text }] : sections.filter((section) => ['输出', '错误'].includes(section.label));
          const raw = sections.filter((section) => !['输出', '错误'].includes(section.label));
          const contents = loaded?.error ? [caption(`tool_error_${key}`, loaded.text)] : output.filter((section) => section.source).map((section, index) => sourceCode(`tool_source_${key}:${index}`, section.source));
          if (!contents.length && !loading && !hasMedia && !mediaLoading) contents.push(sections.length || loaded ? caption(`tool_empty_${key}`, '暂无输出') : sourceCode(`tool_source_${key}`, body(entry)));
          if (raw.length) {
            const rawKey = `${key}:raw`;
            const rawToggle = Box({ key: `tool_raw_row_${key}`, flexDirection: 'row', children: [hint(`tool_raw_hover_${key}`, disclosure(`tool_raw_${key}`, '‹/›', () => { toggle(rawKey); return invalidate($); }), state.folds.has(rawKey) ? '收起原始调用' : '显示原始调用', 16)] });
            contents.splice(0, contents.length, Box({ key: `tool_output_${key}`, flexDirection: 'column', gap: 0, children: [...contents, rawToggle] }));
            if (state.folds.has(rawKey)) raw.forEach((section, index) => contents.push(...(section.compact ? [caption(`tool_status_${key}:${index}`, section.source)] : [caption(`tool_label_${key}:${index}`, section.label), sourceCode(`tool_raw_source_${key}:${index}`, section.source)])));
          }
          itemRows.push(Box({ key: `tool_content_${key}`, flexDirection: 'column', rowGap: e.surface === 'desktop' ? 0.7 : 'sm', paddingX: 1, children: contents }));
          if (entry.media?.has_images || mediaState?.images?.length || mediaState?.error || mediaState?.notice) {
            const media = mediaState;
            const images = (media?.images || []).map(img => {
              const children = [];
              if (img.previewable && (e.surface === 'desktop' || typeof Image === 'function') && typeof img.path === 'string' && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(img.path) && /\.png$/i.test(img.path)) children.push(previewImage(`tool_media_${key}_${img.index}`, img, key));
              else if (img.file_url) children.push(Markdown({ key: `tool_media_link_${key}_${img.index}`, text: `[${safe(img.notice || '打开图片')}](${img.file_url})` }));
              else if (img.notice) children.push(caption(`tool_media_notice_${key}_${img.index}`, safe(img.notice)));
              if (img.previewable && img.notice) children.push(caption(`tool_media_notice_${key}_${img.index}`, safe(img.notice)));
              return Box({ key: `tool_media_cell_${key}_${img.index}`, flexDirection: 'column', children });
            });
            if (images.length) itemRows.push(Box({ key: `tool_media_gallery_${key}`, flexDirection: 'row', flexWrap: 'wrap', gap: 'xs', children: images }));
            if (media?.notice) itemRows.push(caption(`tool_media_scan_notice_${key}`, media.notice));
            if (!mediaLoading && media?.offset > 0) itemRows.push(disclosure(`tool_media_prev_${key}`, '上一页图片', () => loadMedia($, id, entry, key, Math.max(0, media.offset - 8))));
            if (!mediaLoading && (media?.error || media?.next_offset != null)) itemRows.push(disclosure(`tool_media_more_${key}`, media.error ? '重试读取图片' : '更多图片', () => loadMedia($, id, entry, key, media.error ? media.retryOffset : media.next_offset)));
          }
          const imagePath = entry.data?.path || entry.data?.savedPath || entry.data?.saved_path;
          const localImage = typeof imagePath === 'string' && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(imagePath);
          if (['imageView', 'imageGeneration'].includes(entry.type) && localImage && !entry.media?.has_images) {
            if (typeof Image === 'function' && /\.png$/i.test(imagePath)) itemRows.push(previewImage(`legacy_${key}`, { ...entry.data, path: imagePath, alt: `图片：${imagePath}` }, key));
            itemRows.push(copyButton(`copy_${key}`, `image:${key}`, '复制图片路径', (press = {}) => copyWithFeedback($, id, `image:${key}`, press.surface ?? e.surface, imagePath)));
            addCopyNotice(itemRows, `image_copy_error_${key}`, `image:${key}`);
          }
          if (loaded?.offset > 0) itemRows.push(disclosure(`detail_prev_${key}`, '上一页输出', () => detail($, id, entry, Math.max(0, loaded.offset - 16000))));
          const truncated = entry.deferred || (entry.preview?.length ?? 0) >= 4096 || entry.preview?.includes('[truncated]') || JSON.stringify(entry.data || {}).includes('[truncated]');
          if (!String(entry.id).startsWith('action:') && !loading && ((!loaded && truncated) || loaded?.error || loaded?.next_offset != null)) itemRows.push(disclosure(`detail_${key}`, loaded?.error ? '重试' : loaded ? '更多输出' : '获取更多', () => detail($, id, entry, loaded?.error ? loaded.offset : loaded?.next_offset ?? 0)));
        }
        itemRows.push(Box({ key: `tool_entry_${key}`, flexDirection: 'column', rowGap: e.surface === 'desktop' ? 0.5 : 'sm', children: itemRows.splice(toolStart) }));
      }
      if (group.integration) {
        // Native Box dimensions use cells or percentages, not CSS unit strings.
        const line = e.surface === 'desktop' ? Box({ key: `integration_line_${groupKey}`, position: 'absolute', top: 0, bottom: 0, left: 0, width: 0.125, backgroundColor: 'rgba(128,128,128,0.18)', children: [] }) : null;
        groupRows.push(Box({ key: `integration_${groupKey}`, position: 'relative', flexDirection: 'column', rowGap, paddingLeft: 1, children: [...(line ? [line] : []), ...itemRows] }));
      } else groupRows.push(...itemRows);
      return groupBox(groupRows);
    };
    if (control.attachments.length) composer.push(Box({ key: `codex_attachments_${id}`, flexDirection: 'row', flexWrap: 'wrap', gap: 'sm', children: control.attachments.map((path, index) => Box({ key: `attachment_hover_${id}_${index}`, position: 'relative', flexDirection: 'column', children: [
      ...(typeof Image === 'function' && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path) && /\.png$/i.test(path) ? [Image({ key: `attachment_image_${id}_${index}`, source: { file: path, format: 'png' }, columns: 12, rows: 5, alt: safe(attachmentName(path, index)) })] : []),
      disclosure(`attachment_${id}_${index}`, `${safe(attachmentName(path, index))} ×`, () => { control.attachments = control.attachments.filter((_, i) => i !== index); control.attachmentVersion++; return invalidate($); }), Box({ position: 'absolute', top: -2, left: 0, width: 40, display: 'none', hover: { display: 'flex' }, children: [Text({ size: 'caption', inverse: true, children: [safe(displayLabel(path.split(/[\\/]/).at(-1) || path))] })] })] })) }));
    if (control.pathEntry) composer.push(Input({ key: `attachment_path_${id}_${control.attachmentVersion}`, label: '文件路径', placeholder: '输入文件的绝对路径', submitLabel: '添加', onSubmit: (path) => { addAttachments(control, [path]); control.pathEntry = false; return invalidate($); } }));
    if (control.attachmentNotice) composer.push(caption(`codex_attachment_notice_${id}`, control.attachmentNotice));
    const choice = deliveryChoice(selected, control);
    const choiceKey = `codex_delivery_choice_${id}`;
    const choiceLabel = `${choice.checked ? '☑' : '☐'} 最终回复`;
    let choiceControl;
    if (choice.locked || control.sending) choiceControl = caption(choiceKey, choiceLabel);
    else {
      const toggle = () => {
        if (control.sending || state.selected !== id || state.generation !== generation) return;
        const agent = state.agents.find(item => idOf(item) === id);
        if (!agent) return;
        const current = deliveryChoice(agent, control);
        if (current.locked || current.scope !== choice.scope || current.checked !== choice.checked) return;
        control.reportDraft = { scope: choice.scope, checked: !choice.checked };
        return invalidate($);
      };
      control.navigationActions.set(choiceKey, toggle);
      choiceControl = Button({ key: choiceKey, plain: true, label: choiceLabel, onPress: toggle });
    }
    const threadCopyKey = `codex_copy_thread_id_${id}`;
    const threadId = selected.thread_id;
    const canCopyThread = typeof threadId === 'string' && threadId.trim();
    composer.push(Box({ key: `codex_delivery_row_${id}`, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 'sm', children: [
      hint(`${choiceKey}_hint`, choiceControl, '将本轮最终回复发给 Claude', 28),
      ...(canCopyThread ? [copyButton(threadCopyKey, threadCopyKey, '复制线程 ID', (press = {}) => {
        if (state.agents.find(agent => idOf(agent) === id)?.thread_id === threadId) {
          copyWithFeedback($, id, threadCopyKey, press.surface ?? e.surface, threadId);
        }
      }, { alignTooltipRight: true })] : []),
    ] }));
    composer.push(Box({ key: `codex_input_${id}`, flexDirection: 'column', width: '100%', alignItems: 'stretch', children: [Input({ key: `codex_message_${id}_${control.inputVersion}`, placeholder: '给代理发送消息', value: control.draft, rows: 3, ...(e.surface === 'desktop' ? {} : { submitLabel: '发送' }), onInput: control.actions.input, onSubmit: control.actions.submit })] }));
    const permission = ({ 'full-access': '完全访问', 'auto-review': '自动审查', ask: '需要批准' })[selected?.permissions_mode];
    const used = selected?.context_used_tokens, limit = selected?.context_limit_tokens;
    const context = contextIndicator(used, limit);
    const paste = hint(`codex_paste_hover_${id}`, Button({ key: `codex_paste_${id}`, plain: true, dimColor: true, label: '📎︎', onPress: control.actions.paste }), '粘贴图片或文件');
    const attach = hint(`codex_attach_hover_${id}`, Button({ key: `codex_attach_${id}`, plain: true, dimColor: true, label: control.picking ? '…' : '+', onPress: control.actions.attach }), '添加文件', 12);
    control.navigationActions.set('codex_back_directory_footer', backToDirectory);
    const left = [Button({ key: 'codex_back_directory_footer', plain: true, dimColor: true, label: '‹ 列表', onPress: backToDirectory }), Box({ key: `codex_attachment_actions_${id}`, flexDirection: 'row', alignItems: 'center', gap: 0, children: [attach, paste] }), ...(permission ? [caption(`codex_permissions_${id}`, permission)] : [])];
    const stopping = canStop && !control.draft.trim() && !control.attachments.length;
    const disabled = control.stopping || stopStatus === 'stopping' || (!stopping && (control.sending || (!control.draft.trim() && !control.attachments.length)));
    const action = e.surface === 'desktop' && typeof Client === 'function' ? Client({ key: `codex_action_${id}`, module: './action-control.js', width: 3, height: 2, props: { mode: stopping ? 'stop' : 'send', disabled, label: stopStatus === 'stopping' ? '正在停止' : stopping ? '停止' : '发送' } }) : Button({ key: `codex_action_${id}`, plain: true, label: control.sending || control.stopping || stopStatus === 'stopping' ? '…' : stopping ? '■' : '↑', onPress: control.actions.activate });
    const metadata = [...(context ? [e.surface === 'desktop' && typeof Svg === 'function' ? hint(`codex_context_hover_${id}`, Svg({ key: `codex_context_${id}`, source: context.source, alt: context.alt, width: 16, height: 16 }), context.alt, 24, -11) : caption(`codex_context_${id}`, context.glyph)] : []), ...(model ? [caption(`codex_model_${id}`, model)] : [])];
    const right = [Box({ key: `codex_composer_metadata_${id}`, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 'xs', children: metadata }), action];
    composer.push(Box({ key: `codex_composer_footer_${id}`, flexDirection: 'row', flexWrap: 'wrap', gap: 'sm', ...(e.surface === 'desktop' ? { marginTop: 'xs' } : {}), justifyContent: 'space-between', alignItems: 'center', children: [Box({ key: `codex_composer_left_${id}`, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 'xs', children: left }), Box({ key: `codex_composer_right_${id}`, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 'xs', children: right })] }));
    if (control.stopping || stopStatus === 'stopping' || stopStatus === 'stopped') composer.push(caption(`codex_stop_status_${id}`, control.stopping || stopStatus === 'stopping' ? '正在停止…' : '已停止'));
    if (stopStatus === 'unconfirmed') composer.push(caption(`codex_stop_notice_${id}`, '停止状态未确认，工作可能仍在进行。'));
    if (control.sendResult) composer.push(caption(`codex_send_result_${id}`, control.sendResult));
    const bodyRows = e.surface === 'desktop' ? e.props?.scroll?.bodyRows : undefined;
    const fillPane = Number.isFinite(bodyRows) && bodyRows > 0;
    let hasLater = view.start + entries.length < view.total;
    const historyEnd = Box({ key: `codex_history_end_${id}`, height: 1, children: [] });
    const timeline = rows => Box({ key: `codex_timeline_${id}`, flexDirection: 'column', rowGap: e.surface === 'desktop' ? 1 : 'md', minWidth: 0, ...(fillPane ? { flexGrow: 1 } : {}), children: rows });
    const exposure = page.bandExposure;
    const tailRequest = page.tailRequest;
    if (e.surface === 'desktop' && tailRequest &&
        (tailRequest.frame?.timeline !== page.timeline || tailRequest.frame?.layoutRevision !== tailRequest.layoutRevision)) {
      page.tailMarkerToken = tailRequest.frame ? ++navigationSequence : tailRequest.token;
      tailRequest.frame = { token: page.tailMarkerToken, timeline: page.timeline, layoutRevision: tailRequest.layoutRevision };
    }
    const navigationProps = { token: page.navigationRequest?.ready ? page.navigationRequest.token : 0, attempt: page.navigationRequest?.attempt || 0,
      tailToken: tailRequest?.token || 0, tailAttempt: tailRequest?.attempt || 0, tailFrame: tailRequest?.frame?.token || 0,
      exposure: exposure ? `${exposure.token}/${exposure.attempt}` : '' };
    const tailMarker = Box({ position: 'absolute', bottom: 0, left: 0, width: 1, height: 0, overflow: 'hidden', children: [Button({ key: tailKey(id, page.tailMarkerToken), plain: true, label: '·', onPress: () => {} })] });
    const jumpNode = jumpControl('viewport');
    const jumping = e.surface === 'desktop' && page.tailRequest?.placement === 'jump';
    const settling = e.surface === 'desktop' && (page.navigationOwner?.staged || jumping);
    const settlingLabel = jumping ? '正在定位最新消息' : '正在加载历史消息';
    const canWatchSize = e.surface === 'desktop' && typeof Client === 'function';
    const useBands = canWatchSize && fillPane && Number.isFinite(e.props?.bodyColumns) &&
      e.props.bodyColumns > 1 && e.props.bodyColumns !== page.bandGeometryLimit;
    const prefixBox = (scope, gap, rows, key, contentRows) => Box({ key: `codex_prefix_${id}_${scope}`, position: 'relative', flexDirection: 'column', rowGap: gap, minWidth: 0, children: [
      ...rows,
      ...(key ? [Box({ position: 'absolute', left: 0, top: 0, bottom: 0, width: 0, overflow: 'hidden',
        children: [Client({ key: `codex_prefix_size_${id}_${scope}`, module: './history-size.js', width: 1, height: '100%', props: { key, contentRows } })] })] : []),
    ] });
    const overlay = scroll => {
      const offset = Math.max(0, Number.isFinite(scroll?.offset) ? scroll.offset : state.scroll.get(id) || 0);
      const contentRows = scroll?.contentRows ?? page.scrollGeometry?.contentRows;
      const reading = page.upwardRead;
      const aboveEnd = reading?.offset === offset && reading.contentRows === contentRows && reading.bodyRows === bodyRows;
      const aboveBottom = Number.isFinite(contentRows) ? !atPaneBottom(offset, contentRows, bodyRows, e.surface) : page.awayFromBottom;
      const visible = !jumping && (hasLater || aboveEnd || !page.nativeFollowing && aboveBottom);
      return Box({ key: `codex_jump_overlay_${id}`, position: 'absolute', alignSelf: 'center', width: 4, top: Math.max(0, offset + bodyRows - 3), height: 2, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', display: visible ? 'flex' : 'none', children: [jumpNode] });
    };
    const headerNode = Box({ key: 'codex_navigation', flexDirection: 'column', gap: 'sm', children: navigation });
    // Keep the history window stable as the draft consumes its wire allowance.
    const draftReserve = Math.max(0, INPUT_RENDER_LIMIT - control.draft.length);
    const measureProcess = useBands && !page.followTail && !page.adding && (page.openTurns?.size || page.liveBuffer);
    // The native validator accepts three percentage digits per Box. Measure
    // the prefix at 32x so a round trip preserves even a partial cell, and
    // the shorter sections at 128x so accumulated rounding stays subpixel.
    const sizeSensor = (key, props, factors = []) => {
      const scale = factors.reduce((n, factor) => n * factor, 1);
      const height = Math.max(bodyRows, page.scrollGeometry?.contentRows || 0);
      let node = Client({ key, module: './history-size.js', width: 1, height: '100%',
        props: { ...props, ...(scale > 1 ? { scale } : {}), contentRows: Math.min(131072, height * scale) } });
      for (const factor of factors) {
        node = Box({ height: `${factor * 100}%`, flexShrink: 0, width: 0, overflow: 'hidden', flexDirection: 'column', children: [node] });
      }
      return node;
    };
    const laneSensor = (scope, token) => Box({ position: 'absolute', left: 0, top: 0, bottom: 0, width: 0, overflow: 'hidden', children: [
      sizeSensor(`codex_band_size_${id}_${scope}`, { key: token, band: true, upper: scope === 'above' }, scope === 'prefix' ? [4, 8] : []),
    ] });
    if (measureProcess) {
      if (page.processFooter?.columns !== e.props.bodyColumns) page.processFooter = { token: ++navigationSequence, columns: e.props.bodyColumns };
      composer.push(laneSensor('footer', page.processFooter.token));
    } else page.processFooter = null;
    const composerNode = budget.reserveChars(Box({ key: `codex_composer_${id}`, flexDirection: 'column', flexShrink: 0, ...(measureProcess ? { position: 'relative' } : {}), ...(e.surface === 'desktop' ? { gap: 0 } : { gap: 'sm', borderStyle: 'round', borderDimColor: true, padding: 1 }), children: composer }), 0, draftReserve);
    let renderedContent, transferHeight = 0;
    const root = (content, scroll = e.props?.scroll, reserving = false) => {
      renderedContent = content;
      // Keep the message port in the viewport: desktop surfaces may suspend
      // off-screen Client regions. Its empty node never handles pointer input.
      const offset = Math.max(0, Number.isFinite(scroll?.offset) ? scroll.offset : state.scroll.get(id) || 0);
      const extent = !reserving && page.lowerExtent;
      if (extent) extent.offset = offset;
      const endSensor = measureProcess && hasLater && (reserving || extent)
        ? [laneSensor('extent', reserving ? Number.MAX_SAFE_INTEGER : extent.token)] : [];
      const contentRows = scroll?.contentRows ?? page.scrollGeometry?.contentRows;
      const short = Number.isFinite(contentRows) && atPaneBottom(0, contentRows, bodyRows, e.surface);
      const canRequest = !page.navigating && !page.navigationRequest && !page.tailRequest && !page.historyLoading && !page.historyError && !state.restoringPreview && !page.waitingBand && !page.bandExposure;
      const fillDirection = page.shortFillDirection ?? (hasEarlier ? -1 : 1);
      // A resize can put a previously moving reader at a physical endpoint.
      // The host has no further displacement to report there.
      let boundaryDirection = 0;
      if (e.surface === 'desktop' && !page.edgeGesture && (Number.isFinite(scroll?.offset) || page.pendingLowerRead === page.scrollGeneration)) {
        if (page.historyApproach === -1 && hasEarlier && offset === 0) boundaryDirection = -1;
        if (page.historyApproach === 1 && hasLater && (page.pendingLowerRead === page.scrollGeneration ||
            atPaneBottom(offset, contentRows, bodyRows, 'desktop'))) boundaryDirection = 1;
      }
      // Use the measured end only to request a fresh native viewport check.
      // A late size report cannot scroll the pane or force it to follow.
      if (hasLater && nearProcessEnd(page, extent)) boundaryDirection = 1;
      const requestedDirection = boundaryDirection || (short && (fillDirection < 0 ? hasEarlier : hasLater) ? fillDirection : 0);
      const edgeDirection = !canRequest || requestedDirection > 0 && useBands && awaitingProcessLayout(page, view) ? 0 : requestedDirection;
      if (extent && extent.scroll !== page.scrollGeneration) {
        extent.scroll = page.scrollGeneration; extent.retry = 0;
      }
      const edgeToken = !reserving && edgeDirection ? JSON.stringify([state.generation, id, page.scrollGeneration, edgeDirection, view.start, entries.length, view.total, page.historyPage ?? 0, extent?.rows, extent?.retry]) : '';
      if (!reserving) {
        if (extent) extent.request = boundaryDirection === 1 ? edgeToken : null;
        if (boundaryDirection && edgeDirection) page.boundary = { token: edgeToken, offset };
        page.edgeKey = edgeToken;
      }
      const sync = typeof Client === 'function' ? [Box({ key: `codex_sync_region_${id}`, position: 'absolute', top: offset, left: 0, width: 1, height: 1, children: [Client({ key: `codex_navigation_sync_${id}`, module: './navigation-sync.js', width: 1, height: 1, props: reserving ? { token: 0, tailToken: 0, edgeToken: '', edgeDirection: 0 } : { ...navigationProps, edgeToken, edgeDirection } })] })] : [];
      const loadingLayer = settling || reserving && e.surface === 'desktop' ? [Box({ key: `codex_history_settling_${id}`, position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, backgroundColor: 'composerSidebarBackground', children: [
        Box({ key: `codex_history_settling_indicator_${id}`, position: 'absolute', top: offset + 2, left: 0, right: 0, height: 2, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', children: [
          typeof Svg === 'function' ? Svg({ key: `codex_history_settling_spinner_${id}`, source: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="none" stroke="#888" stroke-opacity=".25" stroke-width="1.5"/><path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="#888" stroke-width="1.5"><animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur=".8s" repeatCount="indefinite"/></path></svg>', alt: settlingLabel, width: 18, height: 18, isInteractive: true }) : caption(`codex_history_settling_label_${id}`, settlingLabel),
        ] }),
      ] })] : [];
      const frame = Box({ key: 'codex_conversation', position: 'relative', overflow: 'hidden', flexDirection: 'column', gap: 'lg', ...(e.surface === 'desktop' ? { backgroundColor: 'composerSidebarBackground' } : {}), ...(fillPane ? { minHeight: Math.max(bodyRows, transferHeight, page.layoutFloor || 0, page.disclosurePlacement?.minHeight ?? 0) } : {}), children: [...sync, ...endSensor, tailMarker, headerNode, ...content, ...(hasLater ? [historyEnd] : []), composerNode, ...loadingLayer, ...(fillPane ? [overlay(scroll)] : page.awayFromBottom || hasLater ? [jumpNode] : [])] });
      return frame;
    };
    // Preserve the partitions already on screen. Joining newly prepended tool
    // calls to a retained folded group would change its title, key and height.
    const candidateStart = view.start, candidateEnd = view.start + entries.length;
    const boundaries = new Set([candidateStart, candidateEnd]);
    if (page.adding || !page.followTail) {
      for (const group of page.renderedGroups ?? []) {
        if (group.start > candidateStart && group.start < candidateEnd) boundaries.add(group.start);
        if (group.end > candidateStart && group.end < candidateEnd) boundaries.add(group.end);
      }
      for (const boundary of [page.adding?.start, page.adding?.end]) if (boundary > candidateStart && boundary < candidateEnd) boundaries.add(boundary);
    }
    const cuts = [...boundaries].sort((a, b) => a - b), groups = [];
    const coreEntries = useBands ? Math.floor(RAW_WINDOW_LIMIT * 0.7) : RAW_WINDOW_LIMIT;
    for (let index = 0; index + 1 < cuts.length; index++) {
      let start = cuts[index];
      for (const group of groupEntries(entries.slice(start - candidateStart, cuts[index + 1] - candidateStart))) {
        // A shift needs both the retained group and its immediate neighbour.
        const groupLimit = useBands ? Math.floor(coreEntries / 2) : RAW_WINDOW_LIMIT - 1;
        for (let index = 0; index < group.items.length; index += groupLimit) {
          const items = group.items.length <= groupLimit ? group.items : group.items.slice(index, index + groupLimit);
          const end = start + items.length;
          groups.push({ start, end, key: entryKey(items[0]), group: { ...group, items } }); start = end;
        }
      }
    }
    // A measurement paint must retain the exact groups it measures. Reserve
    // the marker, both possible prefix observers and the loading controls in
    // every frame; add them to the selected groups only after budget planning.
    hasEarlier = true; hasLater = true;
    const maxToken = Number.MAX_SAFE_INTEGER, markerBudgetKey = `codex_read_anchor_${id}_${maxToken}`;
    const decorations = [markerGroup(maxToken, markerBudgetKey, []), ...(canWatchSize ? [
      prefixBox('timeline', 1, [], markerBudgetKey, maxToken), prefixBox('file', 0, [], markerBudgetKey, maxToken),
    ] : [])];
    if (measureProcess) decorations.push(laneSensor('prefix', maxToken));
    const measuredShell = budget.cost(root([timeline(decorations)], e.props?.scroll, true));
    const spinnerCost = budget.cost(historySpinner);
    // Only one inline copy notice can be active. The shell's text slack
    // already covers it, so only reserve the two possible nodes here.
    const shellCost = { nodes: measuredShell.nodes + (historyBusy ? 0 : spinnerCost.nodes) + copyNoticeAllowance.nodes,
      depth: Math.max(measuredShell.depth, spinnerCost.depth + 5),
      chars: measuredShell.chars + (historyBusy ? 0 : spinnerCost.chars) + copyNoticeAllowance.chars,
      wireChars: measuredShell.wireChars + (historyBusy ? 0 : spinnerCost.wireChars) + copyNoticeAllowance.wireChars };
    const paneLimit = RENDER_LIMIT;
    // A disclosure retains the prefix of the core verbatim. Put more of
    // the earlier answers in the measured upper lane *before* opening it,
    // so they can yield their budget without moving the clicked heading.
    const foldedTail = page.followTail && !page.followedBandWindow && entries.some(entry => entry.type === 'turnSummary' && entry.firstPage);
    const coreLimit = useBands ? historyCoreLimit(shellCost, paneLimit, foldedTail ? 0.4 : undefined) : paneLimit;
    const heldUpper = useBands && !page.adding && page.disclosurePrefix?.key === groups[0]?.key ? page.disclosurePrefix?.upper : null;
    if (heldUpper?.cost) {
      for (const field of ['chars', 'wireChars', 'nodes']) coreLimit[field] = Math.min(coreLimit[field], paneLimit[field] - heldUpper.cost[field]);
    }
    // A composer with attachments and its reserved draft can leave less than
    // two default wire budgets. Keep room for the neighbouring group and the
    // controls around a paginated group.
    const pageGroupLimit = { ...GROUP_RENDER_LIMIT,
      wireChars: Math.min(GROUP_RENDER_LIMIT.wireChars, Math.max(512, Math.floor((paneLimit.wireChars - shellCost.wireChars) / 2) - 1024)) };
    let retained = page.adding;
    // A measured lane can be larger than the normal core allowance when
    // the opposite lane was empty. It already fit the whole pane; preserve
    // its boundaries and height instead of trimming it during promotion.
    if (!retained && !page.windowAnchor && page.bandCore && groups[0]?.key === page.bandCore.first &&
        groups.at(-1)?.key === page.bandCore.last) {
      retained = { start: groups[0].start, end: groups.at(-1).end };
    }
    const anchor = page.windowAnchor ? (page.navigationTimeline ?? page.timeline).findIndex(entry => entryKey(entry) === page.windowAnchor) : undefined;
    if (!retained && page.disclosurePrefix?.key === page.windowAnchor && anchor >= 0) {
      const first = groups.find(group => group.key === page.disclosurePrefix.first);
      if (first && first.start <= anchor) retained = { start: first.start, end: anchor + 1 };
    }
    const maxCoreEntries = Math.min(coreEntries, RAW_WINDOW_LIMIT - (heldUpper?.count ?? 0));
    const plan = planHistoryWindow({ groups, renderGroup, retained, direction: page.adding?.direction ?? (retained || !page.followTail ? 1 : -1), anchor: anchor >= 0 ? anchor : undefined, shellCost, limit: coreLimit, maxEntries: maxCoreEntries, shift: !!page.adding });
    // Expanding several retained groups can increase their combined cost. Keep
    // every retained boundary and apply the existing content pager to the
    // largest representations rather than evicting a message being read.
    const selectedGroups = plan.groups;
    // Even a cache containing only the newest fetch needs a real upper
    // neighbour before the next cursor is read. Its native slot then exists
    // in the initial tail layout and can absorb that fetch while reading.
    if (useBands && page.cursor && plan.start === 0 && !page.adding && !page.windowAnchor && selectedGroups.length > 2 && page.followTail) {
      selectedGroups.splice(0, Math.min(3, Math.ceil(selectedGroups.length / 4)));
    }
    const sumCost = () => historyWindowCost(shellCost, selectedGroups);
    const fraction = cost => Math.max(cost.chars / paneLimit.chars, cost.wireChars / paneLimit.wireChars, cost.nodes / paneLimit.nodes);
    for (let pass = 0; pass < selectedGroups.length * 12; pass++) {
      const cost = sumCost();
      if (historyWindowFits(cost, paneLimit)) break;
      const candidates = selectedGroups.filter(group => group.paginate && (group.cost.chars > 512 || group.cost.wireChars > 1024 || group.cost.nodes > 32 || group.cost.depth + 2 > paneLimit.depth));
      candidates.sort((a, b) => fraction(b.cost) - fraction(a.cost));
      const group = candidates[0];
      if (!group) break;
      const node = group.paginate({ chars: Math.max(256, Math.floor(group.cost.chars * 0.55)), wireChars: Math.max(512, Math.floor(group.cost.wireChars * 0.55)), nodes: Math.max(16, Math.floor(group.cost.nodes * 0.55)), depth: GROUP_RENDER_LIMIT.depth });
      const nextCost = groupCost(node);
      if (nextCost.chars >= group.cost.chars && nextCost.wireChars >= group.cost.wireChars && nextCost.nodes >= group.cost.nodes && nextCost.depth >= group.cost.depth) { group.paginate = null; continue; }
      group.node = node; group.cost = nextCost;
    }
    // Fixed controls may themselves exceed the allowance after several pending
    // details resolve. Keep the reading anchor and discard only the far edge;
    // never hand an oversized tree to the host or rebuild the candidate groups.
    while (selectedGroups.length > 1) {
      const cost = sumCost();
      if (historyWindowFits(cost, paneLimit)) break;
      const anchorIndex = selectedGroups.findIndex(group => group.key === page.measureAnchor || Number.isInteger(anchor) && group.start <= anchor && group.end > anchor);
      if (page.followTail && !page.windowAnchor || anchorIndex >= selectedGroups.length / 2 || page.adding?.direction > 0 && anchorIndex < 0) selectedGroups.shift();
      else selectedGroups.pop();
    }
    if (selectedGroups.length) { plan.start = selectedGroups[0].start; plan.end = selectedGroups.at(-1).end; }
    entries = entries.slice(plan.start - candidateStart, plan.end - candidateStart);
    page.synchronousFileLayout = entries.length > 0 && entries.every(entry => entry.fileView && (entry.fileView.kind !== 'chunk' || entry.fileView.format === 'diff'));
    view = { ...view, start: plan.start, entries };
    hasEarlier = view.start > 0 || !!page.cursor;
    hasLater = view.start + entries.length < view.total;
    const upperSummary = heldUpper && selectedGroups[0]?.key === page.disclosurePrefix.key ? selectedGroups[0] : null;
    // Adjacent chunks are one visual file, with no paragraph gap at buffer edges.
    const visualGroups = [];
    let cluster = null, timelineAnchor = -1, fileAnchor = -1;
    for (const group of selectedGroups) {
      if (group === upperSummary) continue;
      const file = group.group.items[0]?.fileView;
      const anchored = group.key === page.measureAnchor;
      const node = anchored ? markerGroup(group.start, page.measureKey, [group.node]) : group.node;
      if (file?.kind === 'chunk') {
        if (!cluster || cluster.key !== file.key) {
          cluster = { key: file.key, nodes: [] }; visualGroups.push(cluster);
        }
        if (anchored) fileAnchor = cluster.nodes.length;
        cluster.nodes.push(node);
      } else { cluster = null; visualGroups.push({ node }); }
      if (anchored) timelineAnchor = visualGroups.length - 1;
    }
    // Observe only the material before the original reading marker. A file
    // can straddle it, so its zero-gap chunk stack has its own prefix.
    const watchPrefix = (rows, index, scope, gap) => {
      if (index < 1 || !canWatchSize || page.followTail || page.synchronousFileLayout) return rows;
      const key = page.readingAnchor?.key;
      return [prefixBox(scope, gap, rows.slice(0, index), key, page.readingAnchor?.contentRows), ...rows.slice(index)];
    };
    const rows = visualGroups.map((group, index) => group.node ?? fileBuffer(group.key,
      index === timelineAnchor ? watchPrefix(group.nodes, fileAnchor, 'file', 0) : group.nodes));
    let contentTimeline = timeline(watchPrefix(rows, timelineAnchor, 'timeline', 1));
    const bandCore = useBands && !page.adding && page.bandCore?.first === selectedGroups[0]?.key &&
      page.bandCore?.last === selectedGroups.at(-1)?.key ? page.bandCore : null;
    if (!bandCore) page.bandCore = null;
    const stack = children => Box({ flexDirection: 'column', flexShrink: 0, rowGap: 1, minWidth: 0, children });
    const nativeBand = (key, frame, children, alignStart) => Box({ key, flexDirection: alignStart ? 'column' : 'column-reverse', height: frame.rows,
      flexShrink: 0, overflow: 'hidden', children: [stack(children)] });
    let compactCore;
    if (bandCore) {
      const coreSections = bandSections(rows, budget.cost);
      const matches = bandCore.partCounts?.length === coreSections.length && coreSections.every((section, i) => section.length === bandCore.partCounts[i]);
      contentTimeline = nativeBand(`codex_resident_core_${id}`, bandCore, coreSections.map(stack), bandCore.align === 'start');
      if (matches) compactCore = (visibleRows, visibleFrom) => {
        const reduced = cropBandSections({ sections: coreSections, heights: bandCore.partRows, naturalRows: bandCore.naturalRows,
          height: bandCore.rows, visibleRows, visibleFrom, alignStart: bandCore.align === 'start', Box });
        return reduced ? nativeBand(undefined, bandCore, reduced, bandCore.align === 'start') : null;
      };
    }
    page.hasHistoryBands = useBands;
    const priorPrefix = page.lowerPrefix;
    page.lowerPrefix = null;
    page.captureBandStrip = null;
    if (!useBands || (!hasEarlier && !upperSummary) || !selectedGroups.length) page.upperBand = null;
    if (!useBands || !hasLater || !selectedGroups.length) page.lowerBand = null;
    if (useBands && selectedGroups.length && (hasEarlier || hasLater || upperSummary)) {
      const all = page.navigationTimeline ?? page.timeline;
      // Reaching the final answer in the lower lane turns following back on.
      // Keep the same allocation for that paint or we can evict the very
      // answer that just became visible and manufacture another false end.
      const inProcess = (!page.followTail || page.followedBandWindow?.timeline === all) && !page.adding && hasLater &&
        (page.liveBuffer || page.openTurns?.has(all[plan.end]?.turn_id) || page.openTurns?.has(all[plan.end - 1]?.turn_id));
      let cost = sumCost(), remaining = RAW_WINDOW_LIMIT - entries.length;
      const band = direction => {
        const upper = direction < 0;
        const pinned = upper && upperSummary;
        const seam = pinned ? heldUpper.seam : upper ? selectedGroups[0].key : selectedGroups.at(-1).key;
        const scope = upper ? 'upperBand' : 'lowerBand';
        let frame = page[scope];
        if (frame?.seam !== seam || frame.columns !== e.props.bodyColumns || frame.bodyRows !== bodyRows) {
          frame = page[scope] = { seam, columns: e.props.bodyColumns, bodyRows, token: ++navigationSequence };
        }
        if (pinned && frame.columns === heldUpper.columns && frame.bodyRows === heldUpper.bodyRows) frame.rows ??= heldUpper.rows;
        const boundary = direction < 0 ? plan.start : plan.end;
        // Limit both construction and mounted entries. Partition neighbouring
        // tool calls exactly as in the ordinary timeline.
        const processBelow = !upper && inProcess;
        const groupLimit = processBelow ? Math.max(48, Math.min(120, 2 * bodyRows)) : 48;
        const count = Math.min(remaining, pinned ? heldUpper.count - 1 : processBelow ? Math.floor(coreEntries / 2) : 48);
        let index = direction < 0 ? Math.max(0, boundary - count) : boundary;
        if (pinned) {
          const first = all.findIndex(entry => entryKey(entry) === heldUpper.first);
          if (first >= index && first <= boundary) index = first;
        }
        const end = direction < 0 ? boundary : Math.min(all.length, boundary + count);
        // Several dozen adjacent calls can collapse into one visible row.
        // Count those rows, keeping a promoted strip within the core's raw
        // group bound. Unresolved pages still consume their full allowance.
        let slots = groupLimit;
        const records = [];
        for (let group of groupEntries(all.slice(index, end))) {
          if (processBelow) {
            if (slots <= 0) break;
            if (group.type === 'turnProcessPending' && group.items.length > slots) group = { ...group, items: group.items.slice(0, slots) };
            slots -= group.type === 'turnProcessPending' ? group.items.length : 1;
          }
          const start = index; index += group.items.length;
          records.push({ start, end: index, key: entryKey(group.items[0]), group });
        }
        if (direction < 0) records.reverse();
        // Opening a disclosure often introduces a lower neighbour. Keep the
        // existing upper lane's budget while its visible prefix is held.
        const holdingDisclosure = pinned || page.disclosurePrefix?.key === page.windowAnchor && page.windowAnchor;
        // A live append can introduce a lower lane while the older lane itself
        // is under the reader. Keep its resident rows until the reader leaves.
        const readingUpper = upper && !page.followTail && frame.groups?.length && state.scroll.get(id) < frame.rows;
        // A long prefix of completed answers can consume virtually all the
        // remaining budget on disclosure. Keep its measured space, but spend
        // the offscreen share on the newly opened steps below the viewport.
        const forward = upper && inProcess && !pinned && !readingUpper && !page.bandExposure &&
          (frame.rows == null || bandCore?.align === 'start' && page.bandTrail?.length ||
            (state.scroll.get(id) ?? 0) > frame.rows + (frame.forward ? 1 : 2) * bodyRows);
        frame.forward = !!forward;
        const shared = forward ? historyCoreLimit(cost, paneLimit, 0.15) :
          upper && hasLater && !holdingDisclosure && !readingUpper ? historyCoreLimit(cost, paneLimit) : paneLimit;
        let result = historyBand({ records, render: renderGroup, cost, limit: shared, remaining, direction });
        if (forward && !result.groups.length && records.length) {
          result = historyBand({ records: records.slice(0, 1), render: renderGroup, cost, limit: paneLimit, remaining, direction });
        }
        cost = result.cost; remaining = result.remaining;
        const mounted = pinned ? [...result.groups, upperSummary] : result.groups;
        frame.entries = mounted.flatMap(group => group.group.items); frame.timeline = all;
        frame.groups = mounted.map(({ start, end, key }) => ({ start, end, key }));
        frame.cost = historyWindowCost({ chars: 0, wireChars: 0, nodes: 0, depth: 0 }, mounted);
        if (!mounted.length) { page[scope] = null; return null; }
        const frontier = upper ? mounted[0].key : mounted.at(-1).key;
        const pending = mounted.filter(group => group.group.type === 'turnProcessPending').length;
        if (frame.frontier !== frontier || frame.pending !== pending) {
          frame.frontier = frontier; frame.pending = pending; frame.token = ++navigationSequence; frame.naturalRows = null;
        }
        const cells = [];
        for (const group of mounted) {
          const file = group.group.items[0]?.fileView;
          if (file?.kind === 'chunk') {
            const prior = cells.at(-1);
            if (prior?.file === file.key) prior.chunks.push(group.node);
            else cells.push({ file: file.key, chunks: [group.node] });
          } else cells.push({ node: pinned && group.key === page.measureAnchor ? markerGroup(group.start, page.measureKey, [group.node]) : group.node });
        }
        const children = cells.map(cell => cell.node ?? fileBuffer(cell.file, cell.chunks));
        // A numeric height is supported by the native Box. When neighbouring
        // groups are short, only reserve the inter-group gaps and the padding
        // that the actual message renderer puts in the pane. This remains
        // filled even if Markdown is still mounting or has no visible text.
        const gapRows = Math.max(0, cells.length - 1) * bandSeamRows;
        const messagePadding = mounted.filter(group => ['agentMessage', 'plan', 'userMessage', 'parentMessage', 'directUserMessage'].includes(group.group.type)).length;
        // Growing the lane below a stationary reader does not move their
        // prefix. Let its first size report expose those rows before a wheel.
        if (!upper && (!page.followTail && !page.adding || bandCore?.align === 'start')) {
          frame.open = true;
          // Size can arrive during the masked shift, before the lane opens.
          // A stable native region sends no second size event on reveal.
          if (frame.naturalRows) frame.rows = frame.naturalRows + 1;
        }
        frame.rows ??= upper && bandCore ? bandCore.prefixRows ?? 0 : Math.min(bodyRows * 2, Math.max(1, Math.floor(gapRows + messagePadding)));
        const name = upper ? 'above' : 'below';
        const key = `codex_history_band_${name}_${id}`;
        const sensor = laneSensor(name, frame.token);
        const sections = upper ? bandSections(children, budget.cost) : null;
        let measured = children;
        if (sections) {
          const counts = sections.map(section => section.length);
          if (frame.partToken !== frame.token || frame.partCounts?.length !== counts.length || counts.some((n, i) => frame.partCounts[i] !== n)) {
            frame.partToken = frame.token; frame.partCounts = counts; frame.partRows = counts.map(() => 0);
          }
          measured = sections.map((section, part) => Box({ position: 'relative', flexDirection: 'column', flexShrink: 0, rowGap: 1, minWidth: 0, children: [
            ...section, ...(sections.length > 1 ? [Box({ position: 'absolute', left: 0, top: 0, bottom: 0, width: 0, overflow: 'hidden', flexDirection: 'column', children: [
              sizeSensor(`codex_band_part_${id}_${part}`, { key: frame.token, part }, [2, 8, 8]),
            ] })] : []),
          ] }));
          frame.compact = (visibleRows, visibleFrom) => {
            const reduced = cropBandSections({ sections, heights: frame.partRows, naturalRows: frame.naturalRows, height: frame.rows, visibleRows, visibleFrom, alignStart: false, Box });
            return reduced ? nativeBand(undefined, frame, reduced, false) : null;
          };
        }
        // A hydrated tool group can grow between paints. The lower lane has
        // no reading position below it to preserve, so let it grow in flow.
        frame.fluid = !upper && frame.open && (page.openTurns?.size || page.liveBuffer) && !page.adding;
        return Box({ key, flexShrink: 0, ...(frame.fluid ? { minHeight: frame.rows } : { height: frame.rows, overflow: 'hidden' }),
          flexDirection: upper ? 'column-reverse' : 'column', children: [
            Box({ position: 'relative', flexDirection: 'column', flexShrink: 0, minWidth: 0, rowGap: 1, children: [...measured, sensor] }),
          ] });
      };
      // Keep the main Markdown/Code leaves first in native traversal. Desktop
      // reuses those portal slots by ordinal, even when the Box keys match.
      const upper = hasEarlier || upperSummary ? band(-1) : null;
      const lower = hasLater ? band(1) : null;
      if (lower && reachesTail(page, { ...view, timeline: all })) hasLater = false;
      if (upper || lower) {
        const originalCore = contentTimeline;
        if (upper) {
          const oldUpperRows = page.upperBand.rows;
          const frame = page.upperBand;
          page.captureBandStrip = (coverRows, from) => {
            const oldUpper = oldUpperRows > from ? frame.compact?.(coverRows, from) ?? upper :
              Box({ height: oldUpperRows, flexShrink: 0, children: [] });
            const core = oldUpperRows < coverRows ? compactCore?.(coverRows - oldUpperRows, from - oldUpperRows) ?? originalCore : null;
            return budget.readingStrip(Box({ flexDirection: 'column', rowGap: bandCore ? 0 : 1, children: core ? [oldUpper, core] : [oldUpper] }));
          };
        }
        let sensor;
        if (measureProcess && lower && !bandCore && !entries.some(entry => entry.type === 'turnProcessPending')) {
          const first = entryKey(entries[0]), last = entryKey(entries.at(-1)), upperRows = page.upperBand?.rows;
          const prefix = page.lowerPrefix = priorPrefix?.band === page.lowerBand &&
            priorPrefix.first === first && priorPrefix.last === last && priorPrefix.upperRows === upperRows &&
            (priorPrefix.timeline === all || sameRows(priorPrefix.timeline, all, plan.start, plan.end)) ? { ...priorPrefix, timeline: all } :
            { first, last, band: page.lowerBand, timeline: all, upperRows, token: ++navigationSequence };
          sensor = laneSensor('prefix', prefix.token);
        }
        const core = upper || sensor ? Box({ ...(sensor ? { position: 'relative' } : {}), flexDirection: 'column-reverse', minWidth: 0,
          rowGap: bandCore ? 0 : 1, children: [contentTimeline, ...(upper ? [upper] : []), ...(sensor ? [sensor] : [])] }) : contentTimeline;
        contentTimeline = lower ? Box({ flexDirection: 'column', minWidth: 0, rowGap: 1, children: [core, lower] }) : core;
      }
    }
    if (measureProcess && hasLater) {
      const frontier = page.lowerBand?.frontier ?? selectedGroups.at(-1)?.key;
      if (!page.lowerExtent || page.lowerExtent.frontier !== frontier || page.lowerExtent.bodyRows !== bodyRows ||
          page.lowerExtent.columns !== e.props.bodyColumns) {
        page.lowerExtent = { token: ++navigationSequence, frontier, bodyRows, columns: e.props.bodyColumns };
      }
    } else page.lowerExtent = null;
    let tree;
    if (exposure) {
      // Keep the old source pixels at their original scroll coordinate while
      // Desktop acknowledges the new extent. The marker belongs exclusively
      // to this paint. No stale native key table can authorize the move.
      const marker = Box({ position: 'absolute', top: 0, left: 0, width: 1, height: 0, overflow: 'hidden',
        children: [Button({ key: exposure.marker, plain: true, label: '·', onPress: () => {} })] });
      const copy = exposure.strip && budget.drawStrip(exposure.strip);
      const layer = (content, top = 0) => Box({ key: `codex_band_${top ? 'destination' : content ? 'reading_strip' : 'positioning'}_${id}`, position: 'absolute',
        top, left: 0, right: 0, height: Math.min(maxBandRows, exposure.coverRows), overflow: 'hidden', backgroundColor: 'composerSidebarBackground', flexDirection: 'column',
        children: content ? [Box({ flexDirection: 'column', flexShrink: 0, children: [content] })] : [caption(`codex_band_placement_${id}`, '正在定位历史消息…')] });
      const withLayer = content => Box({ position: 'relative', flexDirection: 'column', children: [marker, contentTimeline, layer(content)] });
      if (copy) {
        const staged = root([withLayer(copy)]);
        // A temporary display-only duplicate may use part of the normal
        // 20k text margin. Check the actual full tree; native text still has
        // a 6k margin, and wire, nodes and depth keep their ordinary limits.
        const transferLimit = { ...RENDER_LIMIT, chars: 94000 };
        if (budget.fits(staged, transferLimit)) tree = staged;
        else if (exposure.delta > bodyRows + 1 && exposure.extent <= maxBandRows) {
          // A full transcript plus the reading strip may exceed the host
          // budget. During the handoff the only visible positions are the
          // source and destination. Keep the same rows at both coordinates.
          transferHeight = exposure.extent;
          const strips = root([Box({ position: 'relative', flexDirection: 'column', flexGrow: 1,
            children: [marker, layer(budget.drawStrip(exposure.strip), exposure.delta), layer(copy)] })]);
          if (budget.fits(strips, transferLimit)) tree = strips;
          else transferHeight = 0;
        }
      }
      if (!tree) contentTimeline = withLayer(null);
    }
    tree ??= root([contentTimeline]);
    page.renderedGroups = selectedGroups.map(({ start, end, key }) => ({ start, end, key }));
    page.renderedWindow = { ...view, entries, timeline: page.navigationTimeline ?? page.timeline };
    if (!page.followTail) { page.windowStart = view.start; page.windowEnd = view.start + entries.length; page.windowSize = Math.max(1, entries.length); }
    const content = renderedContent;
    page.renderCache = { key: frameKey, draft: control.draft, draw: scroll => root(content, scroll) };
    return tree;
}
export function closeUI() { stopPane(); state.pages.clear(); state.controls.clear(); state.folds.clear(); state.scroll.clear(); state.agents = []; state.selected = null; state.requested = null; state.view = 'agent'; state.error = ''; entrySignature = ''; directory.openOffset = 0; directory.completedOffset = 0; directory.offset = 0; directory.error = ''; directory.stopFeedback = ''; directory.actions.clear(); stoppingAll = null; }
export async function observeUI($, result) {
    if (!Array.isArray(result?.agents)) return;
    const before = JSON.stringify(state.agents);
    state.agents = mergeSummaries(result.agents);
    if (!canStopAllFromDirectory()) directory.confirmStopAll = false;
    await invalidateEntry($);
    const ids = new Set(state.agents.map(idOf));
    for (const id of state.controls.keys()) if (!ids.has(id)) state.controls.delete(id);
    for (const id of state.pages.keys()) if (!ids.has(id)) {
      state.pages.delete(id); state.scroll.delete(id);
      for (const key of state.folds) if (key.startsWith(`${id}:`)) state.folds.delete(key);
    }
    if (state.opened && before !== JSON.stringify(state.agents)) await invalidate($);
}
