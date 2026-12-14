import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Hub } from '../hub/hub.js';
import { projectKey } from '../hub/persist.js';
import { serveHub } from '../hub/socket-server.js';
import type * as Spawn from '../hub/spawn.js';
import { ensureHub } from '../hub/spawn.js';
import { Delivery, startBranch } from './delivery.js';
import type { Context, Entry, Host } from './host.js';
import asyncPrompts from './index.js';

// Keep the real hub start. A test can hold or fail one start to simulate an outage.
vi.mock('../hub/spawn.js', async (original) => {
  const actual = await original<typeof Spawn>();
  return { ...actual, ensureHub: vi.fn(actual.ensureHub) };
});

const question = {
  title: 'Which shape?',
  background: 'The preview needs a shape.',
  blockedWork: 'Draw the preview.',
  options: [
    { id: 'circle', label: 'Round' },
    { id: 'square', label: 'Square' },
  ],
  recommendation: 'Square fits the grid.',
};

// Exercise the real hub and socket. Control only the OMP lifecycle and operator input.
function interactive(cwd: string, entries: Entry[] = []) {
  const tools = new Map<string, Parameters<Host['registerTool']>[0]>();
  const handlers = new Map<string, (event: unknown, ctx: Context) => void>();
  let command: Parameters<Host['registerCommand']>[1];
  let session = 'original';
  const ctx: Context = {
    cwd,
    mode: 'tui',
    hasUI: true,
    agent: { kind: 'main' },
    isIdle: () => true,
    sessionManager: { getBranch: () => entries, getSessionId: () => session },
    ui: {
      select: async (_, labels) => labels[0],
      input: async () => 'Keep this note.',
      confirm: async () => true,
      notify: vi.fn(),
    },
  };
  const sendMessage = vi.fn<Host['sendMessage']>((payload) => {
    entries.push({ type: 'custom_message', ...payload });
  });
  const host: Host = {
    arktype: (schema) => schema,
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (_, value) => {
      command = value;
    },
    on: (name, fn) => {
      handlers.set(name, fn as (event: unknown, ctx: Context) => void);
    },
    appendEntry: (customType, data) => {
      entries.push({ type: 'custom', customType, data });
    },
    sendMessage,
  };
  asyncPrompts(host);
  const emit = (type: string) => handlers.get(type)?.({ type }, ctx);
  const run = (name: string, input: unknown) =>
    tools.get(name)!.execute('test', input, undefined, undefined, ctx);
  return {
    ctx,
    host,
    emit,
    run,
    sendMessage,
    entries,
    answer: () => command.handler('', ctx),
    switchTo: (id: string) => {
      session = id;
      emit('session_switch');
    },
  };
}

let home: string;
let hub: Hub;
let stop: () => Promise<void>;
let agent = interactive('');
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ap-o-')));
  vi.stubEnv('ASYNC_PROMPTS_HOME', home);
  vi.stubEnv('ASYNC_PROMPTS_OPEN', '0');
  hub = new Hub({ home, port: 0, webRoot: undefined });
  await hub.start();
  stop = await serveHub(hub, join(home, 'hub.sock'));
  agent = interactive(home);
});
afterEach(async () => {
  agent.emit('session_shutdown');
  await stop();
  await hub.close();
  vi.unstubAllEnvs();
  vi.mocked(ensureHub).mockReset();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

async function post() {
  const posted = await agent.run('ask_async', question);
  expect(posted.content[0]?.text).not.toContain('#code=');
  const { id } = posted.details;
  const store = hub.project(projectKey(home))!.store;
  expect(store.get(id)?.title).toBe(question.title);
  return { id, store, revision: store.get(id)!.thread[0]!.id };
}

it('returns before a decision, rejects model answers and accepts an explicit terminal choice and note', async () => {
  const { id, store, revision } = await post();
  await expect(agent.run('question_update', { id, revision, answer: 'square' })).rejects.toThrow();
  await expect(agent.run('ask_async', { ...question, op: 'answer', id })).rejects.toThrow();
  expect(store.get(id)?.thread).toHaveLength(1);
  agent.ctx.ui.confirm = async () => false;
  await agent.answer();
  expect(store.get(id)?.thread).toHaveLength(1);
  agent.ctx.ui.confirm = async () => true;
  await agent.answer();
  await vi.waitFor(() => expect(store.get(id)?.thread.at(-1)?.delivery).toBe('delivered'));
  expect(agent.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      details: expect.objectContaining({
        id,
        choice: { id: 'circle', label: 'Round' },
        submission: expect.objectContaining({
          note: 'Keep this note.',
          revision,
          answers: [{ fieldId: 'choice', value: 'circle' }],
        }),
      }),
    }),
    { triggerTurn: true },
  );
});

it('keeps a terminal discussion separate from a subsequent free-text answer', async () => {
  const { id, revision } = (
    await agent.run('ask_async', {
      title: 'Name the report',
      background: 'It needs a title.',
      kind: 'question',
      blockedWork: 'Save report',
      independentWork: 'Calculate totals',
    })
  ).details;
  const store = hub.project(projectKey(home))!.store;
  const select = vi.fn<Context['ui']['select']>(async (_, labels) => labels[0]);
  select
    .mockImplementationOnce(async (_, labels) => labels[0])
    .mockResolvedValueOnce('Ask for details');
  agent.ctx.ui.select = select;
  agent.ctx.ui.input = async () => 'What period?';
  await agent.answer();
  await vi.waitFor(() =>
    expect(agent.sendMessage.mock.calls[0]?.[0].details).toMatchObject({
      kind: 'clarification',
      text: 'What period?',
      id,
      revision,
    }),
  );
  expect(store.get(id)?.resolution.state).toBe('open');
  await agent.run('question_update', { id, revision, reply: 'Full year' });
  agent.ctx.ui.input = async (label) => (label.startsWith('Optional') ? '' : 'Annual totals');
  await agent.answer();
  expect(select.mock.calls.at(-1)?.[0]).toContain('OMP: Full year');
  await vi.waitFor(() =>
    expect(agent.sendMessage.mock.calls[1]?.[0].details).toMatchObject({
      kind: 'decision',
      id,
      submission: { answers: [{ fieldId: 'answer', value: 'Annual totals' }] },
    }),
  );
});

it('submits multiple picks and a custom choice only after review, leaving the first card open', async () => {
  const { store, id: first } = await post();
  const { id } = (
    await agent.run('ask_async', {
      ...question,
      title: 'Which layers?',
      kind: 'multi_choice',
      allowOther: true,
    })
  ).details;
  const choices = ['circle: Round', 'square: Square', 'Other', 'Review selections'];
  agent.ctx.ui.select = async (title, labels) => {
    if (title === 'asyncPrompts') return labels.find((l) => l.includes('layers'));
    const pick = choices.shift();
    expect(labels).toContain(pick);
    return pick;
  };
  agent.ctx.ui.input = async (label) => (label.startsWith('Other') ? 'Triangle' : 'Keep all');
  await agent.answer();
  await vi.waitFor(() =>
    expect(agent.sendMessage.mock.calls[0]?.[0].details).toMatchObject({
      kind: 'decision',
      id,
      submission: {
        answers: [{ fieldId: 'choice', value: ['circle', 'square'], other: 'Triangle' }],
        note: 'Keep all',
      },
    }),
  );
  expect(store.get(first)?.resolution.state).toBe('open');
  expect(store.get(id)?.resolution.state).toBe('resolved');
});

it('does not treat a cancelled multiple selection or a stale terminal confirmation as an answer', async () => {
  const { id, revision } = (await agent.run('ask_async', { ...question, kind: 'multi_choice' }))
    .details;
  const store = hub.project(projectKey(home))!.store;
  agent.ctx.ui.select = async (_, labels) =>
    labels.includes('Review selections') ? undefined : labels[0];
  await agent.answer();
  expect(store.get(id)?.thread).toHaveLength(1);
  agent.ctx.ui.select = async (_, labels) =>
    labels.includes('Review selections') ? 'Review selections' : labels[0];
  agent.ctx.ui.confirm = async () => {
    store.humanReply(id, { revision, clientId: 'browser', choices: ['square'] });
    return true;
  };
  await expect(agent.answer()).rejects.toThrow();
  await vi.waitFor(() => expect(agent.sendMessage).toHaveBeenCalledTimes(1));
  expect(store.get(id)?.thread.at(-1)?.submission?.answers).toEqual([
    { fieldId: 'choice', value: ['square'] },
  ]);
});

it('refuses a choice without options and a free text question with choices', async () => {
  await expect(agent.run('ask_async', { ...question, options: undefined })).rejects.toThrow();
  await expect(agent.run('ask_async', { ...question, kind: 'question' })).rejects.toThrow();
  expect(hub.project(projectKey(home))).toBeUndefined();
});

it('posts option ids that contain a dot and delivers the chosen id', async () => {
  const { id, revision } = (
    await agent.run('ask_async', {
      ...question,
      title: 'Which license?',
      options: [
        { id: 'mit', label: 'MIT' },
        { id: 'apache-2.0', label: 'Apache-2.0' },
      ],
    })
  ).details;
  const store = hub.project(projectKey(home))!.store;
  store.humanReply(id, { revision, clientId: 'browser', choices: ['apache-2.0'] });
  await vi.waitFor(() =>
    expect(agent.sendMessage.mock.calls[0]?.[0].details).toMatchObject({
      kind: 'decision',
      id,
      choice: { id: 'apache-2.0', label: 'Apache-2.0' },
      submission: { answers: [{ fieldId: 'choice', value: 'apache-2.0' }] },
    }),
  );
});

it('keeps a clarification open and treats withdrawal as no decision', async () => {
  const { id, store, revision } = await post();
  agent.ctx.isIdle = () => false;
  store.humanReply(id, { text: 'Why a square?', revision, clientId: 'clarify' });
  await vi.waitFor(() =>
    expect(agent.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('not a decision') }),
      { deliverAs: 'aside' },
    ),
  );
  await agent.run('question_update', { id, revision, reply: 'It aligns to the grid.' });
  expect(store.get(id)?.thread.at(-1)?.text).toBe('It aligns to the grid.');
  await agent.run('question_update', { id, revision, withdraw: true });
  expect(() => store.humanReply(id, { revision, clientId: 'late', choices: ['circle'] })).toThrow();
  expect(agent.sendMessage).toHaveBeenCalledTimes(1);
});

it('keeps an offline answer with the original session, including after extension restart', async () => {
  const { id, store, revision } = await post();
  const original = agent.entries.slice();
  agent.switchTo('second');
  await agent.answer();
  expect(agent.ctx.ui.notify).toHaveBeenCalledWith('No open questions.', 'info');
  store.humanReply(id, { choices: ['square'], revision, clientId: 'offline' });
  agent.emit('session_shutdown');
  expect(agent.sendMessage).not.toHaveBeenCalled();
  agent = interactive(home, original);
  agent.emit('session_start');
  await vi.waitFor(() => expect(store.get(id)?.thread.at(-1)?.delivery).toBe('delivered'));
  expect(agent.sendMessage).toHaveBeenCalledTimes(1);
});

it('confirms a lost receipt only from a matching entry on the restored branch', async () => {
  const { id, store, revision } = await post();
  agent.sendMessage.mockImplementation(() => undefined);
  store.humanReply(id, { choices: ['circle'], clientId: 'saved', revision });
  await vi.waitFor(() => expect(agent.sendMessage).toHaveBeenCalledTimes(1));
  const payload = agent.sendMessage.mock.calls[0]![0];
  agent.emit('session_shutdown');
  const entries = agent.entries.slice();
  entries.push({
    type: 'custom_message',
    customType: payload.customType,
    details: { ...payload.details, id: 'different' },
  });
  agent = interactive(home, entries);
  agent.emit('session_start');
  await agent.answer();
  expect(store.get(id)?.thread.at(-1)?.delivery).toBe('pushed');
  expect(agent.sendMessage).not.toHaveBeenCalled();
  agent.emit('session_shutdown');
  entries.push({ type: 'custom_message', ...payload });
  agent = interactive(home, entries);
  agent.emit('session_start');
  await vi.waitFor(() => expect(store.get(id)?.thread.at(-1)?.delivery).toBe('delivered'));
  expect(agent.sendMessage).not.toHaveBeenCalled();
});

it('does not submit a decision from a different branch or an obsolete terminal dialog', async () => {
  const { id, store } = await post();
  agent.ctx.ui.confirm = async () => {
    agent.emit('session_tree');
    return true;
  };
  await expect(agent.answer()).rejects.toThrow();
  await agent.answer();
  expect(agent.ctx.ui.notify).toHaveBeenCalledWith('No open questions.', 'info');
  expect(store.get(id)?.thread).toHaveLength(1);
});

it('requires a matching journal event, not a send call, and respects an explicit stop', async () => {
  vi.useFakeTimers();
  const token = startBranch(agent.host);
  const delivery = new Delivery(agent.host, agent.ctx, token);
  agent.entries.push({ type: 'message', message: { role: 'assistant', stopReason: 'aborted' } });
  agent.sendMessage.mockReset();
  agent.sendMessage.mockImplementation(() => undefined);
  const reply = {
    id: 'item',
    questionId: 'question',
    revision: 'first',
    title: 'Pick',
    blockedWork: 'Draw',
    kind: 'decision' as const,
    eventId: 'event',
    submission: {
      revision: 'first',
      clientId: 'submission',
      answers: [{ fieldId: 'choice', value: 'a' }],
    },
  };
  const missing = expect(delivery.accept(reply)).rejects.toThrow('No OMP receipt');
  expect(agent.sendMessage.mock.calls[0]?.[1]).toEqual({ triggerTurn: false });
  await vi.advanceTimersByTimeAsync(15000);
  await missing;
  agent.entries.push({ type: 'custom_message', ...agent.sendMessage.mock.calls[0]![0] });
  await delivery.accept(reply);
  expect(agent.sendMessage).toHaveBeenCalledTimes(1);
  startBranch(agent.host);
  await expect(delivery.accept(reply)).rejects.toThrow('Inactive OMP branch');
});

it('reconnects after a hub outage to the same store and delivers an answer saved meanwhile once', async () => {
  const first = await post();
  const second = await post();
  first.store.humanReply(first.id, {
    choices: ['circle'],
    revision: first.revision,
    clientId: 'before',
  });
  await vi.waitFor(() =>
    expect(first.store.get(first.id)?.thread.at(-1)?.delivery).toBe('delivered'),
  );
  let requested!: () => void;
  const asked = new Promise<void>((resolve) => {
    requested = resolve;
  });
  let release!: () => void;
  const restarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The extension asks for a hub. Hold it until the test starts the hub again.
  vi.mocked(ensureHub).mockImplementationOnce(async (dir) => {
    requested();
    await restarted;
    return join(dir, 'hub.sock');
  });
  await stop();
  await asked;
  second.store.humanReply(second.id, {
    choices: ['square'],
    revision: second.revision,
    clientId: 'during',
  });
  expect(agent.sendMessage).toHaveBeenCalledTimes(1);
  stop = await serveHub(hub, join(home, 'hub.sock'));
  release();
  await vi.waitFor(() =>
    expect(second.store.get(second.id)?.thread.at(-1)?.delivery).toBe('delivered'),
  );
  expect(agent.sendMessage.mock.calls.map(([payload]) => payload.details)).toEqual([
    expect.objectContaining({ id: first.id }),
    expect.objectContaining({ id: second.id }),
  ]);
  expect(agent.ctx.ui.notify).not.toHaveBeenCalledWith(
    expect.stringContaining('disconnected'),
    'warning',
  );
  expect(hub.project(projectKey(home))?.store).toBe(first.store);
});

it('reports a hub that does not come back and reconnects through /questions', async () => {
  const { id, store, revision } = await post();
  vi.mocked(ensureHub).mockRejectedValueOnce(new Error('the asyncPrompts hub did not answer'));
  await stop();
  await vi.waitFor(() =>
    expect(agent.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining('asyncPrompts disconnected'),
      'warning',
    ),
  );
  store.humanReply(id, { choices: ['square'], revision, clientId: 'while-down' });
  expect(agent.sendMessage).not.toHaveBeenCalled();
  stop = await serveHub(hub, join(home, 'hub.sock'));
  await agent.answer();
  await vi.waitFor(() => expect(store.get(id)?.thread.at(-1)?.delivery).toBe('delivered'));
  expect(agent.sendMessage).toHaveBeenCalledTimes(1);
});

it('refuses a browser submission after a terminal answer and keeps the terminal answer', async () => {
  const { id, store, revision } = await post();
  await agent.answer();
  await vi.waitFor(() => expect(store.get(id)?.thread.at(-1)?.delivery).toBe('delivered'));
  const terminal = store.get(id)?.thread.at(-1);
  expect(() =>
    store.submit(id, {
      revision,
      clientId: 'browser',
      answers: [{ fieldId: 'choice', value: 'square' }],
    }),
  ).toThrow('already answered');
  expect(store.get(id)?.thread.at(-1)).toEqual(terminal);
  expect(store.get(id)?.thread.filter((message) => message.submission)).toHaveLength(1);
  expect(agent.sendMessage).toHaveBeenCalledTimes(1);
});

it('delivers a decision to a busy session beside the current turn', async () => {
  const { id, store, revision } = await post();
  agent.ctx.isIdle = () => false;
  store.humanReply(id, { choices: ['square'], revision, clientId: 'busy' });
  await vi.waitFor(() => expect(store.get(id)?.thread.at(-1)?.delivery).toBe('delivered'));
  expect(agent.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      details: expect.objectContaining({
        id,
        kind: 'decision',
        choice: { id: 'square', label: 'Square' },
      }),
    }),
    { deliverAs: 'aside' },
  );
});
