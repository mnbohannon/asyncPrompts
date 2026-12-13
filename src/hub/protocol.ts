/**
 * The socket protocol between the hub and its clients: JSON lines, one
 * message per line.
 *
 * - thin → hub: `hello`, `call`, `cancel`, `pushed`
 * - hook → hub: `activity` (one-shot, no reply)
 * - hub → thin: `reply`, `push`
 *
 * Both sides treat what they read as untrusted: a line that isn't one of
 * these messages closes the connection.
 */
import { readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { eventSchema } from './decision-channel.js';
import type { Hello } from './hub.js';

/** Bumped only when this protocol changes (the npm version is ignored). 2: summarize (tool, events, item view). */
export const PROTOCOL_VERSION = 2;

/**
 * When this copy of asyncPrompts was built (dist/build.json, written by
 * `npm run build`), read once as the process starts: a session started after
 * a rebuild names a later one than the hub that was running before it.
 * Undefined when not built (tests, `tsx`): then builds aren't compared.
 */
export const BUILD: number | undefined = (() => {
  try {
    const { build } = JSON.parse(
      readFileSync(new URL('../../build.json', import.meta.url), 'utf8'),
    ) as { build?: unknown };
    return typeof build === 'number' && Number.isInteger(build) ? build : undefined;
  } catch {
    return undefined;
  }
})();

/** The longest line either side reads (the newline excluded); a longer one closes the connection. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

/**
 * The most a side lets queue up unsent to a peer that doesn't read (4 lines
 * at the limit); past it the connection is closed rather than buffered.
 */
export const MAX_WRITE_BUFFER_BYTES = 4 * MAX_LINE_BYTES;

const replyCode = z.enum([
  'protocol',
  'internal',
  'unreadable',
  'invalid',
  'conflict',
  'not_found',
  'invalid_state',
  'unavailable',
]);
export type ReplyErrorCode = z.infer<typeof replyCode>;

const limitWindow = z.object({ usedPct: z.number(), resetsAt: z.number() });
/** A status line report (src/statusline.ts); fields it doesn't know are dropped. */
const usageReport = z.object({
  contextPct: z.number().nullable().optional(),
  costUsd: z.number().optional(),
  fiveHour: limitWindow.optional(),
  sevenDay: limitWindow.optional(),
  spend: limitWindow
    .extend({ usedUsd: z.number(), limitUsd: z.number(), period: z.string() })
    .optional(),
});

const id = z.number().int().nonnegative();
const meta = z.record(z.string(), z.string());

/** Only `protocol` is checked here: a mismatched hello is answered before its shape is. */
const helloMessage = z.object({ t: z.literal('hello'), id, hello: z.unknown() });

export const helloSchema = z.object({
  protocol: z.number().int(),
  build: z.number().int().optional(),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  pid: z.number().int(),
  parentPid: z.number().int(),
  cwd: z.string(),
  roots: z.array(z.string()),
  delivery: z.enum(['auto', 'channel', 'poll']),
  sessionName: z.string(),
  harness: z.literal('omp').optional(),
  decisions: z.number().int().optional(),
  route: z.tuple([z.string().min(1).max(512), z.string().min(1).max(128)]).optional(),
  allowOpen: z.boolean(),
}) satisfies z.ZodType<Hello>;

const thinMessage = z.discriminatedUnion('t', [
  helloMessage,
  z.object({
    t: z.literal('call'),
    id,
    name: z.string(),
    args: z.unknown(),
    roots: z.array(z.string()),
  }),
  z.object({ t: z.literal('questions'), id }),
  z.object({ t: z.literal('decision'), id, command: z.unknown() }),
  z.object({ t: z.literal('inbox'), id, force: z.boolean() }),
  z.object({ t: z.literal('cancel'), id }),
  z.object({ t: z.literal('pushed'), pushId: id, ok: z.boolean(), eventId: z.string().optional() }),
  z.object({
    t: z.literal('activity'),
    claudePid: z.number().int().optional(),
    cwd: z.string(),
    state: z.enum(['busy', 'idle']),
  }),
  z.object({
    t: z.literal('usage'),
    claudePid: z.number().int().optional(),
    cwd: z.string(),
    usage: usageReport,
  }),
]);

const hubMessage = z.union([
  z.object({
    t: z.literal('reply'),
    id,
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    t: z.literal('reply'),
    id,
    ok: z.literal(false),
    error: z.object({
      code: replyCode,
      message: z.string(),
      /** With `protocol`: the protocol the hub speaks, so the client can tell who is newer. */
      protocol: z.number().int().optional(),
      /** With `protocol`, from a hub that's an older build than the client: its build. */
      build: z.number().int().optional(),
    }),
  }),
  z.object({ t: z.literal('push'), pushId: id, content: z.string(), meta }),
  z.object({ t: z.literal('event'), pushId: id, event: eventSchema }),
]);

export type ThinMessage = z.infer<typeof thinMessage>;
export type HubMessage = z.infer<typeof hubMessage>;

function parse<T>(schema: z.ZodType<T>, line: string): T | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** A message from a thin server or a hook, or undefined if the line isn't one. */
export const parseThinMessage = (line: string): ThinMessage | undefined => parse(thinMessage, line);

/** A message from the hub, or undefined if the line isn't one. */
export const parseHubMessage = (line: string): HubMessage | undefined => parse(hubMessage, line);

/** Thrown when a message would make a line longer than the other side reads. */
export class LineTooLongError extends Error {
  constructor(bytes: number) {
    super(`message of ${bytes} bytes is over the ${MAX_LINE_BYTES}-byte line limit`);
  }
}

/**
 * Write one message as a line. Throws LineTooLongError (nothing written) if it
 * is too long. A peer that has left over MAX_WRITE_BUFFER_BYTES unread is
 * disconnected. `onFlushed` runs once the line has left this process (or the
 * write failed).
 */
export function writeLine(stream: Writable, message: object, onFlushed?: () => void): void {
  const line = JSON.stringify(message);
  const bytes = Buffer.byteLength(line);
  if (bytes > MAX_LINE_BYTES) throw new LineTooLongError(bytes);
  stream.write(`${line}\n`, onFlushed && (() => onFlushed()));
  if (stream.writableLength > MAX_WRITE_BUFFER_BYTES) {
    stream.destroy(new Error('the peer is not reading; disconnected'));
  }
}

/**
 * Split what `stream` reads into lines and hand each non-blank one to
 * `onLine`. Lines are cut on bytes and decoded whole, so a character split
 * across chunks survives. A line over MAX_LINE_BYTES destroys the stream
 * before it is buffered further; so does `onLine` throwing.
 */
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  stream.on('data', (chunk: Buffer) => {
    let start = 0;
    for (let nl = chunk.indexOf(0x0a); nl >= 0; nl = chunk.indexOf(0x0a, start)) {
      if (pendingBytes + nl - start > MAX_LINE_BYTES) return stream.destroy();
      const line = Buffer.concat([...pending, chunk.subarray(start, nl)]).toString('utf8');
      pending = [];
      pendingBytes = 0;
      start = nl + 1;
      if (stream.destroyed) return;
      if (line.trim() === '') continue;
      try {
        onLine(line);
      } catch (error) {
        return stream.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    }
    const rest = chunk.subarray(start);
    pendingBytes += rest.length;
    if (pendingBytes > MAX_LINE_BYTES) return stream.destroy();
    if (rest.length > 0) pending.push(rest);
  });
}
