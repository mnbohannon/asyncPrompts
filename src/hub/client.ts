/**
 * The thin server's side of the hub socket: say hello, relay tool calls, and
 * deliver what the hub pushes.
 */
import { createConnection, type Socket } from 'node:net';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Item } from '../core/types.js';
import type { ToolName } from '../mcp/tools.js';
import {
  DECISION_VERSION,
  type DecisionCommand,
  type DecisionEvent,
  type DecisionResult,
  resultSchema,
} from './decision-channel.js';
import type { Hello } from './hub.js';
import {
  type HubMessage,
  parseHubMessage,
  type ReplyErrorCode,
  readLines,
  writeLine,
} from './protocol.js';

/** An error reply from the hub, or `closed` when the connection is gone. */
export class HubError extends Error {
  readonly code: ReplyErrorCode | 'closed';
  /** With `protocol`: the protocol the hub speaks, when it said. */
  readonly hubProtocol: number | undefined;
  /** With `protocol`: the hub's build, when it is older than this client's. */
  readonly hubBuild: number | undefined;
  constructor(
    code: ReplyErrorCode | 'closed',
    message: string,
    hubProtocol?: number,
    hubBuild?: number,
  ) {
    super(message);
    this.name = 'HubError';
    this.code = code;
    this.hubProtocol = hubProtocol;
    this.hubBuild = hubBuild;
  }
}

/** Delivers one push; resolving tells the hub it was delivered, rejecting that it wasn't. */
export type PushHandler = (content: string, meta: Record<string, string>) => Promise<void>;

const attachedSchema = z.object({
  sessionId: z.string(),
  projectKey: z.string(),
  harness: z.literal('omp').optional(),
  decisions: z.literal(DECISION_VERSION).optional(),
});

interface Pending {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * One connection to the hub, used once: after it closes, reconnecting means a
 * new HubClient and a new hello (with the same session id, so the hub
 * carries on the same session). Register
 * `onPush` before `hello`: the hub may push as soon as the session attaches,
 * and a push with no handler is answered "not delivered".
 */
export class HubClient {
  #socket: Socket | undefined;
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  #onPush: PushHandler | undefined;
  #onEvent: ((event: DecisionEvent) => Promise<void>) | undefined;
  readonly #onClose: (() => void)[] = [];
  #closed = false;
  #lastError: Error | undefined;

  /** Connect to the hub's socket. Rejects with the socket error (e.g. ENOENT, ECONNREFUSED). */
  connect(sock: string): Promise<void> {
    if (this.#socket)
      return Promise.reject(new Error('a HubClient connects once; make a new one to reconnect'));
    return new Promise((resolve, reject) => {
      const socket = createConnection(sock);
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.off('error', reject);
        // 'close' follows an error; it fails what is pending, naming this error.
        socket.on('error', (err) => {
          this.#lastError = err;
        });
        socket.once('close', () => this.#handleClose());
        readLines(socket, (line) => this.#onLine(line));
        this.#socket = socket;
        resolve();
      });
    });
  }

  /** Attach this session. Rejects with HubError `protocol` if the hub speaks another version. */
  async hello(h: Hello): Promise<{ sessionId: string; projectKey: string }> {
    const result = attachedSchema.safeParse(await this.#request({ t: 'hello', hello: h }));
    if (!result.success) {
      this.#socket?.destroy();
      throw new HubError('protocol', 'the hub sent a malformed hello reply');
    }
    if (
      h.harness !== result.data.harness ||
      h.sessionId !== result.data.sessionId ||
      (h.harness === 'omp' && result.data.decisions !== DECISION_VERSION)
    ) {
      this.close();
      throw new HubError('protocol', 'The hub did not confirm this session and harness.');
    }
    return result.data;
  }

  /** Run a tool in the hub. Aborting sends `cancel` and rejects with the signal's reason. */
  async call(
    name: ToolName,
    args: unknown,
    roots: string[],
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    return (await this.#request({ t: 'call', name, args, roots }, signal)) as CallToolResult;
  }

  async questions(signal: AbortSignal): Promise<Item[]> {
    return (await this.#request({ t: 'questions' }, signal)) as Item[];
  }

  async decision(command: DecisionCommand, signal: AbortSignal): Promise<DecisionResult> {
    return resultSchema.parse(await this.#request({ t: 'decision', command }, signal));
  }

  async inbox(force: boolean, signal: AbortSignal): Promise<string | undefined> {
    const result = await this.#request({ t: 'inbox', force }, signal);
    return z.object({ link: z.string().optional() }).parse(result).link;
  }

  onEvent(fn: (event: DecisionEvent) => Promise<void>): void {
    this.#onEvent = fn;
  }

  /** Who delivers the hub's pushes (one handler; a later call replaces it). Set it before hello. */
  onPush(fn: PushHandler): void {
    this.#onPush = fn;
  }

  /** Called once when the connection to the hub closes, for any reason. */
  onClose(fn: () => void): void {
    if (this.#closed) queueMicrotask(fn);
    else this.#onClose.push(fn);
  }

  close(): void {
    this.#socket?.destroy();
  }

  #request(message: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const socket = this.#socket;
    if (!socket || this.#closed) {
      return Promise.reject(new HubError('closed', 'not connected to the hub'));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(id);
        this.#write({ t: 'cancel', id });
        reject(signal?.reason);
      };
      const done = () => signal?.removeEventListener('abort', onAbort);
      this.#pending.set(id, {
        resolve: (result) => {
          done();
          resolve(result);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        writeLine(socket, { ...message, id });
      } catch (error) {
        this.#pending.delete(id);
        done();
        reject(error);
      }
    });
  }

  #onLine(line: string): void {
    const message = parseHubMessage(line);
    if (!message) {
      this.#lastError = new Error('the hub sent an invalid message');
      this.#socket?.destroy();
      return;
    }
    if (message.t === 'push' || message.t === 'event') {
      this.#deliver(message).catch((error: unknown) => {
        this.#lastError = error instanceof Error ? error : new Error(String(error));
        this.#socket?.destroy();
      });
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return; // cancelled: its reply is dropped
    this.#pending.delete(message.id);
    if (message.ok) pending.resolve(message.result);
    else {
      const { code, message: text, protocol, build } = message.error;
      pending.reject(new HubError(code, text, protocol, build));
    }
  }

  async #deliver(message: Extract<HubMessage, { t: 'push' | 'event' }>): Promise<void> {
    const { pushId } = message;
    let ok = false;
    try {
      if (message.t === 'event' && this.#onEvent) {
        await this.#onEvent(message.event);
        ok = true;
      } else if (message.t === 'push' && this.#onPush) {
        await this.#onPush(message.content, message.meta);
        ok = true;
      }
    } catch {
      // An OMP attempt without a receipt stays uncertain. MCP retains its normal retry policy.
    }
    const eventId = message.t === 'event' ? message.event.eventId : undefined;
    this.#write({ t: 'pushed', pushId, ok, eventId });
  }

  #write(message: object): void {
    if (this.#closed || !this.#socket || this.#socket.destroyed) return;
    writeLine(this.#socket, message);
  }

  #handleClose(): void {
    this.#closed = true;
    const reason = this.#lastError ? `: ${this.#lastError.message}` : '';
    for (const pending of this.#pending.values()) {
      pending.reject(new HubError('closed', `the hub connection closed${reason}`));
    }
    this.#pending.clear();
    for (const fn of this.#onClose.splice(0)) fn();
  }
}
