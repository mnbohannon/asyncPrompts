/**
 * One connected Claude session: its Inbox, its busy/idle state and the way
 * to push to it. Pushes go only to the session that owns the card.
 *
 * While hooks report the agent busy, answers are held: a channel event that
 * lands mid-turn is labelled "not from your user" by Claude Code, so an
 * approval sent then can't be acted on. Held answers reach the agent in its
 * next asyncPrompts tool result, or are pushed a beat after it goes idle
 * (which starts a fresh turn).
 */
import type { AgentActivity } from '../core/activity.js';
import type { Inbox } from '../core/inbox.js';
import type { SessionStore } from '../core/store.js';
import type { Item, Message } from '../core/types.js';
import { log } from '../log.js';
import { channelMeta, formatHumanEvent } from '../mcp/format.js';

/** How the hub reaches one session: a channel notification, resolved once written. */
export interface SessionTransport {
  push(content: string, meta: Record<string, string>): Promise<void>;
  /**
   * Drop this connection: the same session attached again on a new one.
   * Its calls in flight are aborted and its unconfirmed pushes fail.
   */
  close?(): void;
  /** Whether this connection has already gone (an attach that finishes later must not use it). */
  closed?(): boolean;
}

/** How long after idle held answers are pushed. */
export const FLUSH_DELAY_MS = 300;

export interface SessionLinkOptions {
  id: string;
  projectKey: string;
  /** The Claude Code process (the thin server's parent): pairs hooks with this session. */
  parentPid: number;
  cwd: string;
  store: SessionStore;
  inbox: Inbox;
  activity: AgentActivity;
  transport: SessionTransport;
  harness?: 'omp' | undefined;
  persist?: (() => void) | undefined;
  /** Whether the transport can take a push now (default: until dispose). */
  connected?: () => boolean;
  now?: () => number;
}

export class SessionLink {
  readonly id: string;
  readonly projectKey: string;
  readonly parentPid: number;
  readonly cwd: string;
  readonly inbox: Inbox;
  readonly activity: AgentActivity;
  readonly transport: SessionTransport;
  readonly startedAt: number;
  /** Its last tool call or hook report (the prompt bar's default target is the latest). */
  lastActiveAt: number;
  /** The latest status line report for this session (context, cost), if any. */
  usage:
    | { contextPct: number | null | undefined; costUsd: number | undefined; at: number }
    | undefined;
  readonly #store: SessionStore;
  readonly #connected: () => boolean;
  readonly #omp: boolean;
  readonly #persist: () => void;
  /** Pushes in flight: delivery flips to 'pushed' only once the write is done. */
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #offIdle: () => void;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #disposed = false;

  constructor(options: SessionLinkOptions) {
    this.id = options.id;
    this.projectKey = options.projectKey;
    this.parentPid = options.parentPid;
    this.cwd = options.cwd;
    this.inbox = options.inbox;
    this.activity = options.activity;
    this.transport = options.transport;
    this.#store = options.store;
    this.#omp = options.harness === 'omp';
    this.#persist = options.persist ?? (() => {});
    this.#connected = options.connected ?? (() => true);
    this.startedAt = (options.now ?? Date.now)();
    this.lastActiveAt = this.startedAt;
    // Flush a beat after idle, so the Stop hook has returned (and a Stop hook
    // that blocks has restarted the turn, flipping us back to busy) before the
    // event lands.
    this.#offIdle = this.activity.onIdle(() => {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = setTimeout(() => this.flush(), FLUSH_DELAY_MS);
      this.#flushTimer.unref?.();
    });
  }

  /** A human message arrived: push it now if it is on this session's own card and Claude isn't busy. */
  offer(item: Item, message: Message): void {
    if (item.owner !== this.id || !this.inbox.pushEnabled) return;
    if (!this.#omp && !this.activity.canPush) return;
    this.#push(item, message);
  }

  /** The session left: no more pushes, timers stopped, blocked get_updates released. */
  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#flushTimer);
    this.#offIdle();
    this.activity.dispose();
    this.inbox.releaseAll();
  }

  /** Resolves once every push in flight has finished (or failed). */
  async settled(): Promise<void> {
    await Promise.allSettled(this.#inFlight.values());
  }

  /** Push every answer still pending on this session's cards (if it may be pushed now). */
  flush(): void {
    if (!this.inbox.pushEnabled || (!this.#omp && !this.activity.canPush)) return;
    for (const { item, message } of this.inbox.undelivered()) {
      if (message.delivery === 'pending') this.#push(item, message);
    }
  }

  #push(item: Item, message: Message): void {
    if (this.#disposed || !this.#connected() || this.#inFlight.has(message.id)) return;
    if (this.#omp) {
      try {
        this.#store.setDelivery(new Set([message.id]), 'pushed');
        this.#persist();
      } catch (error) {
        log.warn('could not persist OMP delivery attempt:', error);
        return;
      }
      const content = JSON.stringify({
        id: item.id,
        title: item.title,
        blockedWork: item.impact,
        message,
      });
      const pushing = Promise.resolve()
        .then(() => this.transport.push(content, {}))
        .then(() => {
          this.#store.setDelivery(new Set([message.id]), 'delivered');
          this.#persist();
        })
        .catch((error: unknown) => log.warn('OMP push not confirmed:', error))
        .finally(() => this.#inFlight.delete(message.id));
      this.#inFlight.set(message.id, pushing);
      return;
    }
    // Only a push known to reach Claude starts a turn. On an unconfirmed
    // channel Claude may be idle and never see it; marking it busy would hold
    // later answers for nothing.
    if (this.inbox.channelTrusted) this.activity.busy('push');
    const ack = this.inbox.issueAck(item.id, message);
    const content = formatHumanEvent(item, message, ack, (id) => this.#store.blockedBy(id));
    const pushing = Promise.resolve()
      .then(() => this.transport.push(content, channelMeta(item, message, ack)))
      .then(() => this.inbox.markPushed([message.id]))
      .catch((error: unknown) => log.warn('channel push failed:', error))
      .finally(() => this.#inFlight.delete(message.id));
    this.#inFlight.set(message.id, pushing);
  }
}
