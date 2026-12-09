import { expect, mock, test } from 'claude-code/testing';

const paneKey = 'codex_subagent_activity';

for (const count of [0, 1, 120]) {
  test(`desktop opens a completed agent with ${count} saved messages`, async ($, on) => {
    mock.env(on, {});
    const clock = mock.clock(on);
    on('session.id', () => ({ value: 'offline-pane-history' }));
    on('session.cwd', () => ({ value: 'C:/offline-pane-test' }));

    const agent = { agent_id: 'history-agent', thread_id: '0198c652-2df1-7300-b773-04bb82d260d3', name: 'History agent', status: 'completed' };
    const sends = [];
    let revision = 1, liveEntries = [];
    const entries = Array.from({ length: count }, (_, index) => ({
      id: `message-${index}`,
      turn_id: `turn-${index}`,
      type: 'agentMessage',
      data: { text: `Saved message ${index + 1}\n\n${'paragraph section '.repeat(22).trimEnd()}` },
    }));
    on('process.run', (_$, event) => {
      const { operation, args } = JSON.parse(event.init.stdin);
      if (operation === 'ui_send') {
        sends.push(args);
        return { value: { exitCode: 0, stdout: JSON.stringify({ ...agent, delivery: 'started', final_reply_to_parent: true }), stderr: '' } };
      }
      const response = operation === 'ui_list' ? { agents: [agent] } :
        operation === 'ui_history' ? { entries, next_cursor: count > 1 ? 'older' : null } :
        { revision, ...(args.revision !== revision ? { entries: liveEntries, agent } : {}) };
      return { value: { exitCode: 0, stdout: JSON.stringify(response), stderr: '' } };
    });
    on('ui.open', { id: paneKey }, () => ({ value: { isPlaced: true } }));

    await $.command.run({ command: 'codex-agents' });
    const pane = await $.ui.mount({
      plugin: 'codex-subagents', surface: 'desktop', component: 'Pane', requestId: paneKey,
      props: { title: 'Codex', isFocused: true, bodyColumns: 80, placement: 'dock',
        scroll: { offset: 0, by: 0, bodyRows: 24, contentRows: 24, origin: { kind: 'person' } } },
      viewport: { columns: 80, rows: 26, isFullscreen: true },
    });
    try {
      const openKey = `directory_open_${agent.agent_id}`;
      expect(await pane.press({ key: openKey })).toEqual({ element: openKey });
      const composerKey = `codex_message_${agent.agent_id}_0`;
      const composer = await pane.findAll({ type: 'Input' });
      expect(composer.some(input => input.key === composerKey)).toBe(true);
      const buttons = await pane.findAll({ type: 'Button' });
      expect(buttons.find(button => button.key === `codex_copy_thread_id_${agent.agent_id}`)?.props.label.trim()).toBe('复制线程 ID');

      const markdown = await pane.findAll({ type: 'Markdown' });
      if (count) expect(markdown.some(node => node.props.text.includes(`Saved message ${count}\n`))).toBe(true);
      else expect(markdown).toHaveLength(0);

      const clients = await pane.findAll({ type: 'Client' });
      const sensors = clients.filter(node => node.key?.startsWith(`codex_band_part_${agent.agent_id}_`));
      if (count > 1) expect(sensors.length).toBeGreaterThan(1);
      else expect(sensors).toHaveLength(0);
      if (count > 1) {
        agent.status = 'running';
        // Let the recurring clock alone update the mounted pane. Cover both a
        // new message and growth of the same Markdown leaf after a tool call.
        const current = { id: 'active-reply', turn_id: 'active-turn', type: 'agentMessage', data: { text: '' } };
        liveEntries = [{ id: 'tool', turn_id: 'active-turn', type: 'commandExecution', data: { command: 'pwd' } }, current];
        for (const value of ['Working', 'Working on the next step']) {
          current.data.text = value;
          revision++;
          await clock.advance(1000);
          await clock.settle();
          const live = await pane.findAll({ type: 'Markdown' });
          expect(live.some(node => node.props.text === value)).toBe(true);
        }
      }
      if (!count) {
        const key = `codex_delivery_choice_${agent.agent_id}`;
        const checkbox = async () => (await pane.findAll({ type: 'Button' })).find(button => button.key === key);
        expect((await checkbox())?.props.label).toBe('☐ 最终回复');
        expect(await pane.press({ key })).toEqual({ element: key });
        expect((await checkbox())?.props.label).toBe('☑ 最终回复');
        expect(sends).toHaveLength(0);
        await pane.input({ key: composerKey, text: '整理后发给 Claude', kind: 'submit' });
        expect(sends).toEqual([{ target: agent.agent_id, message: '整理后发给 Claude', expected_turn_id: null, report_to_parent: true }]);
      }
    } finally {
      await pane.unmount();
    }
  });
}
