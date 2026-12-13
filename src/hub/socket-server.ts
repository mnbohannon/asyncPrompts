/**
 * The hub's unix socket: each thin server holds one connection (its
 * session), and hooks send one-shot activity messages.
 */
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { describeIssues } from '../core/decisions.js';
import { DomainError } from '../core/errors.js';
import { log } from '../log.js';
import type { ToolName } from '../mcp/tools.js';
import { DECISION_VERSION, type DecisionEvent } from './decision-channel.js';
import { AttachAbandoned, type Hub, UNREADABLE_MESSAGE } from './hub.js';
import {
  BUILD,
  type HubMessage,
  helloSchema,
  LineTooLongError,
  PROTOCOL_VERSION,
  parseThinMessage,
  type ReplyErrorCode,
  readLines,
  type ThinMessage,
  writeLine,
} from './protocol.js';
import type { SessionTransport } from './session.js';

/**
 * How long a push waits for the thin server's `pushed`. The thin side only
 * writes a notification to Claude Code's stdin, so this is generous; a stuck
 * thin server fails the push (the answer stays undelivered and is offered
 * again) instead of holding it forever.
 */
export const PUSH_TIMEOUT_MS = 30_000;

export interface ServeOptions {
  pushTimeoutMs?: number;
  /** The protocol this hub speaks (default PROTOCOL_VERSION; tests stand in a newer hub). */
  protocol?: number;
  /** When this hub was built (default BUILD; tests stand in another build). */
  build?: number | undefined;
}

/**
 * Listen on `sockPath` (mode 0600) and serve `hub` there. A socket file left
 * by a dead hub is replaced; one a live hub answers on is not (this rejects).
 * Resolves to a function that stops serving and drops every connection.
 */
export async function serveHub(
  hub: Hub,
  sockPath: string,
  options: ServeOptions = {},
): Promise<() => Promise<void>> {
  await removeStaleSocket(sockPath);
  const connections = new Set<Connection>();
  const server = createServer((socket) => {
    const connection = new Connection(
      hub,
      socket,
      options.pushTimeoutMs ?? PUSH_TIMEOUT_MS,
      options.protocol ?? PROTOCOL_VERSION,
      'build' in options ? options.build : BUILD,
    );
    connections.add(connection);
    socket.once('close', () => connections.delete(connection));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (err) => log.error('hub socket error:', err));
  // The data dir is 0700 too, which covers the moment before this chmod.
  await chmod(sockPath, 0o600);
  return () => closeServer(server, connections);
}

async function closeServer(server: Server, connections: Set<Connection>): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  for (const connection of connections) connection.socket.destroy();
  await closed;
}

/** Unlink a socket file nobody answers on; refuse to touch a live one or a non-socket. */
async function removeStaleSocket(sockPath: string): Promise<void> {
  const stat = await lstat(sockPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (!stat) return;
  if (!stat.isSocket()) throw new Error(`${sockPath} exists and is not a socket`);
  const live = await new Promise<boolean>((resolve, reject) => {
    const probe = createConnection(sockPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') resolve(false);
      else reject(err);
    });
  });
  if (live) throw new Error(`a hub is already listening on ${sockPath}`);
  await unlink(sockPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

interface PendingPush {
  eventId: string | undefined;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One client connection: a thin server's session, or a hook's one-shot message. */
class Connection {
  readonly socket: Socket;
  readonly #hub: Hub;
  readonly #pushTimeoutMs: number;
  readonly #protocol: number;
  readonly #build: number | undefined;
  /** Set once attached; undefined before hello (and after a refused one). */
  #sessionId: string | undefined;
  /** This connection as the hub knows it: a session is detached only by the connection that holds it. */
  readonly #sessionTransport: SessionTransport;
  #attaching = false;
  #closed = false;
  readonly #calls = new Map<number, AbortController>();
  readonly #pushes = new Map<number, PendingPush>();
  #nextPushId = 1;

  constructor(
    hub: Hub,
    socket: Socket,
    pushTimeoutMs: number,
    protocol: number,
    build: number | undefined,
  ) {
    this.#hub = hub;
    this.socket = socket;
    this.#pushTimeoutMs = pushTimeoutMs;
    this.#protocol = protocol;
    this.#build = build;
    this.#sessionTransport = this.#transport();
    // 'close' follows any error and cleans up; a peer hanging up isn't worth a log line.
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
        log.warn('hub socket: connection error:', err.message);
      }
    });
    socket.once('close', () => this.#onClose());
    readLines(socket, (line) => this.#onLine(line));
  }

  #onLine(line: string): void {
    if (this.#closed || this.socket.destroyed) return;
    const message = parseThinMessage(line);
    if (!message) {
      this.#drop('sent an invalid message');
      return;
    }
    switch (message.t) {
      case 'hello':
        this.#hello(message.id, message.hello).catch((error) => this.#drop('hello failed', error));
        break;
      case 'call':
        this.#call(message);
        break;
      case 'questions':
      case 'decision':
      case 'inbox':
        this.#decision(message);
        break;
      case 'cancel':
        this.#calls.get(message.id)?.abort();
        break;
      case 'pushed':
        this.#pushed(message.pushId, message.ok, message.eventId);
        break;
      case 'activity':
        this.#hub.activity(
          {
            cwd: message.cwd,
            ...(message.claudePid !== undefined && { claudePid: message.claudePid }),
          },
          message.state,
        );
        break;
      case 'usage':
        this.#hub.usage(
          {
            cwd: message.cwd,
            ...(message.claudePid !== undefined && { claudePid: message.claudePid }),
          },
          message.usage,
        );
        break;
    }
  }

  async #hello(id: number, raw: unknown): Promise<void> {
    if (this.#sessionId !== undefined || this.#attaching) {
      this.#failProtocol(id, 'this connection already said hello');
      return;
    }
    const protocol = (raw as { protocol?: unknown } | null)?.protocol;
    if (protocol !== this.#protocol) {
      // A newer client: this hub is out of date, so it goes once its sessions
      // have. Only after the refusal has left: retiring may close every
      // connection at once, this one included.
      const newer = typeof protocol === 'number' && protocol > this.#protocol;
      // Never echo what the client sent: only a number is named.
      const theirs = typeof protocol === 'number' ? `protocol ${protocol}` : 'no protocol number';
      this.#failProtocol(
        id,
        `the hub speaks protocol ${this.#protocol}, this client ${theirs}`,
        newer ? () => this.#hub.retire() : undefined,
      );
      return;
    }
    const build = (raw as { build?: unknown }).build;
    if (typeof build === 'number' && this.#build !== undefined && build > this.#build) {
      // A later build of this protocol: hand over now (after the refusal has left).
      this.#fail(id, 'protocol', 'the hub is an older build', this.#protocol, {
        build: this.#build,
        onFlushed: () => this.#hub.handOver(),
      });
      return;
    }
    if (this.#hub.retiring) {
      this.#failProtocol(id, 'the hub is retiring for a newer asyncPrompts');
      return;
    }
    const hello = helloSchema.safeParse(raw);
    if (!hello.success) {
      this.#failProtocol(id, 'malformed hello');
      return;
    }
    if (hello.data.harness === 'omp' && hello.data.decisions !== DECISION_VERSION) {
      this.#failProtocol(id, 'This OMP client needs a compatible decision channel.');
      return;
    }
    this.#attaching = true;
    try {
      const attached = await this.#hub.attach(hello.data, this.#sessionTransport);
      if (this.#closed) {
        // The client left while we attached: don't keep a session for nobody.
        this.#hub.detach(attached.sessionId, this.#sessionTransport);
        return;
      }
      this.#sessionId = attached.sessionId;
      this.#reply(
        id,
        hello.data.harness === 'omp'
          ? { ...attached, harness: 'omp', decisions: DECISION_VERSION }
          : attached,
      );
    } catch (error) {
      // Gone before it attached: nobody to answer, nothing to log.
      if (!(error instanceof AttachAbandoned)) this.#internal(id, 'attach failed', error);
    } finally {
      this.#attaching = false;
    }
  }

  #call(message: Extract<ThinMessage, { t: 'call' }>): void {
    const { id } = message;
    const sessionId = this.#sessionId;
    if (sessionId === undefined) {
      this.#fail(id, 'protocol', 'call before hello');
      return;
    }
    if (this.#calls.has(id)) {
      this.#drop('reused a call id');
      return;
    }
    const controller = new AbortController();
    this.#calls.set(id, controller);
    this.#hub
      .call(sessionId, message.name as ToolName, message.args, controller.signal, message.roots)
      .then(
        (result) => this.#result(id, result),
        (error: unknown) => this.#internal(id, `${clip(message.name)} failed`, error),
      )
      .catch((error: unknown) => this.#drop('a call failed', error))
      .finally(() => this.#calls.delete(id));
  }

  #decision(message: Extract<ThinMessage, { t: 'questions' | 'decision' | 'inbox' }>): void {
    const sessionId = this.#sessionId;
    if (sessionId === undefined) {
      this.#fail(message.id, 'protocol', 'request before hello');
      return;
    }
    try {
      switch (message.t) {
        case 'questions':
          this.#reply(message.id, this.#hub.questions(sessionId));
          break;
        case 'decision':
          this.#reply(message.id, this.#hub.decision(sessionId, message.command));
          break;
        case 'inbox':
          this.#hub.openInbox(sessionId, message.force).then(
            (result) => this.#reply(message.id, result),
            (error: unknown) => this.#internal(message.id, 'open inbox failed', error),
          );
          break;
      }
    } catch (error) {
      if (error instanceof DomainError) this.#fail(message.id, error.code, error.message);
      else if (error instanceof z.ZodError)
        this.#fail(message.id, 'invalid', clip(describeIssues(error), 300));
      else this.#internal(message.id, `${message.t} failed`, error);
    }
  }

  #result(id: number, result: CallToolResult): void {
    const first = result.content[0];
    if (result.isError && first?.type === 'text' && first.text === UNREADABLE_MESSAGE) {
      // The project's saved cards can't be read: say so as its own code, so the
      // thin server can tell it from a tool's ordinary error.
      this.#fail(id, 'unreadable', UNREADABLE_MESSAGE);
      return;
    }
    this.#reply(id, result);
  }

  #pushed(pushId: number, ok: boolean, eventId: string | undefined): void {
    const pending = this.#pushes.get(pushId);
    if (!pending) return; // timed out already
    this.#pushes.delete(pushId);
    clearTimeout(pending.timer);
    if (ok && pending.eventId === eventId) pending.resolve();
    else pending.reject(new Error('the thin server could not deliver the push'));
  }

  /** Pushes to this connection; each resolves only once the thin side confirms delivery. */
  #transport(): SessionTransport {
    const send = (
      data:
        | { t: 'push'; content: string; meta: Record<string, string> }
        | { t: 'event'; event: DecisionEvent },
    ) =>
      new Promise<void>((resolve, reject) => {
        if (this.#closed) return reject(new Error('the session disconnected'));
        const pushId = this.#nextPushId++;
        const timer = setTimeout(() => {
          this.#pushes.delete(pushId);
          reject(new Error(`push not confirmed within ${this.#pushTimeoutMs} ms`));
        }, this.#pushTimeoutMs);
        timer.unref?.();
        const eventId = data.t === 'event' ? data.event.eventId : undefined;
        this.#pushes.set(pushId, { resolve, reject, timer, eventId });
        if (!this.#send({ ...data, pushId })) {
          this.#pushes.delete(pushId);
          clearTimeout(timer);
          reject(new Error('the push is too large to send'));
        }
      });
    return {
      push: (content, meta) => send({ t: 'push', content, meta }),
      pushEvent: (event) => send({ t: 'event', event }),
      // The same session attached on another connection: this one is done.
      close: () => this.socket.destroy(),
      closed: () => this.#closed || this.socket.destroyed,
    };
  }

  #onClose(): void {
    this.#closed = true;
    // Abort first, so a call the detach releases acts for nobody.
    for (const controller of this.#calls.values()) controller.abort();
    this.#calls.clear();
    for (const pending of this.#pushes.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('the session disconnected'));
    }
    this.#pushes.clear();
    // By identity: if this session moved to a newer connection, it stays.
    if (this.#sessionId !== undefined) this.#hub.detach(this.#sessionId, this.#sessionTransport);
    this.#sessionId = undefined;
  }

  #reply(id: number, result: unknown): void {
    if (!this.#send({ t: 'reply', id, ok: true, result })) {
      this.#fail(id, 'internal', 'the result is too large to send');
    }
  }

  #internal(id: number, what: string, error: unknown): void {
    log.error(`hub socket: ${what}:`, error);
    const reason = error instanceof Error ? error.message : String(error);
    this.#fail(id, 'internal', `${what}: ${clip(reason.split('\n')[0] ?? '', 300)}`);
  }

  #fail(
    id: number,
    code: ReplyErrorCode,
    message: string,
    protocol?: number,
    extra: { build?: number; onFlushed?: (() => void) | undefined } = {},
  ): void {
    const error = {
      code,
      message,
      ...(protocol !== undefined && { protocol }),
      ...(extra.build !== undefined && { build: extra.build }),
    };
    if (!this.#send({ t: 'reply', id, ok: false, error }, extra.onFlushed)) {
      this.#drop('could not be sent an error reply');
    }
  }

  /**
   * A protocol error names the hub's protocol, so the client can tell which
   * side is newer. `onFlushed` runs once it has been written (or could not be).
   */
  #failProtocol(id: number, message: string, onFlushed?: () => void): void {
    this.#fail(id, 'protocol', message, this.#protocol, { onFlushed });
  }

  /** Close this connection (and only it), saying why in the log. */
  #drop(why: string, error?: unknown): void {
    log.warn(`hub socket: dropped a connection that ${why}`, ...(error ? [error] : []));
    this.socket.destroy();
  }

  /**
   * Write one message; never throws. Returns false if it is too long to send
   * (nothing written). Any other write failure drops the connection.
   */
  #send(message: HubMessage, onFlushed?: () => void): boolean {
    if (this.#closed || this.socket.destroyed) {
      onFlushed?.();
      return true;
    }
    try {
      writeLine(this.socket, message, onFlushed);
      return true;
    } catch (error) {
      onFlushed?.();
      if (error instanceof LineTooLongError) return false;
      this.#drop('could not be written to', error);
      return true;
    }
  }
}

/** Cut text from a client to a length safe to log or send back. */
function clip(text: string, max = 50): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
