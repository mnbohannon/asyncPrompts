import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { Form } from '../core/decisions.js';
import { log } from '../log.js';
import { HubClient, HubError } from './client.js';
import { DECISION_VERSION, type DecisionEvent, decisionOwner } from './decision-channel.js';
import { type Hello, Hub, UNREADABLE_MESSAGE } from './hub.js';
import { projectKey } from './persist.js';
import { MAX_LINE_BYTES, PROTOCOL_VERSION, readLines } from './protocol.js';
import { serveHub } from './socket-server.js';

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** Poll until `check` holds (or fail after `ms`). */
async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await tick(10);
  }
}

let home: string;
let folder: string;
let sock: string;
let hub: Hub;
let stop: (() => Promise<void>) | undefined;
let retired: Mock<() => void>;
const clients: HubClient[] = [];
const raws: Socket[] = [];

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'ap-sock-home-'));
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ap-sock-proj-')));
  sock = join(home, 'hub.sock');
  retired = vi.fn<() => void>();
  hub = new Hub({ home, port: 0, webRoot: undefined, onRetire: retired });
  await hub.start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of clients.splice(0)) c.close();
  for (const r of raws.splice(0)) r.destroy();
  await stop?.();
  stop = undefined;
  await hub.close();
});

async function serve(options?: Parameters<typeof serveHub>[2]) {
  stop = await serveHub(hub, sock, options);
}

async function client(): Promise<HubClient> {
  const c = new HubClient();
  clients.push(c);
  await c.connect(sock);
  return c;
}

/** A bare socket: send raw lines, read raw replies, see when the hub hangs up. */
async function raw() {
  const s = createConnection(sock);
  raws.push(s);
  await new Promise<void>((resolve, reject) => {
    s.once('connect', resolve);
    s.once('error', reject);
  });
  s.on('error', () => {});
  const lines: unknown[] = [];
  let buf = '';
  s.on('data', (d) => {
    buf += d.toString();
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const closed = new Promise<void>((resolve) => s.once('close', () => resolve()));
  return { socket: s, lines, closed, send: (line: string) => s.write(`${line}\n`) };
}

const hello = (over: Partial<Hello> = {}): Hello => ({
  protocol: PROTOCOL_VERSION,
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

const card = (id: string) => ({
  items: [
    {
      id,
      kind: 'question',
      title: `Question ${id}?`,
      background: 'Context for a cold reader.',
      priority: 'P2',
      priority_reason: 'Test card.',
    },
  ],
});

const signal = () => new AbortController().signal;
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content[0]?.text ?? '';

const omp = (branch: string): Hello => {
  const route: [string, string] = ['session', branch];
  return hello({
    harness: 'omp',
    decisions: DECISION_VERSION,
    route,
    sessionId: decisionOwner(route),
    delivery: 'channel',
  });
};

const form: Form = {
  id: 'storage',
  title: 'Choose a database',
  background: 'Save data for the next run.',
  blockedWork: 'Create tables.',
  fields: [
    {
      id: 'db',
      kind: 'single_choice',
      required: true,
      label: 'Database',
      options: [
        { id: 'pg', label: 'Postgres' },
        { id: 'lite', label: 'SQLite' },
      ],
    },
  ],
};

async function browser(key: string) {
  const link = new URL(hub.shareUrl(key));
  const code = new URLSearchParams(link.hash.slice(1)).get('code');
  const session = await fetch(`${link.origin}/api/session`, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const { token } = (await session.json()) as { token: string };
  return async (id: string, body: object, path = 'submissions') => {
    const response = await fetch(`${link.origin}/api/p/${key}/items/${id}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    await response.arrayBuffer();
    return response.status;
  };
}

describe('socket protocol', () => {
  it('hello + call ask round-trips', async () => {
    await serve();
    const c = await client();
    const attached = await c.hello(hello());
    expect(attached.projectKey).toBe(projectKey(folder));
    expect(attached.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const result = await c.call('ask', card('db'), [folder], signal());
    expect(result.isError).toBeFalsy();
    expect(hub.project(attached.projectKey)?.store.get('db')?.owner).toBe(attached.sessionId);
    const listed = await c.call('list_items', {}, [folder], signal());
    expect(textOf(listed)).toContain('db');
  });

  it('cancel aborts a blocking get_updates', async () => {
    await serve();
    const c = await client();
    const { projectKey: key } = await c.hello(hello({ delivery: 'poll' }));
    await c.call('ask', card('db'), [folder], signal());
    const ac = new AbortController();
    const inbox = [...(hub.project(key)?.sessions ?? [])][0]?.inbox;
    const waiting = c.call('get_updates', { wait_seconds: 300 }, [folder], ac.signal);
    await until(() => inbox?.listening === true); // blocked in the hub
    ac.abort();
    await expect(waiting).rejects.toThrow();
    await until(() => inbox?.listening === false); // the cancel released it
    const store = hub.project(key)?.store;
    store?.humanReply('db', { text: 'Postgres' });
    // The released wait took nothing: the answer is still waiting for this session.
    expect(store?.get('db')?.thread.at(-1)?.delivery).toBe('pending');
    expect(textOf(await c.call('get_updates', {}, [folder], signal()))).toContain('Postgres');
  });

  it('the hub replies to a cancelled call', async () => {
    await serve();
    const r = await raw();
    r.send(JSON.stringify({ t: 'hello', id: 1, hello: hello({ delivery: 'poll' }) }));
    await until(() => r.lines.length === 1);
    r.send(
      JSON.stringify({
        t: 'call',
        id: 2,
        name: 'get_updates',
        args: { wait_seconds: 300 },
        roots: [],
      }),
    );
    await tick(50);
    r.send(JSON.stringify({ t: 'cancel', id: 2 }));
    await until(() => r.lines.length === 2);
    expect(r.lines[1]).toMatchObject({ t: 'reply', id: 2, ok: true });
  });

  it('push reaches the client and pushed marks delivery', async () => {
    await serve();
    const c = await client();
    const pushes: { content: string; meta: Record<string, string> }[] = [];
    c.onPush(async (content, meta) => {
      pushes.push({ content, meta });
    });
    const { projectKey: key } = await c.hello(hello());
    await c.call('ask', card('db'), [folder], signal());
    const store = hub.project(key)?.store;
    store?.humanReply('db', { text: 'Postgres' });
    await until(() => pushes.length === 1);
    expect(pushes[0]?.meta).toMatchObject({ item_id: 'db' });
    expect(pushes[0]?.content).toContain('Postgres');
    await until(() => store?.get('db')?.thread.at(-1)?.delivery === 'pushed');
  });

  it('a failed push leaves the answer undelivered', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await serve();
    const c = await client();
    c.onPush(async () => {
      throw new Error('stdout closed');
    });
    const { projectKey: key } = await c.hello(hello());
    await c.call('ask', card('db'), [folder], signal());
    const store = hub.project(key)?.store;
    store?.humanReply('db', { text: 'Postgres' });
    await until(() => warn.mock.calls.some((c) => c[0] === 'channel push failed:'));
    expect(store?.get('db')?.thread.at(-1)?.delivery).toBe('pending');
  });

  it('a push not confirmed in time fails; a late confirmation marks nothing', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await serve({ pushTimeoutMs: 50 });
    const c = await client();
    c.onPush(() => new Promise((resolve) => setTimeout(resolve, 150)));
    const { projectKey: key } = await c.hello(hello());
    await c.call('ask', card('db'), [folder], signal());
    const store = hub.project(key)?.store;
    store?.humanReply('db', { text: 'Postgres' });
    await until(() => warn.mock.calls.some((c) => c[0] === 'channel push failed:'));
    await tick(200); // the late `pushed` arrives
    expect(store?.get('db')?.thread.at(-1)?.delivery).toBe('pending');
  });

  it('protocol mismatch replies error code protocol', async () => {
    await serve();
    const c = await client();
    const error = await c.hello(hello({ protocol: PROTOCOL_VERSION + 1 })).catch((e) => e);
    expect(error).toBeInstanceOf(HubError);
    expect(error.code).toBe('protocol');
    expect(error.hubProtocol).toBe(PROTOCOL_VERSION); // so the client can tell who is newer
    expect(hub.project(projectKey(folder))).toBeUndefined(); // never attached
  });

  it('a newer client retires the hub at once when no session is attached', async () => {
    await serve();
    const c = await client();
    await c.hello(hello({ protocol: PROTOCOL_VERSION + 1 })).catch(() => {});
    expect(hub.retiring).toBe(true);
    expect(retired).toHaveBeenCalledTimes(1);
  });

  it('the refusal reaches a newer client even when retiring closes every connection at once', async () => {
    await serve();
    // As main.ts: retiring shuts down, and closing the socket destroys every connection now.
    retired.mockImplementation(() => void stop?.());
    const c = await client();
    const error = await c.hello(hello({ protocol: PROTOCOL_VERSION + 1 })).catch((e) => e);
    expect(error).toBeInstanceOf(HubError);
    expect(error.code).toBe('protocol'); // not 'closed' ("lost its hub")
    expect(error.hubProtocol).toBe(PROTOCOL_VERSION);
    await until(() => retired.mock.calls.length === 1);
    stop = undefined;
  });

  describe('the same session id on a new connection (latest wins)', () => {
    const id = () => randomUUID();
    const token = async (key: string) => {
      const link = new URL(hub.shareUrl(key));
      const code = new URLSearchParams(link.hash.slice(1)).get('code');
      const res = await fetch(`${link.origin}/api/session`, {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      return res.status;
    };

    it('takes the session over: the old connection is closed, its get_updates released, the cards stay its own', async () => {
      await serve();
      const sessionId = id();
      const a = await client();
      const aClosed = new Promise<void>((resolve) => a.onClose(resolve));
      const attached = await a.hello(hello({ sessionId, delivery: 'poll' }));
      await a.call('ask', card('db'), [folder], signal());
      const project = hub.project(attached.projectKey);
      const store = project?.store;
      const link = hub.shareUrl(attached.projectKey); // a launch code handed out before
      const waiting = a
        .call('get_updates', { wait_seconds: 30 }, [folder], signal())
        .catch((e) => e);
      await until(() => store?.session.listening === true);
      const changed = vi.fn();
      project?.onLiveChange(changed);

      const b = await client();
      const pushed: string[] = [];
      b.onPush(async (content) => {
        pushed.push(content);
      });
      expect((await b.hello(hello({ sessionId }))).sessionId).toBe(sessionId);

      await aClosed; // the old connection is closed by the hub
      const released = await waiting;
      expect(released).toBeInstanceOf(HubError);
      expect(released.code).toBe('closed');
      expect(store?.session.listening).toBe(false);
      expect(changed).not.toHaveBeenCalled(); // never stopped being live
      expect(project?.sessions.size).toBe(1);
      expect(project?.isLive(sessionId)).toBe(true); // the old close did not detach it

      const listed = textOf(await b.call('list_items', {}, [folder], signal()));
      expect(listed).toContain('db');
      expect(listed).not.toContain('asked by');
      expect(store?.get('db')?.owner).toBe(sessionId);

      store?.humanReply('db', { text: 'Postgres' });
      await until(() => pushed.some((p) => p.includes('Postgres')));
      // The launch code handed out before still opens the page (not revoked).
      expect(hub.shareUrl(attached.projectKey)).toBe(link);
      expect(await token(attached.projectKey)).toBe(200);
    });

    it('an answer the old connection never confirmed is pushed to the new one', async () => {
      await serve();
      const sessionId = id();
      const a = await client();
      a.onPush(() => new Promise(() => {})); // takes the push, never confirms it
      const attached = await a.hello(hello({ sessionId }));
      await a.call('ask', card('db'), [folder], signal());
      const store = hub.project(attached.projectKey)?.store;
      store?.humanReply('db', { text: 'Postgres' });
      await tick(50);
      expect(store?.get('db')?.thread.at(-1)?.delivery).toBe('pending'); // in flight on A

      const b = await client();
      const pushed: string[] = [];
      b.onPush(async (content) => {
        pushed.push(content);
      });
      await b.hello(hello({ sessionId }));
      await until(() => pushed.some((p) => p.includes('Postgres')));
      await until(() => store?.get('db')?.thread.at(-1)?.delivery === 'pushed');
    });
  });

  it('an older client is refused but does not retire the hub', async () => {
    await serve();
    const c = await client();
    const error = await c.hello(hello({ protocol: PROTOCOL_VERSION - 1 })).catch((e) => e);
    expect(error.code).toBe('protocol');
    expect(hub.retiring).toBe(false);
    expect(retired).not.toHaveBeenCalled();
  });

  it('retiring: no new session; exits when the last one leaves, open tabs or not', async () => {
    await serve();
    const a = await client();
    const attached = await a.hello(hello());
    // An open tab, which would hold off idle exit.
    const link = new URL(hub.shareUrl(attached.projectKey));
    const code = new URLSearchParams(link.hash.slice(1)).get('code');
    const session = await fetch(`${link.origin}/api/session`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const { token } = (await session.json()) as { token: string };
    const ac = new AbortController();
    const stream = await fetch(
      `${link.origin}/api/p/${attached.projectKey}/events?token=${token}`,
      { signal: ac.signal },
    );
    await stream.body?.getReader().read();

    const newer = await client();
    await newer.hello(hello({ protocol: PROTOCOL_VERSION + 1 })).catch(() => {});
    expect(hub.retiring).toBe(true);
    expect(retired).not.toHaveBeenCalled(); // a session is still attached
    // A same-version client is turned away too (it is the old code).
    const late = await client();
    const refused = await late.hello(hello()).catch((e) => e);
    expect(refused).toBeInstanceOf(HubError);
    expect(refused.code).toBe('protocol');
    // The session still works until it leaves.
    expect((await a.call('list_items', {}, [folder], signal())).isError).toBeFalsy();
    a.close();
    await until(() => retired.mock.calls.length === 1);
    ac.abort();
  });

  it("a hello keeps the thin server's session id, across reconnects", async () => {
    await serve();
    const id = randomUUID();
    const a = await client();
    expect((await a.hello(hello({ sessionId: id }))).sessionId).toBe(id);
    a.close();
    await until(() => (hub.project(projectKey(folder))?.sessions.size ?? 0) === 0);
    const b = await client();
    expect((await b.hello(hello({ sessionId: id }))).sessionId).toBe(id);
  });

  it('a hello with a malformed session id is refused', async () => {
    await serve();
    const c = await client();
    const error = await c.hello(hello({ sessionId: '../x y' })).catch((e) => e);
    expect(error.code).toBe('protocol');
    expect(error.message).toBe('malformed hello');
  });

  it('a call before hello replies error code protocol', async () => {
    await serve();
    const c = await client();
    const error = await c.call('list_items', {}, [folder], signal()).catch((e) => e);
    expect(error).toBeInstanceOf(HubError);
    expect(error.code).toBe('protocol');
  });

  it('an unreadable project replies error code unreadable', async () => {
    const dir = join(home, 'projects', projectKey(folder));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), '{"schema": 99, "items": []}');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await serve();
    const c = await client();
    await c.hello(hello());
    const error = await c.call('list_items', {}, [folder], signal()).catch((e) => e);
    expect(error).toBeInstanceOf(HubError);
    expect({ code: error.code, message: error.message }).toEqual({
      code: 'unreadable',
      message: UNREADABLE_MESSAGE,
    });
  });

  it('a failed attach replies error code internal with a short message', async () => {
    const errors = vi.spyOn(log, 'error').mockImplementation(() => {});
    await serve();
    const c = await client();
    const error = await c.hello(hello({ roots: [join(folder, 'gone')] })).catch((e) => e);
    expect(error).toBeInstanceOf(HubError);
    expect(error.code).toBe('internal');
    expect(error.message).toMatch(/^attach failed: ENOENT/);
    expect(error.message).not.toContain('\n'); // no stack trace
    expect(errors).toHaveBeenCalled(); // the details go to hub.log
  });

  it('socket file is 0600', async () => {
    await serve();
    expect(statSync(sock).mode & 0o777).toBe(0o600);
  });

  it('an oversized line closes the connection', async () => {
    await serve();
    const r = await raw();
    r.socket.write(Buffer.alloc(MAX_LINE_BYTES + 1, 0x20));
    await r.closed;
    // The hub still serves everyone else.
    const c = await client();
    await expect(c.hello(hello())).resolves.toMatchObject({ projectKey: projectKey(folder) });
  });

  it.each([
    [
      'a hello whose protocol is an 8 MiB string',
      false,
      (fill: string) => ({ t: 'hello', id: 1, hello: { protocol: fill } }),
    ],
    [
      'a call whose tool name is 8 MiB',
      true,
      (fill: string) => ({ t: 'call', id: 1, name: fill, args: {}, roots: [] }),
    ],
  ])('%s leaves the hub serving', async (_, attach, message) => {
    await serve();
    vi.spyOn(log, 'error').mockImplementation(() => {});
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    const r = await raw();
    if (attach) {
      r.send(JSON.stringify({ t: 'hello', id: 0, hello: hello() }));
      await until(() => r.lines.length === 1);
    }
    const before = r.lines.length;
    // Sized so the line is exactly at the limit: anything echoing it back would overflow.
    const bare = JSON.stringify(message('')).length;
    r.send(JSON.stringify(message('x'.repeat(MAX_LINE_BYTES - bare))));
    await Promise.race([r.closed, until(() => r.lines.length > before, 5000)]);
    const reply = r.lines.at(before);
    if (reply !== undefined) {
      expect(reply).toMatchObject({ t: 'reply', id: 1, ok: false });
      expect(JSON.stringify(reply).length).toBeLessThan(1000); // nothing echoed back
    }
    const c = await client();
    await c.hello(hello());
    await expect(c.call('list_items', {}, [folder], signal())).resolves.toBeTruthy();
  });

  it('blank lines are skipped', async () => {
    await serve();
    const r = await raw();
    r.socket.write('\n\n  \n');
    r.send(JSON.stringify({ t: 'hello', id: 1, hello: hello() }));
    await until(() => r.lines.length === 1);
    expect(r.lines[0]).toMatchObject({ t: 'reply', id: 1, ok: true });
  });

  it('a line at the limit is read', async () => {
    await serve();
    const r = await raw();
    const line = JSON.stringify({ t: 'cancel', id: 1 });
    r.socket.write(`${' '.repeat(MAX_LINE_BYTES - line.length)}${line}\n`);
    r.send(JSON.stringify({ t: 'hello', id: 2, hello: hello() }));
    await until(() => r.lines.length === 1);
    expect(r.lines[0]).toMatchObject({ t: 'reply', id: 2, ok: true });
  });

  it.each([
    ['bad JSON', 'not json'],
    ['an unknown type', JSON.stringify({ t: 'shutdown' })],
    ['a malformed call', JSON.stringify({ t: 'call', id: 'x', name: 1 })],
    ['a non-object', '42'],
  ])('%s closes the connection; the hub keeps serving', async (_, line) => {
    await serve();
    const r = await raw();
    r.send(line);
    await r.closed;
    const c = await client();
    await expect(c.hello(hello())).resolves.toMatchObject({ projectKey: projectKey(folder) });
  });

  it('closing a connection aborts its calls and detaches its session', async () => {
    await serve();
    const c = await client();
    const { projectKey: key } = await c.hello(hello({ delivery: 'poll' }));
    await c.call('ask', card('db'), [folder], signal());
    const waiting = c.call('get_updates', { wait_seconds: 300 }, [folder], signal());
    await tick(50);
    const closed = new Promise<void>((resolve) => c.onClose(resolve));
    c.close();
    await closed;
    const error = await waiting.catch((e) => e);
    expect(error).toBeInstanceOf(HubError);
    expect(error.code).toBe('closed');
    const project = hub.project(key);
    await until(() => project?.sessions.size === 0);
    project?.store.humanReply('db', { text: 'Postgres' });
    await tick(50);
    expect(project?.store.get('db')?.thread.at(-1)?.delivery).toBe('pending');
  });

  it('the client sees the hub go away', async () => {
    await serve();
    const c = await client();
    await c.hello(hello({ delivery: 'poll' }));
    const waiting = c.call('get_updates', { wait_seconds: 300 }, [folder], signal());
    const closed = new Promise<void>((resolve) => c.onClose(resolve));
    await stop?.();
    stop = undefined;
    await closed;
    await expect(waiting).rejects.toMatchObject({ code: 'closed' });
  });

  it('an activity message marks the matching session busy', async () => {
    await serve();
    const c = await client();
    const { projectKey: key } = await c.hello(hello({ delivery: 'poll' }));
    const link = [...(hub.project(key)?.sessions ?? [])][0];
    expect(link?.activity.state).not.toBe('busy');
    const r = await raw();
    r.send(JSON.stringify({ t: 'activity', claudePid: 2000, cwd: folder, state: 'busy' }));
    await until(() => link?.activity.state === 'busy');
    expect(r.lines).toEqual([]); // one-shot, no reply
  });

  it('a usage message puts the status line report on the matching session', async () => {
    await serve();
    const c = await client();
    const { projectKey: key } = await c.hello(hello({ delivery: 'poll' }));
    const link = [...(hub.project(key)?.sessions ?? [])][0];
    const r = await raw();
    r.send(
      JSON.stringify({
        t: 'usage',
        claudePid: 2000,
        cwd: folder,
        usage: { model: 'Opus 5.5', costUsd: 2, fiveHour: { usedPct: 10, resetsAt: 9e12 } },
      }),
    );
    await until(() => link?.usage?.model === 'Opus 5.5');
    expect(hub.account()?.fiveHour).toEqual({ usedPct: 10, resetsAt: 9e12 });
    expect(r.lines).toEqual([]); // one-shot, no reply
  });

  it('accepts one grouped answer from HTTP, rejects a stale or competing answer and retains the receipt', async () => {
    await serve();
    const c = await client();
    const pushes: DecisionEvent[] = [];
    c.onEvent(async (event) => {
      pushes.push(event);
    });
    const { projectKey: key } = await c.hello(omp('first'));
    const send = await browser(key);
    const first = await c.decision({ kind: 'post', form }, signal());
    const grouped: Form = {
      ...form,
      fields: [
        ...form.fields,
        { id: 'days', kind: 'number', label: 'Keep for days', required: true, min: 1 },
      ],
    };
    const { id, revision } = await c.decision(
      { kind: 'post', form: grouped, previousRevision: first.revision },
      signal(),
    );
    expect(id).toBe(first.id);
    expect(revision).not.toBe(first.revision);
    const submission = {
      revision,
      clientId: 'browser',
      answers: [
        { fieldId: 'db', value: 'pg', optionNotes: { pg: 'Use a replica.' } },
        { fieldId: 'days', value: 7, note: 'One week.' },
      ],
      note: 'Use the test cluster.',
    };
    expect(await send(id, { ...submission, revision: first.revision })).toBe(409);
    expect(await send(id, { ...submission, answers: submission.answers.slice(0, 1) })).toBe(400);
    expect(
      await send(id, { revision, clientId: 'question', text: 'Which region?' }, 'messages'),
    ).toBe(201);
    await until(() => pushes.length === 1);
    expect(pushes[0]).toMatchObject({ id, revision, kind: 'clarification', text: 'Which region?' });
    const store = hub.project(key)!.store;
    expect(store.get(id)?.resolution.state).toBe('open');
    await c.decision(
      { kind: 'reply', itemId: id, revision, text: 'Use the nearest region.' },
      signal(),
    );
    expect(await send(id, submission)).toBe(201);
    expect(await send(id, submission)).toBe(200);
    expect(await send(id, { ...submission, note: 'Changed' })).toBe(409);
    await expect(
      c.decision(
        { kind: 'submit', itemId: id, submission: { ...submission, clientId: 'terminal' } },
        signal(),
      ),
    ).rejects.toThrow();
    await until(() => store.get(id)?.thread.at(-1)?.delivery === 'delivered');
    expect(pushes).toHaveLength(2);
    expect(pushes[1]).toMatchObject({
      id,
      questionId: form.id,
      revision,
      kind: 'decision',
      submission,
    });
    expect(await c.questions(signal())).toEqual([]);
    expect(hub.project(key)!.files.load().state?.items[0]?.thread.at(-1)).toMatchObject({
      id: pushes[1]?.eventId,
      submission,
      delivery: 'delivered',
    });
  });

  it('keeps the same local ID separate across branches and prevents adoption through every MCP write', async () => {
    await serve();
    const a = await client();
    const b = await client();
    const mcp = await client();
    const { projectKey: key } = await a.hello(omp('first'));
    await b.hello(omp('second'));
    await mcp.hello(hello({ delivery: 'poll' }));
    const first = await a.decision({ kind: 'post', form }, signal());
    const second = await b.decision({ kind: 'post', form }, signal());
    expect(first.id).not.toBe(second.id);
    const project = hub.project(key)!;
    a.close();
    await until(() => !project.isLive(omp('first').sessionId));
    const target = { itemId: first.id, revision: first.revision };
    await expect(b.decision({ kind: 'withdraw', ...target }, signal())).rejects.toThrow();
    await expect(
      b.decision({ kind: 'reply', ...target, text: 'mine' }, signal()),
    ).rejects.toThrow();
    const submission = {
      clientId: 'answer',
      revision: first.revision,
      answers: [{ fieldId: 'db', value: 'pg' }],
    };
    await expect(
      b.decision({ kind: 'submit', itemId: first.id, submission }, signal()),
    ).rejects.toThrow();
    await expect(mcp.decision({ kind: 'post', form }, signal())).rejects.toThrow();
    const item_id = first.id;
    const call = (name: Parameters<HubClient['call']>[0], args: object) =>
      mcp.call(name, args, [folder], signal());
    for (const [name, args] of [
      ['ask', card(item_id)],
      ['reply', { item_id, text: 'Mine' }],
      ['resolve', { item_id, action: 'propose' }],
      ['set_status', { item_id, status: 'working' }],
      ['summarize', { item_id, summary: 'Mine' }],
    ] as const)
      expect((await call(name, args)).isError).toBe(true);
    expect(textOf(await call('list_items', { item_id }))).not.toContain(item_id);
    expect(project.store.get(item_id)?.thread).toHaveLength(1);
    expect(project.store.get(item_id)?.owner).toBe(omp('first').sessionId);
    const send = await browser(key);
    expect(await send(first.id, submission)).toBe(201);
    await call('ask', card(form.id));
    project.store.humanReply(form.id, { text: 'Ordinary reply' });
    const updates = textOf(await call('get_updates', {}));
    expect(updates).toContain('Ordinary reply');
    expect(updates).not.toContain(first.id);
    expect(project.store.get(first.id)?.thread.at(-1)?.delivery).toBe('pending');
    expect((await b.questions(signal())).map((q) => q.id)).toEqual([second.id]);
  });

  it('persists uncertain pushes through a hub restart and reconciles only an exact receipt', async () => {
    await serve();
    const c = await client();
    const pushes: DecisionEvent[] = [];
    c.onEvent(async (event) => {
      pushes.push(event);
      throw new Error('Receipt unknown');
    });
    const route = omp('first');
    const { projectKey: key } = await c.hello(route);
    const { id, revision } = await c.decision({ kind: 'post', form }, signal());
    const submission = {
      revision,
      answers: [{ fieldId: 'db', value: 'pg' }],
      note: 'One writer',
      clientId: 'terminal',
    };
    const submit = { kind: 'submit' as const, itemId: id, submission };
    const { eventId } = await c.decision(submit, signal());
    await until(() => pushes.length === 1);
    expect(pushes[0]).toMatchObject({ id, eventId, kind: 'decision', submission });
    expect(hub.project(key)!.files.load().state?.items[0]?.thread.at(-1)?.delivery).toBe('pushed');
    c.close();
    await stop?.();
    await hub.close();
    hub = new Hub({ home, port: 0, webRoot: undefined });
    await hub.start();
    await serve();
    const again = await client();
    again.onEvent(async (event) => {
      pushes.push(event);
    });
    await again.hello(route);
    expect((await again.questions(signal()))[0]?.thread.at(-1)?.delivery).toBe('pushed');
    expect(await again.decision(submit, signal())).toMatchObject({ duplicate: true, eventId });
    const send = await browser(key);
    expect(await send(id, { ...submission, clientId: 'browser' })).toBe(409);
    expect(hub.project(key)!.store.clearResolved()).not.toContain(id);
    const receipt = { kind: 'receipt' as const, itemId: id, revision, eventId };
    await expect(again.decision({ ...receipt, eventId: 'missing' }, signal())).rejects.toThrow();
    expect(await again.decision(receipt, signal())).toMatchObject({ eventId, duplicate: false });
    expect(await again.decision(receipt, signal())).toMatchObject({ eventId, duplicate: true });
    expect(await again.questions(signal())).toEqual([]);
    expect(pushes).toHaveLength(1);
  });

  it('delivers an offline answer only when its owner returns', async () => {
    await serve();
    const c = await client();
    const route = omp('offline');
    const { projectKey: key } = await c.hello(route);
    const { id, revision } = await c.decision({ kind: 'post', form }, signal());
    const project = hub.project(key)!;
    const send = await browser(key);
    c.close();
    await until(() => project.sessions.size === 0);
    expect(
      await send(
        id,
        { revision, choices: ['lite'], text: 'Offline note', clientId: 'offline-answer' },
        'messages',
      ),
    ).toBe(201);
    expect(project.files.load().state?.items[0]?.thread.at(-1)?.delivery).toBe('pending');
    const received: DecisionEvent[] = [];
    const again = await client();
    again.onEvent(async (event) => {
      received.push(event);
    });
    await again.hello(route);
    await until(() => project.store.get(id)?.thread.at(-1)?.delivery === 'delivered');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id,
      kind: 'decision',
      submission: { answers: [{ fieldId: 'db', value: 'lite' }], note: 'Offline note' },
    });
  });

  it('does not acknowledge, expose or deliver a decision that fails to reach disk', async () => {
    await serve();
    const c = await client();
    const received: DecisionEvent[] = [];
    c.onEvent(async (event) => {
      received.push(event);
    });
    const { projectKey: key } = await c.hello(omp('disk'));
    const { id, revision } = await c.decision({ kind: 'post', form }, signal());
    const project = hub.project(key)!;
    const send = await browser(key);
    const answer = { revision, clientId: 'submission', answers: [{ fieldId: 'db', value: 'pg' }] };
    const failure = vi.spyOn(project.files, 'flush').mockImplementationOnce(() => {
      throw new Error('Disk full');
    });
    expect(await send(id, answer)).toBe(503);
    failure.mockRestore();
    expect(project.store.get(id)?.resolution.state).toBe('open');
    expect(project.files.load().state?.items[0]?.resolution.state).toBe('open');
    expect(received).toEqual([]);
    expect(await send(id, answer)).toBe(201);
    await until(() => received.length === 1);
    expect(received[0]).toMatchObject({ kind: 'decision', submission: answer });
  });

  it('ignores an acknowledgement for another event on the same socket', async () => {
    await serve();
    const r = await raw();
    const route = omp('receipt');
    r.send(JSON.stringify({ t: 'hello', id: 1, hello: route }));
    await until(() => r.lines.length === 1);
    const project = hub.project(projectKey(folder))!;
    const item = project.store.postForm(route.sessionId, form);
    const revision = item.thread[0]!.id;
    project.store.submit(item.id, {
      revision,
      clientId: 'wrong-receipt',
      answers: [{ fieldId: 'db', value: 'pg' }],
    });
    await until(() => r.lines.length === 2);
    const event = r.lines[1] as { pushId: number };
    r.send(JSON.stringify({ t: 'pushed', pushId: event.pushId, ok: true, eventId: 'wrong' }));
    await [...project.sessions][0]!.settled();
    expect(project.files.load().state?.items[0]?.thread.at(-1)?.delivery).toBe('pushed');
  });

  it('loads an earlier single choice and keeps its history when the project gains structured forms', async () => {
    const route = omp('original');
    const key = projectKey(folder);
    const dir = join(home, 'projects', key);
    mkdirSync(dir, { recursive: true });
    const post = { id: 'm1', seq: 1, author: 'agent', event: 'post', at: 1, text: 'Choose' };
    const old = {
      id: 'legacy',
      kind: 'single_choice',
      title: 'Choose',
      impact: 'Create tables.',
      owner: route.sessionId,
      thread: [post],
      resolution: { state: 'open' },
      optionsVersion: 1,
      options: form.fields[0]!.options,
      createdAt: 1,
      updatedAt: 1,
      version: 1,
    };
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({ schema: 1, seq: 1, path: folder, items: [old] }),
    );
    await serve();
    const c = await client();
    const events: DecisionEvent[] = [];
    c.onEvent(async (event) => {
      events.push(event);
    });
    await c.hello(route);
    await c.decision(
      {
        kind: 'submit',
        itemId: old.id,
        submission: {
          revision: post.id,
          clientId: 'legacy-choice',
          answers: [{ fieldId: 'choice', value: 'lite' }],
        },
      },
      signal(),
    );
    const project = hub.project(key)!;
    await until(() => project.store.get(old.id)?.thread.at(-1)?.delivery === 'delivered');
    expect(events[0]).toMatchObject({
      id: old.id,
      kind: 'decision',
      choice: { id: 'lite', label: 'SQLite' },
    });
    const { id } = await c.decision({ kind: 'post', form }, signal());
    const saved = project.files.load().state!;
    expect(saved.items.find((item) => item.id === old.id)?.thread[0]).toEqual(post);
    expect(saved.items.find((item) => item.id === id)?.form).toEqual(form);
  });

  it('refuses an incompatible client or a false branch and invalidates a withdrawn form', async () => {
    await serve();
    const route = omp('first');
    for (const invalid of [
      hello({ sessionId: route.sessionId }),
      { ...route, decisions: undefined },
      { ...route, decisions: DECISION_VERSION + 1 },
      { ...route, route: omp('other').route },
    ]) {
      const c = await client();
      await expect(c.hello(invalid)).rejects.toThrow();
    }
    const c = await client();
    await c.hello(route);
    const { id, revision } = await c.decision({ kind: 'post', form }, signal());
    const withdraw = { kind: 'withdraw' as const, itemId: id, revision };
    const withdrawn = await c.decision(withdraw, signal());
    expect(await c.decision(withdraw, signal())).toEqual({ ...withdrawn, duplicate: true });
    await expect(
      c.decision(
        {
          kind: 'submit',
          itemId: id,
          submission: { revision, clientId: 'late', answers: [{ fieldId: 'db', value: 'pg' }] },
        },
        signal(),
      ),
    ).rejects.toThrow();
    expect(await c.questions(signal())).toEqual([]);
  });

  it('a stale socket is replaced; a live hub keeps its socket', async () => {
    // A process that dies with kill -9 leaves its socket file behind.
    const child = spawn(process.execPath, [
      '-e',
      'require("net").createServer().listen(process.argv[1])',
      sock,
    ]);
    await until(() => existsSync(sock), 5000);
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    expect(existsSync(sock)).toBe(true);

    await serve();
    const c = await client();
    await c.hello(hello());

    await expect(serveHub(hub, sock)).rejects.toThrow(/already/);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    await expect(c.call('list_items', {}, [folder], signal())).resolves.toBeTruthy();
  });
});

describe('readLines', () => {
  const read = () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, (line) => lines.push(line));
    return { stream, lines };
  };

  it('keeps a multi-byte character split across chunks', async () => {
    const { stream, lines } = read();
    const bytes = Buffer.from('{"a":"é✓"}\n');
    const cut = bytes.indexOf(0xc3) + 1; // inside "é"
    stream.write(bytes.subarray(0, cut));
    stream.write(bytes.subarray(cut));
    await tick(0);
    expect(lines).toEqual(['{"a":"é✓"}']);
  });

  it('splits several lines in one chunk and keeps the tail for the next', async () => {
    const { stream, lines } = read();
    stream.write('one\ntwo\n\nthree\nfo');
    stream.write('ur\n');
    await tick(0);
    expect(lines).toEqual(['one', 'two', 'three', 'four']);
  });

  it('destroys the stream when the handler throws', async () => {
    const stream = new PassThrough();
    stream.on('error', () => {});
    readLines(stream, () => {
      throw new Error('boom');
    });
    stream.write('x\n');
    await tick(0);
    expect(stream.destroyed).toBe(true);
  });
});
