import test from 'node:test';
import assert from 'node:assert/strict';
import { registerUI, observeUI, openAgent, openDirectory, closeUI } from '../hooks/ui.js';
import { nativeHooks } from './native-hooks.mjs';

const PANE = 'codex_subagent_activity';
const nodes = tree => tree && typeof tree === 'object' ? [tree, ...(tree.props?.children || []).flatMap(nodes)] : [];
const settle = async () => { for (let n = 0; n < 5; n++) await new Promise(setImmediate); };
const shows = (tree, key) => Boolean(tree?.props && tree.props.display !== 'none'
  && (tree.props.key === key || tree.props.children?.some(child => shows(child, key))));

const cellHeight = 24;

function desktopViewport({ clientHeight = 216, paddingY = 0, chromeHeight = 196 } = {}) {
  const bodyRows = Math.floor((clientHeight - paddingY) / cellHeight);
  let painted = [], scrollTop = 0, delayedHeight = 0, following = false;
  const scrollHeight = () => {
    const answer = painted.find(node => node.type === 'Markdown' && node.props.text.startsWith('Answer line'));
    return paddingY + (answer ? chromeHeight + answer.props.text.split('\n\n').length * cellHeight + delayedHeight : 1500);
  };
  const offsetAt = top => Math.round(top / cellHeight);
  const contentRows = () => Math.ceil((scrollHeight() - paddingY - 1) / cellHeight);
  const maxScrollTop = () => scrollHeight() - clientHeight;
  const clamp = (value, max) => Math.max(0, Math.min(value, max));
  const event = (kind, offset) => ({ origin: { kind }, offset, by: offset - offsetAt(scrollTop), contentRows: contentRows(), bodyRows });
  const personScroll = async (top, emit) => {
    const target = clamp(top, maxScrollTop());
    if (target !== scrollTop) following = false;
    const sample = event('person', offsetAt(target));
    const result = await emit(sample);
    scrollTop = result.offset === sample.offset ? target : clamp(result.offset * cellHeight, maxScrollTop());
  };
  return {
    paint(tree) { painted = nodes(tree); if (following) scrollTop = maxScrollTop(); },
    get renderScroll() { return { offset: offsetAt(scrollTop), bodyRows }; },
    get atBottom() { return scrollTop === maxScrollTop(); },
    get personBottom() { return offsetAt(maxScrollTop()); },
    get reportedEnd() { return contentRows() - bodyRows; },
    commit(offset, followEnd) { following = followEnd; scrollTop = followEnd ? maxScrollTop() : clamp(offset * cellHeight, maxScrollTop()); },
    personScroll,
    reflow(height, emit) {
      delayedHeight += height;
      if (following) { scrollTop = maxScrollTop(); return; }
      return personScroll(scrollTop, emit);
    },
    pluginEvent({ to, block }) {
      if (to === 'start' || to === 'end') return event('plugin', to === 'end' ? contentRows() - bodyRows : 0);
      if (!painted.some(node => node.type === 'Button' && node.props.key === to.key)) return null;
      // Exercise a keyed target that still ends above the long Markdown leaf.
      // The pane's measured scroll height already includes the full answer.
      const top = 7, bottom = 8;
      return event('plugin', clamp(block === 'end' ? bottom - bodyRows : top, contentRows() - bodyRows));
    },
  };
}

function harness(t, { viewportGeometry } = {}) {
  closeUI(); t.after(closeUI);
  const writes = [], calls = [], panes = new Map(), timers = [], scrolls = [];
  const viewport = viewportGeometry ? desktopViewport(viewportGeometry) : null;
  const fixture = { agents: [], list: null, stopAll: null, answer: 'Finished.' };
  const $ = {
    state: { get: async () => undefined, set: async (key, value) => { writes.push({ key: key.key, value }); } },
    session: { id: async () => 'session', cwd: async () => 'C:/work' }, env: { get: async () => undefined }, plugin: { root: 'C:/plugin' },
    clock: {
      every(ms, fn) { const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(timer); return timer; },
      after(_ms, fn) { const timer = setImmediate(fn); return { cancel() { clearImmediate(timer); } }; },
    },
    process: { run: async (_argv, options) => {
      const request = JSON.parse(options.stdin); calls.push(request);
      const op = request.operation;
      const result = op === 'ui_list' ? await (fixture.list ? fixture.list() : { agents: fixture.agents })
        : op === 'ui_interrupt_all' ? await fixture.stopAll?.(request)
          : op === 'ui_revision' ? { revision: 1, entries: [{ id: 'answer', turn_id: 'turn', type: 'agentMessage', data: { text: fixture.answer } }] }
            : op === 'ui_history' ? { entries: [], next_cursor: null } : {};
      return { stdout: JSON.stringify(result), exitCode: 0 };
    } },
    ui: {
      resolve: () => Object.fromEntries(['Box', 'Button', 'Text', 'Svg', 'Client', 'Input', 'Markdown', 'Code', 'Image'].map(type => [type, props => ({ type, props })])),
      toast() {}, panes: async () => [...panes.values()],
      open: async args => { panes.set(args.id, args); return { isPlaced: true }; },
      close: async args => { await host.dispatch('ui.close', { id: args.id }, () => { panes.delete(args.id); }); },
      scroll: async args => {
        const event = viewport ? viewport.pluginEvent(args) : { origin: { kind: 'plugin' }, by: -100, offset: 0, contentRows: 500, bodyRows: 24 };
        if (!event) return { deny: 'no element of its own is drawn under that key' };
        const e = await host.dispatch('ui.scroll', event, e => e);
        if (e.deny) return e;
        viewport?.commit(e.offset, args.to === 'end' && e.offset === event.offset);
        scrolls.push(e.offset); return {};
      },
    },
  };
  const host = nativeHooks([], $); registerUI(host.on);
  const draw = async (component = 'Pane', props = {}) => {
    const tree = await host.dispatch('ui.render', { component, requestId: component === 'Pane' ? PANE : 'above-prompt', surface: 'desktop', props: { bodyColumns: 64, scroll: viewport?.renderScroll ?? { offset: 0, bodyRows: 24, contentRows: 500 }, ...props } }, () => null);
    if (component === 'Pane') viewport?.paint(tree);
    return tree;
  };
  const press = async key => {
    const tree = await draw(key === 'codex_directory_toggle' ? 'SessionMode' : 'Pane');
    const node = nodes(tree).find(node => node.type === 'Button' && node.props.key === key);
    assert.ok(node, `missing action ${key}`);
    return host.dispatch('ui.press', { requestId: key === 'codex_directory_toggle' ? 'above-prompt' : PANE, element: key }, e => node.props.onPress(e));
  };
  const syncDirectory = async () => {
    const node = nodes(await draw()).find(node => node.props.key === 'codex_directory_sync');
    if (node) await host.dispatch('ui.message', { element: node.props.key, data: { action: 'navigate', token: node.props.props.token } });
  };
  const tailSyncNode = async () => nodes(await draw()).find(node => node.props.key === 'codex_navigation_sync_a');
  const syncTail = async () => {
    const node = await tailSyncNode();
    assert.ok(node?.props.props.tailToken, 'the pane requests a tail reveal');
    await host.surface(() => host.dispatch('ui.message', { element: node.props.key, data: { action: 'tail', token: node.props.props.tailToken } }));
  };
  const emitPerson = event => host.surface(() => host.dispatch('ui.scroll', event));
  const scrollTo = top => viewport.personScroll(top, emitPerson);
  const reflow = height => viewport.reflow(height, emitPerson);
  return { $, host, draw, press, fixture, calls, writes, panes, timers, scrolls, syncDirectory, syncTail, tailSyncNode, scrollTo, reflow, viewport };
}

test('desktop entry composes SessionMode without an icon, while AbovePrompt passes through and terminal retains its entry', async t => {
  const h = harness(t), inherited = { type: 'Text', props: { children: ['Other plugin'] } };
  const render = (component, surface, props = {}) => h.host.dispatch('ui.render', { component, requestId: 'entry', surface, props }, () => inherited);
  assert.equal(await render('AbovePrompt', 'desktop'), inherited);
  assert.equal(await render('AbovePrompt', 'desktop', { hasSurvey: true }), inherited);
  assert.equal(await render('AbovePrompt', 'terminal', { hasSurvey: true }), inherited);
  assert.ok(nodes(await render('AbovePrompt', 'terminal')).some(n => n.props.key === 'codex_directory_toggle'));
  const entry = await render('SessionMode', 'desktop');
  assert.ok(nodes(entry).includes(inherited));
  assert.equal(nodes(entry).some(n => n.type === 'Svg'), false);
  const button = nodes(entry).find(n => n.props.key === 'codex_directory_toggle');
  assert.equal(button.type, 'Button');
  assert.equal(button.props.icon, undefined);
  assert.equal(await render('SessionMode', 'terminal'), inherited);
  const desktop = () => render('SessionMode', 'desktop');
  h.fixture.agents = [{ agent_id: 'a', status: 'running' }, { agent_id: 'b', status: 'completed' }];
  await observeUI(h.$, { agents: h.fixture.agents });
  assert.equal(nodes(await desktop()).find(n => n.props.key === 'codex_directory_toggle').props.label, 'Codex·2');
  assert.deepEqual(h.writes.map(w => w.key), ['entryRevision']);
  await h.press('codex_directory_toggle'); await settle();
  assert.ok(h.panes.has(PANE));
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'agent_directory'));
  assert.ok(h.calls.every(c => c.operation === 'ui_list'), 'listing never reads transcripts or calls a model');
  await h.press('codex_directory_toggle');
  assert.equal(h.panes.has(PANE), false);
  assert.ok(h.timers.every(timer => timer.cancelled));
  // A retained native pane after module reload must still close on the first click.
  h.panes.set(PANE, { id: PANE, isShown: false, isPlaced: false });
  await h.press('codex_directory_toggle'); assert.equal(h.panes.has(PANE), false);
});

test('recovering an untargeted conversation opens recent activity and the directory opens the selected agent', async t => {
  const h = harness(t);
  h.fixture.agents = [
    { agent_id: 'recent', status: 'completed', created_at_ms: 1, last_activity_at_ms: 40 },
    { agent_id: 'creation-time', status: 'completed', created_at_ms: 30 },
    { agent_id: 'running', status: 'running', created_at_ms: 20, last_activity_at_ms: 25 },
    { agent_id: 'unknown-time', status: 'running' },
  ];
  h.panes.set(PANE, { id: PANE, isShown: true, isPlaced: true });
  await h.press('codex_retry');
  assert.ok(nodes(await h.draw()).some(node => node.props.key === 'codex_composer_recent'));

  await openDirectory(h.$); await settle();
  await h.press('directory_open_running');
  assert.ok(nodes(await h.draw()).some(node => node.props.key === 'codex_composer_running'));

  h.fixture.agents[0].last_activity_at_ms = null;
  closeUI();
  await h.press('codex_retry');
  assert.ok(nodes(await h.draw()).some(node => node.props.key === 'codex_composer_creation-time'));
});

test('rapid repeated toggles remain ordered and closing ignores a late directory response', async t => {
  const h = harness(t); let resolve;
  h.fixture.list = () => new Promise(r => { resolve = r; });
  await h.press('codex_directory_toggle'); await settle();
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'directory_loading'));
  await h.press('codex_directory_toggle');
  resolve({ agents: [{ agent_id: 'stale', status: 'running' }] }); await settle();
  assert.equal(nodes(await h.draw('SessionMode')).find(n => n.props.key === 'codex_directory_toggle').props.label, 'Codex·0');
  h.fixture.list = null;
  await Promise.all([h.press('codex_directory_toggle'), h.press('codex_directory_toggle')]);
  assert.equal(h.panes.has(PANE), false);
});

test('directory has empty/error recovery and unchanged refresh does not repaint', async t => {
  const h = harness(t);
  await openDirectory(h.$); await settle(); await h.syncDirectory();
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'directory_empty'));
  const count = h.writes.length;
  await h.timers[0].fn();
  assert.equal(h.writes.length, count);
  h.fixture.list = () => ({ offline: true }); await h.timers[0].fn();
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'directory_retry'));
  h.fixture.list = () => ({ error: { code: 'helper_restart_required', message: 'Could not switch builds.' } });
  await h.timers[0].fn();
  const failed = nodes(await h.draw());
  assert.match(failed.find(n => n.props.key === 'directory_error_text').props.children[0], /旧版 Codex 后台/);
  assert.equal(failed.some(n => n.props.key?.startsWith('directory_empty')), false);
  h.fixture.list = null; h.fixture.agents = [{ agent_id: 'recovered', status: 'completed' }];
  await h.press('directory_retry');
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'directory_open_recovered'));
});

test('directory offers bulk pause for idle agents and hides it when none need a pause', async t => {
  const h = harness(t);
  const action = async () => nodes(await h.draw()).find(node => node.props.key === 'directory_stop_all');
  await openDirectory(h.$); await settle();
  assert.equal(await action(), undefined);

  h.fixture.agents = [
    { agent_id: 'paused', status: 'completed', user_paused: true, user_control_status: 'stopped' },
    { agent_id: 'stopping', status: 'running', user_paused: true, user_control_status: 'stopping' },
  ];
  await h.timers[0].fn();
  assert.equal(await action(), undefined);
  await h.host.dispatch('ui.press', { requestId: PANE, element: 'directory_stop_all_confirm' });
  assert.ok(h.calls.every(call => call.operation === 'ui_list'));

  h.fixture.agents.push({ agent_id: 'idle', status: 'completed', user_paused: false });
  await h.timers[0].fn();
  assert.equal((await action()).props.label, '暂停全部 Codex');
  assert.equal(nodes(await h.draw()).find(node => node.props.key === 'directory_stop_all_warning').props.borderColor, '#e5484d');
});

test('directory asks before pausing all Codex agents and submits only once while pending', async t => {
  const h = harness(t);
  h.fixture.agents = [{ agent_id: 'a', status: 'running' }, { agent_id: 'b', status: 'completed' }];
  await openDirectory(h.$); await settle();
  await h.press('directory_stop_all');
  let frame = nodes(await h.draw());
  assert.match(frame.find(node => node.props.key === 'directory_stop_all_scope').props.children[0], /后代.*空闲和已完成.*直接发消息.*Claude 会继续工作/);
  assert.equal(frame.find(node => node.props.key === 'directory_stop_all_cancel').props.autoFocus, true);
  await h.press('directory_stop_all_cancel');
  assert.equal(h.calls.filter(call => call.operation === 'ui_interrupt_all').length, 0);

  let release;
  h.fixture.stopAll = () => new Promise(resolve => { release = resolve; });
  await h.press('directory_stop_all');
  const stop = h.press('directory_stop_all_confirm'); await settle();
  frame = nodes(await h.draw());
  assert.match(frame.find(node => node.props.key === 'directory_stop_all_pending').props.children[0], /正在暂停/);
  assert.equal(frame.some(node => node.props.key === 'directory_stop_all_confirm' || node.props.key === 'directory_stop_all'), false);
  await h.host.dispatch('ui.press', { requestId: PANE, element: 'directory_stop_all_confirm' });
  assert.equal(h.calls.filter(call => call.operation === 'ui_interrupt_all').length, 1);

  h.fixture.agents = h.fixture.agents.map(agent => ({ ...agent, user_paused: true, user_control_status: 'stopped' }));
  release({ results: h.fixture.agents }); await stop;
  frame = nodes(await h.draw());
  assert.match(frame.find(node => node.props.key === 'directory_stop_all_result').props.children[0], /已停止 2 个/);
  assert.equal(frame.find(node => node.props.key === 'directory_status_b').props.children[0], '已暂停');
  assert.equal(frame.some(node => node.props.key === 'directory_stop_all_pending' || node.props.key === 'directory_stop_all'), false);
  const call = h.calls.find(call => call.operation === 'ui_interrupt_all');
  assert.ok(call.requestId);
  assert.deepEqual(call.args, {});
});

test('directory shows mixed stop outcomes and allows retry when stopping is unconfirmed', async t => {
  const h = harness(t);
  h.fixture.agents = ['a', 'b', 'c'].map(agent_id => ({ agent_id, status: 'running' }));
  await openDirectory(h.$); await settle();
  let releaseList;
  h.fixture.list = () => new Promise(resolve => { releaseList = resolve; });
  const oldPoll = h.timers[0].fn(); await settle();
  h.fixture.list = () => ({ error: { message: 'Could not refresh summaries' } });
  h.fixture.stopAll = () => ({ results: [
    { agent_id: 'a', status: 'stopped' },
    { agent_id: 'b', status: 'stopping' },
    { agent_id: 'c', status: 'unconfirmed' },
  ] });
  await h.press('directory_stop_all');
  await h.press('directory_stop_all_confirm');
  releaseList({ agents: h.fixture.agents }); await oldPoll;
  const frame = nodes(await h.draw());
  const content = key => frame.find(node => node.props.key === key).props.children[0];
  assert.match(content('directory_stop_all_result'), /已停止 1 个.*正在停止 1 个.*停止未确认 1 个/);
  assert.equal(content('directory_status_a'), '已暂停');
  assert.equal(content('directory_status_b'), '正在停止');
  assert.equal(content('directory_status_c'), '停止未确认');
  assert.ok(frame.some(node => node.props.key === 'directory_stop_all'));
});

const answerWithLines = lines => Array.from({ length: lines }, (_, i) => `Answer line ${i + 1}`).join('\n\n');

test('opening and reopening a long conversation from the directory shows its end and preserves the draft', async t => {
  const h = harness(t, { viewportGeometry: {} });
  h.fixture.agents = [{ agent_id: 'a', name: 'Agent', status: 'completed', last_activity_at_ms: Date.now() }];
  h.fixture.answer = answerWithLines(42);
  await openDirectory(h.$); await settle(); await h.syncDirectory();
  await h.scrollTo(23 * cellHeight);
  await h.press('directory_open_a');
  await h.syncTail();
  assert.ok(h.viewport.atBottom, 'opening the chat reveals the end of the long answer and the composer');
  let tree = await h.draw();
  await nodes(tree).find(n => n.type === 'Input').props.onInput('Unsent draft');
  await h.scrollTo(0);
  await h.press('codex_back_directory'); await settle(); await h.syncDirectory();
  assert.equal(h.scrolls.at(-1), 23);
  await h.press('directory_open_a');
  await h.syncTail();
  assert.ok(h.viewport.atBottom, 'explicitly reopening the same chat returns to its latest content');
  tree = await h.draw();
  assert.equal(nodes(tree).find(n => n.type === 'Input').props.value, 'Unsent draft');
  assert.ok(h.calls.every(c => ['ui_list', 'ui_revision', 'ui_history'].includes(c.operation)));
});

for (const { gap, lines, viewportGeometry } of [
  { gap: 1, lines: 42, viewportGeometry: {} },
  { gap: 2, lines: 19, viewportGeometry: { clientHeight: 247, paddingY: 16, chromeHeight: 194 } },
]) test(`scrolling to the physical desktop bottom hides the jump arrow with a ${gap}-row rounding gap`, async t => {
  const h = harness(t, { viewportGeometry });
  h.fixture.agents = [{ agent_id: 'a', status: 'completed' }];
  h.fixture.answer = answerWithLines(lines);
  await openDirectory(h.$); await settle(); await h.syncDirectory();
  await h.press('directory_open_a'); await h.syncTail();
  // Desktop rounds scrollTop and rounds up the scroll height, so its physical
  // bottom can report an offset before the maximum implied by the row counts.
  assert.equal(h.viewport.reportedEnd - h.viewport.personBottom, gap);
  await h.scrollTo(Infinity);
  await h.scrollTo((h.viewport.personBottom - 1) * cellHeight);
  assert.ok(shows(await h.draw(), 'codex_jump_a_viewport'), 'a small upward move leaves the bottom');
  const previousScrolls = h.scrolls.length;
  await h.scrollTo(Infinity);
  assert.ok(h.viewport.atBottom);
  assert.equal(h.scrolls.length, previousScrolls, 'the reader never needs to activate the jump arrow');
  const bottomFrame = await h.draw();
  assert.equal(shows(bottomFrame, 'codex_jump_a_viewport'), false);
  assert.ok(shows(bottomFrame, 'codex_back_directory_footer'));
  await h.press('codex_back_directory_footer'); await settle();
  assert.ok(shows(await h.draw(), 'directory_open_a'));
});

test('late Markdown layout follows the bottom only while the reader is at the end', async t => {
  const h = harness(t, { viewportGeometry: {} });
  h.fixture.agents = [{ agent_id: 'a', status: 'completed' }];
  h.fixture.answer = answerWithLines(42);
  await openDirectory(h.$); await settle(); await h.syncDirectory();
  await h.press('directory_open_a'); await h.syncTail();
  assert.ok(h.viewport.atBottom);
  assert.equal((await h.tailSyncNode()).props.props.tailToken, 0);
  const bridgeCalls = h.calls.length;

  await h.reflow(18 * cellHeight);
  await h.reflow(27 * cellHeight);
  assert.ok(h.viewport.atBottom, 'native end tracks successive layout passes even without any scroll or revision notification');
  assert.equal((await h.tailSyncNode()).props.props.tailToken, 0);
  assert.equal(h.calls.length, bridgeCalls);

  await h.scrollTo((h.viewport.personBottom - 5) * cellHeight);
  const readingOffset = h.viewport.renderScroll.offset;
  await h.reflow(12 * cellHeight); await settle();
  assert.equal((await h.tailSyncNode()).props.props.tailToken, 0, 'layout growth must not queue a jump while reading');
  assert.equal(h.viewport.renderScroll.offset, readingOffset);
  await h.scrollTo(Infinity); await h.syncTail();
  await h.reflow(22 * cellHeight);
  assert.ok(h.viewport.atBottom, 'returning to the physical bottom resumes native following before another revision');
});

test('selected agent ignores a late list response and remains reachable from directory after completion', async t => {
  const h = harness(t);
  h.fixture.agents = [{ agent_id: 'a', status: 'running' }]; await observeUI(h.$, { agents: h.fixture.agents });
  let resolve; h.fixture.list = () => new Promise(r => { resolve = r; });
  await openDirectory(h.$); await settle();
  h.fixture.list = null; await openAgent(h.$, 'a');
  resolve({ agents: [] }); await settle();
  assert.ok(nodes(await h.draw()).some(n => n.type === 'Input'));
  h.fixture.agents = [{ agent_id: 'a', status: 'completed', last_activity_at_ms: Date.now() }];
  await observeUI(h.$, { agents: h.fixture.agents });
  await h.press('codex_back_directory'); await settle();
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'directory_open_a'));
  assert.equal(nodes(await h.draw('SessionMode')).find(n => n.props.key === 'codex_directory_toggle').props.label, 'Codex·1');
});

test('page navigation follows the displayed page after cleanup and row hit regions open the right agent', async t => {
  const h = harness(t);
  h.fixture.agents = Array.from({ length: 125 }, (_, i) => ({ agent_id: `a${i}`, name: `Agent ${i}`, status: 'completed', last_activity_at_ms: 1000 + i }));
  await openDirectory(h.$); await settle(); await h.syncDirectory();
  await h.press('directory_next_completed'); await h.press('directory_next_completed');
  assert.ok(nodes(await h.draw()).some(n => n.props.children?.includes?.('完成 · 125 · 101–125')));
  h.fixture.agents = h.fixture.agents.slice(0, 75);
  await observeUI(h.$, { agents: h.fixture.agents });
  assert.ok(nodes(await h.draw()).some(n => n.props.children?.includes?.('完成 · 75 · 51–75')));
  await h.press('directory_prev_completed');
  assert.ok(nodes(await h.draw()).some(n => n.props.children?.includes?.('完成 · 75')));
  await h.host.dispatch('ui.message', { element: 'directory_hit_a74', data: { action: 'open-agent' } });
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'codex_title_a74'));
});

test('last directory hit wins when an earlier list or entry write completes late', async t => {
  const h = harness(t);
  h.fixture.agents = [{ agent_id: 'a', status: 'completed' }, { agent_id: 'b', status: 'completed' }];
  await openDirectory(h.$); await settle();
  let releaseB, startedB;
  const started = new Promise(r => { startedB = r; });
  let calls = 0;
  h.fixture.list = () => ++calls === 1 ? new Promise(r => { releaseB = r; startedB(); }) : { agents: h.fixture.agents };
  const hit = id => h.host.dispatch('ui.message', { element: `directory_hit_${id}`, data: { action: 'open-agent' } });
  const b = hit('b'); await started;
  const a = hit('a'); await a;
  releaseB({ agents: h.fixture.agents }); await b;
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'codex_title_a'));
});

test('late entry revision write cannot reopen an earlier selection', async t => {
  const h = harness(t);
  h.fixture.agents = [{ agent_id: 'a', status: 'completed' }, { agent_id: 'b', status: 'completed' }];
  await openDirectory(h.$); await settle();
  // Force a changed count in B's listing, making its entry state write awaitable.
  h.fixture.list = () => ({ agents: [...h.fixture.agents, { agent_id: 'c', status: 'completed' }] });
  const set = h.$.state.set; let releaseB, startedB;
  const started = new Promise(r => { startedB = r; });
  let blocked = false;
  h.$.state.set = async (key, value) => {
    if (key.key === 'entryRevision' && !blocked) { blocked = true; startedB(); await new Promise(r => { releaseB = r; }); }
    return set(key, value);
  };
  const hit = id => h.host.dispatch('ui.message', { element: `directory_hit_${id}`, data: { action: 'open-agent' } });
  const b = hit('b'); await started;
  const a = hit('a'); await a;
  releaseB(); await b;
  assert.ok(nodes(await h.draw()).some(n => n.props.key === 'codex_title_a'));
});
