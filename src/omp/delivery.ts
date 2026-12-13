import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Context, Entry, Host } from './host.js';

const BRANCH = 'asyncPrompts.branch';
const RECEIPT = 'asyncPrompts.event';
const RECEIPT_MS = 15_000;

const incoming = z.object({
  id: z.string(),
  title: z.string(),
  blockedWork: z.string(),
  message: z.object({
    id: z.string(),
    author: z.literal('human'),
    event: z.literal('reply'),
    choices: z
      .array(z.object({ id: z.string(), label: z.string() }))
      .max(1)
      .optional(),
    text: z.string().optional(),
  }),
});

// The current leaf changes after each message. Keep a stable route on the active branch instead.
export function branchId(ctx: Context): string | undefined {
  const marker = ctx.sessionManager
    .getBranch()
    .findLast((e) => e.type === 'custom' && e.customType === BRANCH);
  return typeof marker?.data === 'string' ? marker.data : undefined;
}

export function startBranch(host: Host): string {
  const id = randomUUID();
  host.appendEntry(BRANCH, id);
  return id;
}

export function ownerId(session: string, branch: string): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([session, branch]))
    .digest('hex');
  return `omp_${hash.slice(0, 48)}`;
}

function recorded(entry: Entry, id: string): boolean {
  const details = entry.details;
  return (
    entry.type === 'custom_message' &&
    entry.customType === RECEIPT &&
    typeof details === 'object' &&
    details !== null &&
    'eventId' in details &&
    details.eventId === id
  );
}

// Keep only live receipt callbacks here. The hub owns all questions and decisions.
export class Delivery {
  readonly #waiting = new Map<string, (error?: Error) => void>();
  readonly #session: string;
  readonly owner: string;

  constructor(
    private host: Host,
    private ctx: Context,
    private branch: string,
  ) {
    this.#session = ctx.sessionManager.getSessionId();
    this.owner = ownerId(this.#session, branch);
  }

  current(): boolean {
    return (
      this.#session === this.ctx.sessionManager.getSessionId() && branchId(this.ctx) === this.branch
    );
  }

  observe(): void {
    if (!this.#waiting.size || !this.current()) return;
    const entries = this.ctx.sessionManager.getBranch();
    for (const [id, finish] of this.#waiting) {
      if (entries.some((entry) => recorded(entry, id))) finish();
    }
  }

  close(): void {
    for (const finish of this.#waiting.values()) finish(new Error('OMP session changed'));
  }

  async accept(content: string): Promise<void> {
    if (!this.current()) throw new Error('Inactive OMP branch');
    const { id, title, blockedWork, message } = incoming.parse(JSON.parse(content));
    const entries = this.ctx.sessionManager.getBranch();
    if (entries.some((entry) => recorded(entry, message.id))) return;
    if (this.#waiting.has(message.id)) throw new Error('Receipt still pending');
    const choice = message.choices?.[0];
    const kind = choice ? 'decision' : 'clarification (not a decision)';
    const details = { eventId: message.id, id, title, blockedWork, choice, text: message.text };
    const lastAssistant = entries.findLast((entry) => entry.message?.role === 'assistant');
    const stopped = lastAssistant?.message?.stopReason === 'aborted';
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.#waiting.delete(message.id);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        this.observe();
        if (!this.#waiting.has(message.id)) return;
        finish(new Error('No OMP receipt'));
        this.ctx.ui.notify(
          `Unconfirmed asyncPrompts delivery for ${id}. Check the conversation.`,
          'warning',
        );
      }, RECEIPT_MS);
      this.#waiting.set(message.id, finish);
      try {
        this.host.sendMessage(
          {
            customType: RECEIPT,
            display: true,
            attribution: 'user',
            content: `asyncPrompts ${kind}: ${JSON.stringify(details)}\nThis is not tool authorization.`,
            details,
          },
          this.ctx.isIdle() ? { triggerTurn: !stopped } : { deliverAs: 'aside' },
        );
        this.observe();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
