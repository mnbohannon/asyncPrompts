/**
 * Inbox — at-least-once delivery of human events to the agent.
 *
 * Channel notifications are fire-and-forget: Claude Code never acknowledges
 * them and silently drops them if channels are disabled. So "pushed" never
 * means "seen". A human message only becomes `delivered` when:
 *   - a tool result returned it (get_updates / piggyback / acknowledge), or
 *   - the agent echoed back the random `ack` nonce that only that channel
 *     event carried (unguessable proof it saw the event). That also confirms
 *     the channel is live, after which pushes count as delivered: channel
 *     enablement can't change during this process's lifetime.
 * See docs/ARCHITECTURE.md §3.
 */
import { isBound } from './decisions.js';
import type { SessionStore } from './store.js';
import type { DeliveryHealth, DeliveryMode, Item, Message } from './types.js';

export interface InboxEntry {
  item: Item;
  message: Message;
}

/** What get_updates took: the entries, and which of their cards it adopted from earlier sessions. */
export interface OrphanTake {
  entries: InboxEntry[];
  adopted: ReadonlySet<string>;
}

export interface InboxOptions {
  mode: DeliveryMode;
  /** This session's id: it owns the cards it posts, and only its own answers are taken. */
  sessionId: string;
  /** Whether the session that owns a card is still connected. */
  isLive: (owner?: string) => boolean;
  /** Told when the delivery health or listening state changes (the Inbox does not write the store). */
  onStatus?: (status: { delivery: DeliveryHealth; listening: boolean }) => void;
  /** Unguessable nonce generator (injectable for tests). */
  nonce?: () => string;
}

interface AckRecord {
  itemId: string;
  messageId: string;
  seq: number;
}

const defaultNonce = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);

export class Inbox {
  readonly #store: SessionStore;
  readonly #mode: DeliveryMode;
  readonly #sessionId: string;
  readonly #isLive: (owner?: string) => boolean;
  readonly #onStatus: NonNullable<InboxOptions['onStatus']>;
  #channelConfirmed = false;
  readonly #waiters = new Set<() => void>();
  #closed = false;
  /** Concurrent blocking get_updates calls; > 0 means Claude is listening. */
  #listeners = 0;
  readonly #acks = new Map<string, AckRecord>();
  readonly #nonce: () => string;
  readonly #unsubscribe: () => void;

  constructor(store: SessionStore, options: InboxOptions) {
    this.#store = store;
    this.#mode = options.mode;
    this.#sessionId = options.sessionId;
    this.#isLive = options.isLive;
    this.#onStatus = options.onStatus ?? (() => {});
    this.#nonce = options.nonce ?? defaultNonce;
    this.#unsubscribe = store.subscribe((event) => {
      if (event.type === 'item' && event.message?.author === 'human') this.#wakeWaiters();
    });
    this.#reportStatus();
  }

  /** The session that owns the cards this Inbox delivers answers for. */
  get sessionId(): string {
    return this.#sessionId;
  }

  get mode(): DeliveryMode {
    return this.#mode;
  }

  /** Whether events should be pushed over the channel at all. */
  get pushEnabled(): boolean {
    return this.#mode !== 'poll';
  }

  /** Claude is blocked in get_updates right now. */
  get listening(): boolean {
    return this.#listeners > 0;
  }

  get channelConfirmed(): boolean {
    return this.#channelConfirmed;
  }

  get health(): DeliveryHealth {
    if (this.#mode === 'poll') return 'poll';
    return this.#channelConfirmed ? 'channel_live' : 'channel_unconfirmed';
  }

  /** This session's own human messages not yet delivered, oldest first. */
  undelivered(): InboxEntry[] {
    return this.#undeliveredWhere((item) => item.owner === this.#sessionId);
  }

  /**
   * Undelivered messages on cards whose owner is no longer live, oldest first.
   * Bound cards never count: only their own session may receive their events.
   */
  orphans(): InboxEntry[] {
    return this.#undeliveredWhere(
      (item) => item.owner !== this.#sessionId && !isBound(item) && !this.#isLive(item.owner),
    );
  }

  /**
   * What a tool result may hand over: this session's undelivered messages
   * except those on bound cards. A bound card's event is delivered only over
   * its typed channel, which records a receipt. A tool result is no receipt.
   */
  #takeable(): InboxEntry[] {
    return this.undelivered().filter((e) => !isBound(e.item));
  }

  #undeliveredWhere(wanted: (item: Item) => boolean): InboxEntry[] {
    const entries: InboxEntry[] = [];
    for (const item of this.#store.list()) {
      if (!wanted(item)) continue;
      for (const message of item.thread) {
        if (message.delivery && message.delivery !== 'delivered') entries.push({ item, message });
      }
    }
    return entries.sort((a, b) => a.message.seq - b.message.seq);
  }

  /** Whether a successful push can be counted as seen. */
  get #trustChannel(): boolean {
    return this.#mode === 'channel' || this.#channelConfirmed;
  }

  /** Whether pushes are known to reach the agent (so a push starts a turn). */
  get channelTrusted(): boolean {
    return this.#trustChannel;
  }

  /**
   * Issue the `ack` nonce for a channel event about `message`. It must appear
   * ONLY in that channel payload, never in a tool result.
   */
  issueAck(itemId: string, message: Message): string {
    const ack = this.#nonce();
    this.#acks.set(ack, { itemId, messageId: message.id, seq: message.seq });
    return ack;
  }

  /** Record that these messages were written to the channel transport. */
  markPushed(messageIds: Iterable<string>): void {
    this.#store.setDelivery(new Set(messageIds), this.#trustChannel ? 'delivered' : 'pushed');
  }

  /** Return and deliver everything undelivered (the get_updates tool). */
  take(): InboxEntry[] {
    if (this.#closed) return []; // the session is gone: nothing taken now would be seen
    const entries = this.#takeable();
    this.#deliver(entries);
    return entries;
  }

  /**
   * get_updates only: also adopt every orphaned card (it becomes this
   * session's), then deliver its waiting answers along with our own.
   * `adopted` names the cards taken over, decided at the moment of taking.
   */
  takeWithOrphans(): OrphanTake {
    if (this.#closed) return { entries: [], adopted: new Set() };
    const adopted = new Set(this.orphans().map((e) => e.item.id));
    for (const id of adopted) this.#store.setOwner(id, this.#sessionId);
    return { entries: this.take(), adopted };
  }

  /**
   * Entries to include in an unrelated tool result, so nothing is lost when
   * channels are off. Before the channel is confirmed this may repeat events
   * that also arrived over the channel; once confirmed, pushes are delivered
   * immediately and only never-pushed messages remain here.
   */
  takePiggyback(): InboxEntry[] {
    return this.take();
  }

  /**
   * The agent just acted on `itemId` (reply / resolve). Call AFTER the
   * command succeeded.
   *
   * `ack` is the nonce from the <channel> event the agent is responding to.
   * A valid one proves the agent saw that event: pushed messages on the item
   * up to it are delivered, and the channel is confirmed live.
   *
   * Returns the item's other undelivered messages. The caller MUST include
   * them in its tool result: acting on an item is not evidence of having seen
   * its newest messages.
   */
  acknowledge(itemId: string, ack?: string): InboxEntry[] {
    if (this.#closed) return [];
    const item = this.#store.get(itemId);
    if (!item || item.owner !== this.#sessionId || isBound(item)) return [];
    let undelivered = item.thread.filter((m) => m.delivery && m.delivery !== 'delivered');
    const record = ack === undefined ? undefined : this.#acks.get(ack);
    if (record && record.itemId === itemId && this.#mode !== 'poll') {
      this.#confirmChannel();
      const seen = undelivered.filter((m) => m.seq <= record.seq && m.delivery === 'pushed');
      this.#store.setDelivery(new Set(seen.map((m) => m.id)), 'delivered');
      const seenIds = new Set(seen.map((m) => m.id));
      undelivered = undelivered.filter((m) => !seenIds.has(m.id));
    }
    return this.#deliverEntries(item.id, undelivered);
  }

  /**
   * Resolve once undelivered entries exist (immediately if they already do),
   * or after `timeoutMs`, or when `signal` aborts. Delivers what it returns;
   * returns nothing if the request was cancelled.
   */
  async waitAndTake(timeoutMs: number, signal?: AbortSignal): Promise<InboxEntry[]> {
    const ready = await this.#wait(() => this.#takeable().length, timeoutMs, signal);
    return ready ? this.take() : [];
  }

  /**
   * waitAndTake for get_updates: orphaned cards' answers count too, and are
   * adopted (see takeWithOrphans).
   */
  async waitAndTakeWithOrphans(timeoutMs: number, signal?: AbortSignal): Promise<OrphanTake> {
    const pending = () => this.#takeable().length + this.orphans().length;
    const ready = await this.#wait(pending, timeoutMs, signal);
    return ready ? this.takeWithOrphans() : { entries: [], adopted: new Set() };
  }

  /** Wait as waitAndTake does; false if nothing may be taken now (cancelled, or the session left). */
  async #wait(pending: () => number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const blocking = timeoutMs > 0 && pending() === 0;
    if (blocking) this.#setListeners(+1);
    try {
      await this.#waitUntil(pending, deadline, signal);
    } finally {
      if (blocking) this.#setListeners(-1);
    }
    // A released wait (the session left) must not take: nobody would see it.
    return !(signal?.aborted || this.#closed);
  }

  #setListeners(delta: number): void {
    this.#listeners += delta;
    this.#reportStatus();
  }

  async #waitUntil(pending: () => number, deadline: number, signal?: AbortSignal): Promise<void> {
    // Loop: another concurrent waiter may take the entries that woke us.
    while (pending() === 0 && !signal?.aborted && !this.#closed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#waiters.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, remaining);
        this.#waiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  /** Re-check what blocked get_updates calls wait for (e.g. a card was just orphaned). */
  wake(): void {
    this.#wakeWaiters();
  }

  /**
   * The session is gone (shutdown, or it detached): release every pending
   * waiter, never block again, and take nothing more.
   */
  releaseAll(): void {
    this.#closed = true;
    this.#unsubscribe();
    this.#wakeWaiters();
  }

  #deliverEntries(itemId: string, messages: Message[]): InboxEntry[] {
    if (messages.length === 0) return [];
    this.#store.setDelivery(new Set(messages.map((m) => m.id)), 'delivered');
    const item = this.#store.get(itemId);
    if (!item) return [];
    return messages.map((m) => ({ item, message: m }));
  }

  #deliver(entries: InboxEntry[]): void {
    if (entries.length)
      this.#store.setDelivery(new Set(entries.map((e) => e.message.id)), 'delivered');
  }

  #confirmChannel(): void {
    if (this.#channelConfirmed) return;
    this.#channelConfirmed = true;
    // The channel works, so everything already pushed has been seen.
    const pushed = this.#takeable().filter((e) => e.message.delivery === 'pushed');
    this.#store.setDelivery(new Set(pushed.map((e) => e.message.id)), 'delivered');
    this.#reportStatus();
  }

  #reportStatus(): void {
    this.#onStatus({ delivery: this.health, listening: this.#listeners > 0 });
  }

  #wakeWaiters(): void {
    for (const wake of [...this.#waiters]) wake();
  }
}
