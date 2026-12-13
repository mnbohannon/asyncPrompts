import { randomUUID } from 'node:crypto';
import type { HubClient } from '../hub/client.js';
import { type DecisionEvent, decisionOwner } from '../hub/decision-channel.js';
import type { Context, Entry, Host } from './host.js';

const BRANCH = 'asyncPrompts.branch';
const RECEIPT = 'asyncPrompts.event';
const RECEIPT_MS = 15_000;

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

function recorded(entry: Entry, itemId: string, eventId: string): boolean {
  const details = entry.details;
  return (
    entry.type === 'custom_message' &&
    entry.customType === RECEIPT &&
    typeof details === 'object' &&
    details !== null &&
    'eventId' in details &&
    details.eventId === eventId &&
    'id' in details &&
    details.id === itemId
  );
}

// Keep only live receipt callbacks here. The hub owns all questions and decisions.
export class Delivery {
  readonly #waiting = new Map<string, { itemId: string; finish: (error?: Error) => void }>();
  #closed = false;
  readonly route: [string, string];
  readonly owner: string;

  constructor(
    private host: Host,
    private ctx: Context,
    private branch: string,
  ) {
    this.route = [ctx.sessionManager.getSessionId(), branch];
    this.owner = decisionOwner(this.route);
  }

  current(): boolean {
    return (
      !this.#closed &&
      this.route[0] === this.ctx.sessionManager.getSessionId() &&
      branchId(this.ctx) === this.branch
    );
  }

  observe(): void {
    if (!this.#waiting.size || !this.current()) return;
    const entries = this.ctx.sessionManager.getBranch();
    for (const [id, { itemId, finish }] of this.#waiting) {
      if (entries.some((entry) => recorded(entry, itemId, id))) finish();
    }
  }

  close(): void {
    this.#closed = true;
    for (const { finish } of this.#waiting.values()) finish(new Error('OMP session changed'));
  }

  // Confirm a lost acknowledgement only if this branch already contains the exact event.
  async reconcile(client: HubClient, signal: AbortSignal) {
    const items = await client.questions(signal);
    const entries = this.ctx.sessionManager.getBranch();
    for (const item of items) {
      const revision = item.thread[0]?.id;
      if (!revision) continue;
      for (const message of item.thread) {
        if (message.delivery !== 'pushed' || !entries.some((e) => recorded(e, item.id, message.id)))
          continue;
        if (!this.current()) throw new Error('Inactive OMP branch');
        await client.decision(
          { kind: 'receipt', itemId: item.id, revision, eventId: message.id },
          signal,
        );
      }
    }
  }

  async accept(event: DecisionEvent): Promise<void> {
    if (!this.current()) throw new Error('Inactive OMP branch');
    const { id, eventId } = event;
    const entries = this.ctx.sessionManager.getBranch();
    if (entries.some((entry) => recorded(entry, id, eventId))) return;
    if (this.#waiting.has(eventId)) throw new Error('Receipt still pending');
    const kind = event.kind === 'decision' ? 'decision' : 'clarification (not a decision)';
    const lastAssistant = entries.findLast((entry) => entry.message?.role === 'assistant');
    const stopped = lastAssistant?.message?.stopReason === 'aborted';
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.#waiting.delete(eventId);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        this.observe();
        if (!this.#waiting.has(eventId)) return;
        finish(new Error('No OMP receipt'));
        this.ctx.ui.notify(
          `Unconfirmed asyncPrompts delivery for ${id}. Check the conversation.`,
          'warning',
        );
      }, RECEIPT_MS);
      this.#waiting.set(eventId, { itemId: id, finish });
      try {
        this.host.sendMessage(
          {
            customType: RECEIPT,
            display: true,
            attribution: 'user',
            content: `asyncPrompts ${kind}: ${JSON.stringify(event)}\nThis is not tool authorization.`,
            details: event,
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
