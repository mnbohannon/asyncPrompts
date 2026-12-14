import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Inbox } from '../core/inbox.js';
import type { ToolName } from '../mcp/tools.js';
import { PNG } from '../test/fixtures.js';
import { AttachAbandoned, displayPath, type Hello, Hub, UNREADABLE_MESSAGE } from './hub.js';
import { projectKey } from './persist.js';
import type { SessionTransport } from './session.js';

/** A thin server stand-in: records what the hub pushes to it. */
class FakeTransport implements SessionTransport {
  readonly pushes: { content: string; meta: Record<string, string> }[] = [];
  wasClosed = false;
  async push(content: string, meta: Record<string, string>): Promise<void> {
    this.pushes.push({ content, meta });
  }
  close(): void {
    this.wasClosed = true;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 10));

let home: string;
let folder: string;
const hubs: Hub[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ap-hub-home-'));
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ap-hub-proj-')));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(hubs.splice(0).map((h) => h.close()));
});

async function startHub(options: Partial<ConstructorParameters<typeof Hub>[0]> = {}) {
  const hub = new Hub({ home, port: 0, webRoot: undefined, ...options });
  hubs.push(hub);
  await hub.start();
  return hub;
}

const hello = (over: Partial<Hello> = {}): Hello => ({
  protocol: 2,
  sessionId: randomUUID(),
  pid: 1000,
  parentPid: 2000,
  cwd: folder,
  roots: [folder],
  delivery: 'auto',
  sessionName: 'demo',
  allowOpen: false,
  ...over,
});

async function call(
  hub: Hub,
  sessionId: string,
  name: ToolName,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const result: CallToolResult = await hub.call(
    sessionId,
    name,
    args,
    new AbortController().signal,
    [folder],
  );
  const first = result.content[0];
  return { text: first?.type === 'text' ? first.text : '', isError: result.isError ?? false };
}

const card = (id: string, title = `Question ${id}?`) => ({
  items: [
    {
      id,
      kind: 'question',
      title,
      background: 'Context for a cold reader.',
      priority: 'P2',
      priority_reason: 'Test card.',
    },
  ],
});

describe('Hub', () => {
  it('cards survive a hub restart', async () => {
    const first = await startHub();
    const a = await first.attach(hello(), new FakeTransport());
    expect((await call(first, a.sessionId, 'ask', card('db'))).isError).toBe(false);
    await first.close();

    const second = await startHub();
    const b = await second.attach(hello(), new FakeTransport());
    expect(b.projectKey).toBe(a.projectKey);
    const listed = await call(second, b.sessionId, 'list_items');
    expect(listed.text).toContain('db');
    expect(listed.text).toContain('(asked by an earlier session)');
  });

  it('a message from the prompt bar goes to the most recently active session, or the one picked', async () => {
    let now = 1_000;
    const hub = await startHub({ now: () => now });
    const ta = new FakeTransport();
    const tb = new FakeTransport();
    const a = await hub.attach(hello({ parentPid: 1 }), ta);
    now = 2_000;
    const b = await hub.attach(hello({ parentPid: 2 }), tb);
    now = 3_000;
    await call(hub, a.sessionId, 'ask', card('db')); // a is the latest now
    const project = hub.project(a.projectKey);
    expect(hub.projects()[0]?.sessions.map((s) => s.id)).toEqual([a.sessionId, b.sessionId]);
    expect(hub.projects()[0]?.sessions[0]).toMatchObject({ startedAt: 1_000, lastActiveAt: 3_000 });

    const sent = project?.prompt('Add CSV export', undefined, 'c1');
    await tick();
    expect(sent?.item).toMatchObject({ kind: 'prompt', owner: a.sessionId });
    expect(ta.pushes).toHaveLength(1);
    expect(ta.pushes[0]?.content).toContain('Message from the human');
    expect(ta.pushes[0]?.meta).toMatchObject({ item_id: sent?.item.id, kind: 'prompt' });
    expect(tb.pushes).toHaveLength(0);
    // Not a card to answer: the needs / working counts leave it out.
    expect(hub.projects()[0]).toMatchObject({ needs: 1, working: 0 });

    project?.prompt('Run the tests', b.sessionId, 'c2');
    await tick();
    expect(tb.pushes).toHaveLength(1);
    expect(() => project?.prompt('x', 'not-a-session', 'c3')).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );
    hub.detach(a.sessionId);
    hub.detach(b.sessionId);
    expect(() => project?.prompt('x', undefined, 'c4')).toThrow(
      expect.objectContaining({ code: 'invalid_state' }),
    );
  });

  it('two sessions in one folder share the project; an answer is pushed only to the poster', async () => {
    const hub = await startHub();
    const ta = new FakeTransport();
    const tb = new FakeTransport();
    const a = await hub.attach(hello({ parentPid: 1 }), ta);
    const b = await hub.attach(hello({ parentPid: 2 }), tb);
    expect(b.projectKey).toBe(a.projectKey);
    expect(a.projectKey).toBe(projectKey(folder));
    await call(hub, a.sessionId, 'ask', card('db'));
    const store = hub.project(a.projectKey)?.store;
    expect((await call(hub, b.sessionId, 'list_items')).text).toContain('db');

    store?.humanReply('db', { text: 'Postgres' });
    await tick();
    expect(ta.pushes).toHaveLength(1);
    expect(ta.pushes[0]?.meta).toMatchObject({ item_id: 'db' });
    expect(ta.pushes[0]?.content).toContain('Postgres');
    expect(tb.pushes).toHaveLength(0);
    expect(store?.get('db')?.thread.at(-1)?.delivery).toBe('pushed');
  });

  it('the poster gone: the answer waits; a new session gets it from get_updates and owns the card after', async () => {
    const hub = await startHub();
    const ta = new FakeTransport();
    const a = await hub.attach(hello(), ta);
    await call(hub, a.sessionId, 'ask', card('db'));
    hub.detach(a.sessionId);
    const tb = new FakeTransport();
    const b = await hub.attach(hello(), tb);
    const store = hub.project(b.projectKey)?.store;

    store?.humanReply('db', { text: 'Postgres' });
    await tick();
    expect(ta.pushes).toHaveLength(0);
    expect(tb.pushes).toHaveLength(0); // never pushed into a conversation that didn't ask
    expect(store?.get('db')?.thread.at(-1)?.delivery).toBe('pending');

    const updates = await call(hub, b.sessionId, 'get_updates');
    expect(updates.text).toContain('Postgres');
    expect(updates.text).toContain('(asked by an earlier session)');
    expect(store?.get('db')?.owner).toBe(b.sessionId);

    store?.humanReply('db', { text: 'and managed' });
    await tick();
    expect(tb.pushes).toHaveLength(1);
  });

  it('a get_updates released by detach takes nothing; the answer waits for the next session', async () => {
    const hub = await startHub();
    const c = await hub.attach(hello({ delivery: 'poll', parentPid: 3 }), new FakeTransport());
    const a = await hub.attach(hello({ delivery: 'poll', parentPid: 1 }), new FakeTransport());
    await call(hub, c.sessionId, 'ask', card('db'));
    const store = hub.project(a.projectKey)?.store;
    const waiting = call(hub, a.sessionId, 'get_updates', { wait_seconds: 30 });
    await tick();
    store?.humanReply('db', { text: 'Postgres' }); // C's own answer: A keeps waiting
    await tick();
    hub.detach(c.sessionId); // the card is an orphan now, and A's wait wakes...
    hub.detach(a.sessionId); // ...but A leaves in the same tick
    expect((await waiting).text).not.toContain('Postgres');
    expect(store?.get('db')?.thread.at(-1)?.delivery).toBe('pending');
    expect(store?.get('db')?.owner).toBe(c.sessionId);

    const b = await hub.attach(hello(), new FakeTransport());
    expect((await call(hub, b.sessionId, 'get_updates')).text).toContain('Postgres');
    expect(store?.get('db')?.owner).toBe(b.sessionId);
  });

  it('a session blocked in get_updates gets answers orphaned when their poster leaves', async () => {
    const hub = await startHub();
    const c = await hub.attach(hello({ delivery: 'poll', parentPid: 3 }), new FakeTransport());
    const b = await hub.attach(hello({ delivery: 'poll', parentPid: 2 }), new FakeTransport());
    await call(hub, c.sessionId, 'ask', card('db'));
    const store = hub.project(b.projectKey)?.store;
    const waiting = call(hub, b.sessionId, 'get_updates', { wait_seconds: 30 });
    await tick();
    store?.humanReply('db', { text: 'Postgres' });
    await tick();
    hub.detach(c.sessionId);
    const got = await waiting;
    expect(got.text).toContain('Postgres');
    expect(got.text).toContain('(asked by an earlier session)');
    expect(store?.get('db')?.owner).toBe(b.sessionId);
  });

  it('an answer given before the wait, on a card orphaned during it, comes marked', async () => {
    const hub = await startHub();
    const a = await hub.attach(hello({ delivery: 'poll', parentPid: 1 }), new FakeTransport());
    const b = await hub.attach(hello({ delivery: 'poll', parentPid: 2 }), new FakeTransport());
    await call(hub, a.sessionId, 'ask', card('plan'));
    const store = hub.project(a.projectKey)?.store;
    store?.humanReply('plan', { text: 'Ship it' }); // A's own, undelivered: A is still here
    await call(hub, b.sessionId, 'list_items'); // B's first result (the one-time note) is spent
    const waiting = call(hub, b.sessionId, 'get_updates', { wait_seconds: 30 });
    await tick();
    hub.detach(a.sessionId);
    const got = await waiting;
    expect(got.text).toContain('Ship it');
    expect(got.text).toMatch(/\[plan\].*\(asked by an earlier session\)/);
    expect(store?.get('plan')?.owner).toBe(b.sessionId);
  });

  it("ask with another session's id never adopts it, live or gone", async () => {
    const hub = await startHub();
    const a = await hub.attach(hello({ delivery: 'poll', parentPid: 1 }), new FakeTransport());
    await call(hub, a.sessionId, 'ask', card('plan'));
    hub.detach(a.sessionId);
    const store = hub.project(a.projectKey)?.store;
    store?.humanReply('plan', { text: 'Ship it' });
    const b = await hub.attach(hello({ delivery: 'poll', parentPid: 2 }), new FakeTransport());
    const r = await call(hub, b.sessionId, 'ask', card('plan', 'Something else?'));
    expect(r.isError).toBe(true);
    expect(r.text).toContain('list_items');
    expect(r.text).not.toContain('Ship it');
    expect(store?.get('plan')).toMatchObject({ owner: a.sessionId, title: 'Question plan?' });
    expect(store?.get('plan')?.thread.at(-1)?.delivery).toBe('pending');
  });

  it('the page is told when sessions come and go (cards of a gone owner)', async () => {
    const hub = await startHub();
    const a = await hub.attach(hello({ parentPid: 1 }), new FakeTransport());
    const project = hub.project(a.projectKey);
    const changed = vi.fn();
    project?.onLiveChange(changed);
    const b = await hub.attach(hello({ parentPid: 2 }), new FakeTransport());
    expect(changed).toHaveBeenCalledTimes(1);
    expect(project?.isLive(b.sessionId)).toBe(true);
    hub.detach(b.sessionId);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(project?.isLive(b.sessionId)).toBe(false);
  });

  it('the same session id attaching again replaces its link in place', async () => {
    const hub = await startHub();
    const sessionId = randomUUID();
    const ta = new FakeTransport();
    const a = await hub.attach(hello({ sessionId, parentPid: 1 }), ta);
    await hub.attach(hello({ parentPid: 3 }), new FakeTransport()); // another session
    const project = hub.project(a.projectKey);
    hub.activity({ claudePid: 1 }, 'busy'); // Claude is mid-turn
    const changed = vi.fn();
    project?.onLiveChange(changed);
    const wake = vi.spyOn(Inbox.prototype, 'wake');
    const tb = new FakeTransport();
    const b = await hub.attach(hello({ sessionId, parentPid: 1 }), tb);
    expect(b.sessionId).toBe(sessionId);
    expect(ta.wasClosed).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(project?.sessions.size).toBe(2);
    const link = [...(project?.sessions ?? [])].find((l) => l.id === sessionId);
    expect(link?.transport).toBe(tb);
    expect(link?.activity.canPush).toBe(false); // still busy: answers are held
    // The old connection closing late leaves the session attached.
    hub.detach(sessionId, ta);
    expect(project?.isLive(sessionId)).toBe(true);
    hub.detach(sessionId, tb);
    expect(project?.isLive(sessionId)).toBe(false);
  });

  it('a takeover while Claude is idle (hooked) keeps holding answers on a tool call', async () => {
    const hub = await startHub();
    const sessionId = randomUUID();
    const a = await hub.attach(hello({ sessionId, parentPid: 1 }), new FakeTransport());
    hub.activity({ claudePid: 1 }, 'idle'); // hooks are installed; Claude is idle
    await hub.attach(hello({ sessionId, parentPid: 1 }), new FakeTransport());
    const project = hub.project(a.projectKey);
    const link = [...(project?.sessions ?? [])].find((l) => l.id === sessionId);
    expect(link?.activity.hooked).toBe(true);
    expect(link?.activity.state).toBe('idle');
    link?.activity.busy('tool'); // Claude calls a tool mid-turn
    expect(link?.activity.canPush).toBe(false); // an answer is held
  });

  it('an attach whose connection closed meanwhile neither attaches nor replaces', async () => {
    const hub = await startHub();
    const sessionId = randomUUID();
    const tb = new FakeTransport();
    const b = await hub.attach(hello({ sessionId }), tb);
    const project = hub.project(b.projectKey);
    const gone: SessionTransport = { push: async () => {}, closed: () => true };
    await expect(hub.attach(hello({ sessionId }), gone)).rejects.toBeInstanceOf(AttachAbandoned);
    await expect(hub.attach(hello(), gone)).rejects.toBeInstanceOf(AttachAbandoned);
    expect(tb.wasClosed).toBe(false);
    expect(project?.sessions.size).toBe(1);
    const link = [...(project?.sessions ?? [])].find((l) => l.id === sessionId);
    expect(link?.transport).toBe(tb);
  });

  it('the same session id attaching from another folder leaves the first one', async () => {
    const hub = await startHub();
    const sessionId = randomUUID();
    const ta = new FakeTransport();
    const a = await hub.attach(hello({ sessionId }), ta);
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'ap-hub-proj2-')));
    const b = await hub.attach(
      hello({ sessionId, cwd: other, roots: [other] }),
      new FakeTransport(),
    );
    expect(b.projectKey).not.toBe(a.projectKey);
    expect(ta.wasClosed).toBe(true);
    expect(hub.project(a.projectKey)?.isLive(sessionId)).toBe(false);
    expect(hub.project(b.projectKey)?.isLive(sessionId)).toBe(true);
  });

  it('a call with bad arguments or an unknown tool is an error result', async () => {
    const hub = await startHub();
    const a = await hub.attach(hello(), new FakeTransport());
    const bad = await call(hub, a.sessionId, 'ask', { items: 'nope' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('items');
    const unknown = await call(hub, a.sessionId, 'nope' as ToolName);
    expect(unknown).toEqual({ isError: true, text: 'Unknown tool "nope".' });
    await expect(
      hub.call('no-such-session', 'list_items', {}, new AbortController().signal, []),
    ).rejects.toThrow('unknown session');
  });

  it('same id from two live sessions: the second is a conflict', async () => {
    const hub = await startHub();
    const a = await hub.attach(hello({ parentPid: 1 }), new FakeTransport());
    const b = await hub.attach(hello({ parentPid: 2 }), new FakeTransport());
    const store = hub.project(a.projectKey)?.store;

    await call(hub, a.sessionId, 'ask', card('db', 'From A?'));
    const second = await call(hub, b.sessionId, 'ask', card('db', 'From B?'));
    expect(second.isError).toBe(true);
    expect(second.text).toContain('list_items');
    expect(store?.get('db')).toMatchObject({ owner: a.sessionId, title: 'From A?' });

    // At once: exactly one wins, and the card is whole.
    const [x, y] = await Promise.all([
      call(hub, a.sessionId, 'ask', card('race', 'From A?')),
      call(hub, b.sessionId, 'ask', card('race', 'From B?')),
    ]);
    expect([x.isError, y.isError].sort()).toEqual([false, true]);
    const loser = x.isError ? x : y;
    expect(loser.text).toContain('list_items');
    const winner = x.isError ? b.sessionId : a.sessionId;
    expect(store?.get('race')).toMatchObject({
      owner: winner,
      title: winner === a.sessionId ? 'From A?' : 'From B?',
    });
  });

  it('idle exit fires 30 min after the last detach with no streams', async () => {
    const onIdleExit = vi.fn();
    const hub = await startHub({ onIdleExit });
    const a = await hub.attach(hello(), new FakeTransport());
    vi.useFakeTimers();
    hub.detach(a.sessionId);
    vi.advanceTimersByTime(29 * 60_000);
    expect(onIdleExit).not.toHaveBeenCalled();
    // A session that comes and goes restarts the clock.
    const b = await hub.attach(hello(), new FakeTransport());
    vi.advanceTimersByTime(10 * 60_000);
    hub.detach(b.sessionId);
    vi.advanceTimersByTime(29 * 60_000);
    expect(onIdleExit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2 * 60_000);
    expect(onIdleExit).toHaveBeenCalledTimes(1);
  });

  it('an open tab holds off idle exit', async () => {
    const onIdleExit = vi.fn();
    const hub = await startHub({ onIdleExit, idleExitMs: 100 });
    const a = await hub.attach(hello(), new FakeTransport());
    const link = new URL(hub.shareUrl(a.projectKey));
    const code = new URLSearchParams(link.hash.slice(1)).get('code');
    const session = await fetch(`${link.origin}/api/session`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const { token } = (await session.json()) as { token: string };
    const ac = new AbortController();
    const stream = await fetch(`${link.origin}/api/p/${a.projectKey}/events?token=${token}`, {
      signal: ac.signal,
    });
    expect(stream.status).toBe(200);
    await stream.body?.getReader().read(); // the snapshot: the tab is connected
    hub.detach(a.sessionId);
    await new Promise((r) => setTimeout(r, 350));
    expect(onIdleExit).not.toHaveBeenCalled();
    ac.abort();
    await new Promise((r) => setTimeout(r, 350));
    expect(onIdleExit).toHaveBeenCalledTimes(1);
  });

  it('activity matched by claudePid, else by unique cwd, else ignored', async () => {
    const hub = await startHub();
    const a = await hub.attach(hello({ parentPid: 100, cwd: '/x' }), new FakeTransport());
    const b = await hub.attach(hello({ parentPid: 200, cwd: '/y' }), new FakeTransport());
    const c = await hub.attach(hello({ parentPid: 300, cwd: '/y' }), new FakeTransport());
    const sessions = [...(hub.project(a.projectKey)?.sessions ?? [])];
    const state = (id: string) => sessions.find((s) => s.id === id)?.activity.state;

    hub.activity({ claudePid: 100, cwd: '/elsewhere' }, 'busy');
    expect(state(a.sessionId)).toBe('busy');
    hub.activity({ claudePid: 999, cwd: '/x' }, 'idle'); // no pid match: the one session in /x
    expect(state(a.sessionId)).toBe('idle');
    hub.activity({ cwd: '/y' }, 'busy'); // two sessions in /y: ambiguous
    hub.activity({ claudePid: 999, cwd: '/nowhere' }, 'busy');
    expect([state(b.sessionId), state(c.sessionId)]).toEqual(['unknown', 'unknown']);
    hub.activity({ claudePid: 300, cwd: '/y' }, 'busy');
    expect([state(b.sessionId), state(c.sessionId)]).toEqual(['unknown', 'busy']);
  });

  it("an unreadable state.json: tools return the can't-read message; the file is unchanged", async () => {
    const dir = join(home, 'projects', projectKey(folder));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'state.json');
    writeFileSync(file, '{"schema": 99, "items": []}');
    const before = readFileSync(file);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const hub = await startHub();
      const a = await hub.attach(hello(), new FakeTransport());
      expect(errors).toHaveBeenCalled(); // logged (to hub.log, via stderr)
      for (const name of ['ask', 'list_items', 'get_updates'] as const) {
        const r = await call(hub, a.sessionId, name, name === 'ask' ? card('db') : {});
        expect(r).toEqual({ isError: true, text: UNREADABLE_MESSAGE });
      }
      expect(hub.project(a.projectKey)?.store.list()).toEqual([]);
      await hub.close();
    } finally {
      errors.mockRestore();
    }
    expect(UNREADABLE_MESSAGE).toBe(
      "asyncPrompts can't read its saved cards for this folder (see hub.log)",
    );
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("a schema-1 state.json with malformed cards: the can't-read message; the file is unchanged", async () => {
    const dir = join(home, 'projects', projectKey(folder));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'state.json');
    writeFileSync(
      file,
      JSON.stringify({ schema: 1, seq: 1, path: folder, items: [{ id: 'x', thread: 7 }] }),
    );
    const before = readFileSync(file);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const hub = await startHub();
      const a = await hub.attach(hello(), new FakeTransport());
      expect(await call(hub, a.sessionId, 'list_items')).toEqual({
        isError: true,
        text: UNREADABLE_MESSAGE,
      });
      await hub.close();
    } finally {
      errors.mockRestore();
    }
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('a session attaching makes no folder for the project; the first save does', async () => {
    const hub = await startHub();
    const a = await hub.attach(hello(), new FakeTransport());
    const dir = join(home, 'projects', a.projectKey);
    expect(existsSync(dir)).toBe(false);
    await call(hub, a.sessionId, 'list_items');
    expect(existsSync(dir)).toBe(false);
    await call(hub, a.sessionId, 'ask', card('db'));
    await hub.close(); // flushes the save
    expect(existsSync(join(dir, 'state.json'))).toBe(true);
    expect(existsSync(join(dir, 'blobs'))).toBe(true);
  });

  it("a resolved card pruned on load takes its image's blob with it", async () => {
    let t = 1_000_000;
    const now = () => t;
    writeFileSync(join(folder, 'shot.png'), PNG);
    const first = await startHub({ now });
    const a = await first.attach(hello(), new FakeTransport());
    const withImage = card('img');
    const ask = await call(first, a.sessionId, 'ask', {
      items: [{ ...withImage.items[0], attachments: ['shot.png'] }],
    });
    expect(ask.isError).toBe(false);
    const store = first.project(a.projectKey)?.store;
    const blob = store?.get('img')?.thread[0]?.attachments?.[0]?.id ?? '';
    const blobFile = join(home, 'projects', a.projectKey, 'blobs', blob);
    expect(existsSync(blobFile)).toBe(true);
    await call(first, a.sessionId, 'resolve', { item_id: 'img', action: 'propose' });
    store?.resolve('img', 'human', 'accept');
    await first.close();

    t += 31 * 24 * 3600_000;
    const second = await startHub({ now });
    const b = await second.attach(hello(), new FakeTransport());
    expect(second.project(b.projectKey)?.store.list()).toEqual([]);
    expect(existsSync(blobFile)).toBe(false);
    await second.close(); // the prune is saved, not only done in memory
    const saved = JSON.parse(
      readFileSync(join(home, 'projects', b.projectKey, 'state.json'), 'utf8'),
    );
    expect(saved).toMatchObject({ items: [], attachments: [] });
  });

  it("a project's unused launch codes die when its last session detaches", async () => {
    const hub = await startHub();
    const a = await hub.attach(hello(), new FakeTransport());
    const b = await hub.attach(hello(), new FakeTransport());
    const link = hub.shareUrl(a.projectKey);
    hub.detach(a.sessionId);
    expect(hub.shareUrl(a.projectKey)).toBe(link); // b still attached
    hub.detach(b.sessionId);
    expect(hub.shareUrl(a.projectKey)).not.toBe(link);
  });

  it("the page shows the worst state across the project's live sessions, ended with none", async () => {
    const hub = await startHub();
    const a = await hub.attach(hello({ delivery: 'channel', parentPid: 1 }), new FakeTransport());
    const store = hub.project(a.projectKey)?.store;
    expect(store?.session).toMatchObject({ id: a.projectKey, delivery: 'channel_unconfirmed' });
    expect(store?.session.ended).toBe(false);
    expect(store?.session.name).toBe('demo');
    expect(store?.session.path).toBe(folder); // the page's header shows the folder
    const b = await hub.attach(
      hello({ delivery: 'poll', parentPid: 2, sessionName: 'other' }),
      new FakeTransport(),
    );
    expect(store?.session.name).toBe('other'); // named by the session that attached last
    expect(store?.session.delivery).toBe('poll'); // not checking beats unconfirmed
    hub.detach(b.sessionId);
    expect(store?.session.delivery).toBe('channel_unconfirmed');
    hub.activity({ claudePid: 1 }, 'busy');
    expect(store?.session.activity).toBe('busy');
    hub.detach(a.sessionId);
    expect(store?.session.ended).toBe(true);
  });

  it('a fresh launch link per call, unlike the shared one', async () => {
    const hub = await startHub();
    const { projectKey: key } = await hub.attach(hello(), new FakeTransport());
    const shared = hub.shareUrl(key);
    const fresh = hub.launchUrl(key);
    expect(fresh).not.toBe(shared);
    expect(hub.launchUrl(key)).not.toBe(fresh);
    expect(fresh).toMatch(new RegExp(`/#code=[\\w-]+&p=${key}$`));
  });
});

describe('Hub: every project, for the sidebar', () => {
  /** A second project folder (realpath, like `folder`). */
  const another = (name: string) => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'ap-hub-more-'))), name);
    mkdirSync(dir);
    return dir;
  };

  /** A session in `dir`, named after it (as Claude Code sessions are by default). */
  const inFolder = (dir: string) =>
    hello({ cwd: dir, roots: [dir], sessionName: dir.split('/').at(-1) ?? 'x' });

  /** Post one card in `dir` from a session that then leaves, and save. */
  async function saveProject(hub: Hub, dir: string, id = 'q') {
    const s = await hub.attach(inFolder(dir), new FakeTransport());
    expect((await call(hub, s.sessionId, 'ask', card(id))).isError).toBe(false);
    hub.detach(s.sessionId);
    return s.projectKey;
  }

  it('start() loads saved projects that no session attached to', async () => {
    const first = await startHub();
    const alpha = another('alpha');
    const beta = another('beta');
    const ka = await saveProject(first, alpha);
    const kb = await saveProject(first, beta);
    await first.close();

    const second = await startHub();
    const listed = second.projects();
    expect(listed.map((p) => p.key).sort()).toEqual([ka, kb].sort());
    const a = listed.find((p) => p.key === ka);
    expect(a).toMatchObject({
      name: 'alpha',
      path: displayPath(alpha),
      needs: 1,
      working: 0,
      resolved: 0,
      unreadable: false,
    });
    expect(a?.session.ended).toBe(true);
  });

  it('an answer to a loaded, ended project is held and reaches the next session', async () => {
    const first = await startHub();
    const key = await saveProject(first, folder, 'db');
    await first.close();

    const second = await startHub();
    const store = second.project(key)?.store;
    expect(store).toBeDefined();
    store?.humanReply('db', { text: 'Postgres' });
    const transport = new FakeTransport();
    const s = await second.attach(hello(), transport);
    await tick();
    expect(transport.pushes).toEqual([]); // never pushed into a session that didn't ask
    const updates = await call(second, s.sessionId, 'get_updates');
    expect(updates.text).toContain('Postgres');
  });

  it('one saved project that fails to load does not stop the hub or the others', async () => {
    const first = await startHub();
    const good = another('good');
    const bad = another('bad');
    const kg = await saveProject(first, good);
    const kb = await saveProject(first, bad);
    await first.close();
    // Its image folder is a file now: loading it throws.
    rmSync(join(home, 'projects', kb, 'blobs'), { recursive: true, force: true });
    writeFileSync(join(home, 'projects', kb, 'blobs'), 'not a folder');

    const second = await startHub();
    expect(second.projects().map((p) => p.key)).toEqual([kg]);
  });

  it('lists a project with a session and no cards; hides a loaded one with no cards', async () => {
    const first = await startHub();
    const empty = another('empty');
    const s = await first.attach(hello({ cwd: empty, roots: [empty] }), new FakeTransport());
    expect(first.projects().map((p) => p.key)).toEqual([s.projectKey]);
    first.detach(s.sessionId);
    expect(first.projects()).toEqual([]);
  });

  it('order: connected first, then ended, each by name', async () => {
    const hub = await startHub();
    const [c, b, a, d] = ['c', 'b', 'a', 'd'].map(another) as [string, string, string, string];
    await saveProject(hub, c);
    await saveProject(hub, a);
    for (const dir of [d, b]) {
      const s = await hub.attach(inFolder(dir), new FakeTransport());
      await call(hub, s.sessionId, 'ask', card('q'));
    }
    expect(hub.projects().map((p) => p.name)).toEqual(['b', 'd', 'a', 'c']);
  });

  it("tells listeners: 'projects' on card and session changes; a notice when Claude writes on an open card", async () => {
    const hub = await startHub();
    const events: import('./hub.js').HubEvent[] = [];
    hub.onHubEvent((e) => events.push(e));
    const s = await hub.attach(hello(), new FakeTransport());
    expect(events.filter((e) => e.type === 'projects').length).toBeGreaterThan(0);

    const notices = () => events.flatMap((e) => (e.type === 'notice' ? [e.notice] : []));
    await call(hub, s.sessionId, 'ask', card('db', 'Which database?'));
    expect(notices()).toEqual([
      {
        project: s.projectKey,
        projectName: 'demo',
        itemId: 'db',
        title: 'Which database?',
        what: 'new',
      },
    ]);
    await call(hub, s.sessionId, 'ask', card('db', 'Which database, really?'));
    expect(notices().at(-1)?.what).toBe('rewrote');

    const store = hub.project(s.projectKey)?.store;
    store?.humanReply('db', { text: 'Postgres' }); // a human message: no notice
    expect(notices()).toHaveLength(2);
    await call(hub, s.sessionId, 'reply', { item_id: 'db', text: 'Why Postgres?' });
    expect(notices().at(-1)).toMatchObject({ itemId: 'db', what: 'reply' });

    store?.resolve('db', 'human', 'propose', { summary: 'done', clientId: 'c1' });
    store?.resolve('db', 'agent', 'accept', {});
    expect(notices()).toHaveLength(3); // nothing for a resolved card

    const before = events.length;
    hub.detach(s.sessionId);
    expect(events.slice(before).some((e) => e.type === 'projects')).toBe(true);
  });

  it('clearResolved removes resolved cards, and the save drops them', async () => {
    const first = await startHub();
    const s = await first.attach(hello(), new FakeTransport());
    await call(first, s.sessionId, 'ask', card('done'));
    await call(first, s.sessionId, 'ask', card('open'));
    const store = first.project(s.projectKey)?.store;
    store?.resolve('done', 'agent', 'propose', {});
    store?.resolve('done', 'human', 'accept', {});
    expect(first.clearResolved(s.projectKey)).toBe(1);
    expect(first.projects()[0]?.resolved).toBe(0);
    expect(() => first.clearResolved('0000000000000000')).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );
    await first.close();

    const second = await startHub();
    expect(
      second
        .project(s.projectKey)
        ?.store.list()
        .map((i) => i.id),
    ).toEqual(['open']);
  });

  it('usage from the status line: model and cost per live session on its row, plan limits account-wide', async () => {
    let now = 1_000_000;
    const hub = await startHub({ now: () => now });
    const events: import('./hub.js').HubEvent[] = [];
    hub.onHubEvent((e) => events.push(e));
    const a = await hub.attach(hello({ parentPid: 2000 }), new FakeTransport());
    const b = await hub.attach(hello({ parentPid: 3000 }), new FakeTransport());
    await call(hub, a.sessionId, 'ask', card('q'));
    expect(hub.projects()[0]?.usage).toBeUndefined();
    expect(hub.account()).toBeUndefined();

    const fiveHour = { usedPct: 82, resetsAt: now + 3_600_000 };
    hub.usage({ claudePid: 2000 }, { model: 'Opus 5.5', costUsd: 4.5, fiveHour });
    expect(events).toContainEqual({ type: 'projects' });
    now += 1000;
    hub.usage({ claudePid: 3000 }, { model: 'Sonnet 5.5', costUsd: 1.25 });
    hub.usage({ claudePid: 9999, cwd: '/elsewhere' }, { costUsd: 99 }); // no such session
    expect(hub.projects()[0]?.usage).toEqual({
      sessions: [
        { model: 'Opus 5.5', costUsd: 4.5 },
        { model: 'Sonnet 5.5', costUsd: 1.25 },
      ],
      costUsd: 5.75,
      at: now,
    });
    // The last report without limits doesn't wipe them: they are account-wide.
    expect(hub.account()).toEqual({ fiveHour, at: now - 1000 });

    // A report without a model keeps the cost; nothing is made up.
    hub.usage({ claudePid: 3000 }, { costUsd: 1.5 });
    expect(hub.projects()[0]?.usage?.sessions[1]).toEqual({ costUsd: 1.5 });

    // A window past its reset is dropped.
    now = fiveHour.resetsAt + 1;
    expect(hub.account()).toBeUndefined();

    // A session that leaves takes its usage with it.
    hub.detach(b.sessionId);
    expect(hub.projects()[0]?.usage).toMatchObject({
      sessions: [{ model: 'Opus 5.5', costUsd: 4.5 }],
      costUsd: 4.5,
    });
    hub.detach(a.sessionId);
    expect(hub.projects()[0]?.usage).toBeUndefined();
  });

  it('renameProject sets a name that is saved, survives new sessions, and resets when blank', async () => {
    const first = await startHub();
    const s = await first.attach(hello(), new FakeTransport());
    await call(first, s.sessionId, 'ask', card('db'));
    const events: import('./hub.js').HubEvent[] = [];
    first.onHubEvent((e) => events.push(e));
    first.renameProject(s.projectKey, '  Shop API  ');
    expect(first.projects()[0]?.name).toBe('Shop API');
    expect(events).toContainEqual({ type: 'projects' });
    expect(() => first.renameProject('0000000000000000', 'x')).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );
    expect(() => first.renameProject(s.projectKey, 'x'.repeat(81))).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    // A session attaching again keeps the human's name.
    const again = await first.attach(hello({ sessionName: 'demo' }), new FakeTransport());
    expect(first.projects()[0]?.name).toBe('Shop API');
    first.detach(again.sessionId);
    first.detach(s.sessionId);
    await first.close();

    const second = await startHub();
    expect(second.projects()[0]?.name).toBe('Shop API');
    // Blank resets to the name it had without one: the folder's, with no session attached.
    second.renameProject(s.projectKey, '   ');
    expect(second.projects()[0]?.name).toBe(basename(folder));
    await second.close();

    const third = await startHub();
    expect(third.projects()[0]?.name).toBe(basename(folder));
  });

  it('pinProject and orderProjects set the list order, saved across restarts', async () => {
    const first = await startHub();
    const [ka, kb, kc] = [
      await saveProject(first, another('alpha')),
      await saveProject(first, another('beta')),
      await saveProject(first, another('gamma')),
    ];
    const names = (h: Hub) => h.projects().map((p) => p.name);
    expect(names(first)).toEqual(['alpha', 'beta', 'gamma']);
    const events: import('./hub.js').HubEvent[] = [];
    first.onHubEvent((e) => events.push(e));

    // Pinned projects come first, in the order they were pinned.
    first.pinProject(kc, true);
    first.pinProject(ka, true);
    expect(names(first)).toEqual(['gamma', 'alpha', 'beta']);
    expect(first.projects().map((p) => p.pinned)).toEqual([true, true, false]);
    expect(events).toContainEqual({ type: 'projects' });

    // Reordering works within a group.
    first.orderProjects([ka, kc]);
    expect(names(first)).toEqual(['alpha', 'gamma', 'beta']);
    // A list mixing pinned and unpinned is refused, as is an unknown key.
    expect(() => first.orderProjects([ka, kb])).toThrow(
      expect.objectContaining({ code: 'invalid' }),
    );
    expect(() => first.orderProjects(['0000000000000000'])).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );
    expect(() => first.pinProject('0000000000000000', true)).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );
    await first.close();

    const second = await startHub();
    expect(names(second)).toEqual(['alpha', 'gamma', 'beta']);
    // Unpinned, it goes to the top of the others.
    second.pinProject(kc, false);
    expect(names(second)).toEqual(['alpha', 'gamma', 'beta']);
    second.orderProjects([kb, kc]);
    expect(names(second)).toEqual(['alpha', 'beta', 'gamma']);
    await second.close();

    const third = await startHub();
    expect(names(third)).toEqual(['alpha', 'beta', 'gamma']);
    expect(third.projects().map((p) => p.pinned)).toEqual([true, false, false]);
  });

  it('a project never ordered by hand comes before the hand-ordered ones in its group', async () => {
    const hub = await startHub();
    const ka = await saveProject(hub, another('alpha'));
    const kb = await saveProject(hub, another('beta'));
    hub.orderProjects([kb, ka]);
    expect(hub.projects().map((p) => p.name)).toEqual(['beta', 'alpha']);
    await saveProject(hub, another('zeta'));
    expect(hub.projects().map((p) => p.name)).toEqual(['zeta', 'beta', 'alpha']);
  });

  it('removeProject refuses while a session is attached, then deletes everything', async () => {
    const hub = await startHub();
    const s = await hub.attach(hello(), new FakeTransport());
    await call(hub, s.sessionId, 'ask', card('db'));
    hub.project(s.projectKey)?.files.flush();
    const dir = join(home, 'projects', s.projectKey);
    expect(existsSync(dir)).toBe(true);
    expect(() => hub.removeProject(s.projectKey)).toThrow(
      expect.objectContaining({ code: 'invalid_state' }),
    );

    hub.detach(s.sessionId);
    const events: import('./hub.js').HubEvent[] = [];
    hub.onHubEvent((e) => events.push(e));
    hub.removeProject(s.projectKey);
    expect(existsSync(dir)).toBe(false);
    expect(hub.project(s.projectKey)).toBeUndefined();
    expect(hub.projects()).toEqual([]);
    expect(events).toContainEqual({ type: 'projects' });
    await tick(); // a late save must not bring the folder back
    expect(existsSync(dir)).toBe(false);

    const again = await hub.attach(hello(), new FakeTransport());
    expect(hub.project(again.projectKey)?.store.list()).toEqual([]);
  });
});

describe('displayPath', () => {
  it('shows folders under the home directory as ~/…', () => {
    expect(displayPath('/home/ann/git/shop', '/home/ann')).toBe('~/git/shop');
    expect(displayPath('/home/ann', '/home/ann')).toBe('~');
    expect(displayPath('/home/anna/git', '/home/ann')).toBe('/home/anna/git');
    expect(displayPath('/srv/shop', '/home/ann')).toBe('/srv/shop');
  });
});
