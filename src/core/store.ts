/**
 * SessionStore — the single writer for items and their threads.
 *
 * Edges (HTTP, MCP) validate shape with ./schema.ts, then call commands here.
 * The store enforces state-dependent rules (resolution protocol, valid choices)
 * and emits a change event after every mutation. Callers always receive
 * copies, so nothing outside the store can mutate its state.
 */

import { AttachmentStore } from './attachments.js';
import { DomainError, notFound } from './errors.js';
import type {
  AgentReplyInput,
  HumanReplyInput,
  ItemPatch,
  NewItemInput,
  PriorityInput,
  ResolutionAction,
  WorkInput,
} from './schema.js';
import { CONTENT_KEYS, LIMITS } from './schema.js';
import { decidingMessage, pendingRequest, summaryView } from './summary.js';
import {
  type AttachmentRef,
  type Author,
  CHOICE_KINDS,
  type ChoiceRef,
  type Delivery,
  type Item,
  type ItemStatus,
  type Message,
  type MessageEvent,
  type PersistedState,
  type PriorityLevel,
  type SessionInfo,
  type SummaryMode,
  VERDICTS_BY_KIND,
  type Work,
} from './types.js';

/**
 * Emitted after every mutation. Listeners may call back into the store (the
 * Inbox does), so events can arrive out of version order: consumers must keep
 * the highest `version` they have seen per item.
 */
export type StoreEvent =
  | { type: 'item'; item: Item; message?: Message | undefined }
  | { type: 'session'; session: SessionInfo }
  /** Cards removed for good (the human cleared resolved cards). */
  | { type: 'cleared'; ids: string[] };

export type StoreListener = (event: StoreEvent) => void;

export interface StoreOptions {
  session: Omit<SessionInfo, 'startedAt' | 'listening' | 'activity'> & { startedAt?: number };
  /** Items and sequence to start from (a snapshot loaded from disk). */
  restore?: PersistedState;
  /** Resolved items older than this are dropped on restore. Default 30 days. */
  retentionMs?: number;
  /** Where images live (e.g. a project's blob dir); default in memory. */
  attachments?: AttachmentStore;
  now?: () => number;
}

export interface HumanReplyResult {
  item: Item;
  message: Message;
  /**
   * Nothing was appended: `clientId` matched an earlier message, or the same
   * verdict was repeated while Claude is already on it.
   */
  duplicate: boolean;
}

/** Derived, never stored: see docs/ARCHITECTURE.md §4. */
export function statusOf(item: Pick<Item, 'resolution' | 'thread' | 'work'>): ItemStatus {
  const r = item.resolution;
  if (r.state === 'resolved') return 'resolved';
  if (decidingMessage(item.thread)?.author === 'human') return 'awaiting_agent';
  // The agent said it is working on it (or paused it): not the human's move.
  if (item.work && !(r.state === 'proposed' && r.by === 'agent')) return 'awaiting_agent';
  return 'awaiting_human';
}

const clone = <T>(value: T): T => structuredClone(value);

const RESOLUTION_HEADROOM = 50;

const SUMMARIZE_REFUSED = {
  resolved: 'Reopen the card to summarize it.',
  waiting: "Claude hasn't received your last summarize request yet.",
  short: 'This card is too short to summarize.',
} as const;
const RETENTION_MS = 30 * 24 * 3600_000;

export class SessionStore {
  readonly #items = new Map<string, Item>();
  readonly #listeners = new Set<StoreListener>();
  readonly #now: () => number;
  #session: SessionInfo;
  #seq = 0;

  /** Images attached to cards and replies in this session. */
  readonly attachments: AttachmentStore;

  constructor(options: StoreOptions) {
    this.#now = options.now ?? Date.now;
    this.attachments = options.attachments ?? new AttachmentStore();
    this.#session = {
      ...options.session,
      listening: false,
      activity: 'unknown',
      startedAt: options.session.startedAt ?? this.#now(),
    };
    if (options.restore) this.#restore(options.restore, options.retentionMs ?? RETENTION_MS);
  }

  #restore(state: PersistedState, retentionMs: number): void {
    const cutoff = this.#now() - retentionMs;
    for (const item of clone(state.items)) {
      if (item.resolution.state === 'resolved' && item.resolution.at < cutoff) continue;
      this.#items.set(item.id, item);
    }
    this.#seq = state.seq;
  }

  /** Everything worth persisting: a deep copy, safe to serialise later. */
  snapshot(): PersistedState {
    return clone({ schema: 1, seq: this.#seq, items: [...this.#items.values()] });
  }

  // ── queries ────────────────────────────────────────────────────────────

  get session(): SessionInfo {
    return clone(this.#session);
  }

  get(itemId: string): Item | undefined {
    const item = this.#items.get(itemId);
    return item && clone(item);
  }

  /** Items in creation order. */
  list(): Item[] {
    return [...this.#items.values()].map(clone);
  }

  /** Highest sequence number issued so far. */
  get seq(): number {
    return this.#seq;
  }

  subscribe(listener: StoreListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // ── agent commands ─────────────────────────────────────────────────────

  postItems(inputs: readonly NewItemInput[], owner?: string): Item[] {
    const ids = inputs.map((i) => i.id);
    if (new Set(ids).size !== ids.length) {
      throw new DomainError('invalid', 'Item ids must be unique within a batch.');
    }
    for (const input of inputs) {
      if ((input.kind as string) === 'prompt') {
        throw new DomainError('invalid', 'Only the human starts a "prompt" card.');
      }
      const existing = this.#items.get(input.id);
      if (existing && (owner?.startsWith('omp_') || existing.owner?.startsWith('omp_'))) {
        throw new DomainError('conflict', `Item "${input.id}" cannot be replaced.`);
      }
      if (existing && !replaceable(existing)) {
        throw new DomainError(
          'conflict',
          `Item "${input.id}" already exists and its thread has moved on since it was posted. Use reply (with update) to change it.`,
        );
      }
    }
    // Validate every image reference before changing anything.
    const refsByInput = inputs.map((input) => this.#knownAttachments(input.attachments));
    const keptIds = new Set(refsByInput.flatMap((refs) => refs ?? []).map((r) => r.id));
    const freed: string[] = [];
    const created = inputs.map((input, index) => {
      const at = this.#now();
      // Re-posting under the same id before anyone replied replaces the card
      // in place (e.g. to add context the agent was told was missing).
      const previous = this.#items.get(input.id);
      // Any change that could invalidate a pick in progress bumps optionsVersion.
      const optionsChanged =
        previous &&
        (previous.kind !== input.kind ||
          Boolean(previous.allowOther) !== Boolean(input.allowOther) ||
          JSON.stringify(previous.options) !== JSON.stringify(input.options));
      const item: Item = {
        id: input.id,
        kind: input.kind,
        title: input.title,
        // The human's name for the card outlives Claude rewriting it.
        humanTitle: previous?.humanTitle,
        // So do the human's priority and pin; Claude's priority is the new post's.
        agentPriority: input.priority && this.#priority(input.priority),
        humanPriority: previous?.humanPriority,
        pinned: previous?.pinned,
        owner: owner ?? previous?.owner,
        ...Object.fromEntries(CONTENT_KEYS.map((k) => [k, input[k] && clone(input[k])])),
        options: input.options && clone(input.options),
        optionsVersion: previous ? previous.optionsVersion + (optionsChanged ? 1 : 0) : 1,
        allowOther: CHOICE_KINDS.has(input.kind) ? (input.allowOther ?? false) : undefined,
        group: input.group || undefined,
        thread: [],
        resolution: { state: 'open' },
        // A re-post fixes the card's text; what the agent is doing about it stands.
        work: previous?.work && clone(previous.work),
        createdAt: previous?.createdAt ?? at,
        updatedAt: at,
        version: previous?.version ?? 0,
      };
      if (previous) {
        freed.push(...previous.thread.flatMap((m) => m.attachments ?? []).map((a) => a.id));
      }
      this.#items.set(item.id, item);
      const message = this.#append(item, {
        author: 'agent',
        event: 'post',
        attachments: refsByInput[index],
      });
      return this.#commit(item, message);
    });
    // Free the replaced posts' images that nothing in this batch still uses.
    this.attachments.remove(freed.filter((id) => !keptIds.has(id)));
    return created;
  }

  /** Bytes of images that re-posting these ids would free (for the budget check). */
  replaceableBytes(ids: readonly string[]): number {
    let bytes = 0;
    for (const id of ids) {
      const item = this.#items.get(id);
      if (!item || !replaceable(item)) continue;
      for (const ref of item.thread[0]?.attachments ?? []) bytes += ref.size;
    }
    return bytes;
  }

  agentReply(itemId: string, input: AgentReplyInput): Item {
    const item = this.#require(itemId);
    this.#assertNotResolved(item, 'reply to');
    this.#assertCapacity(item, LIMITS.threadMessages);
    if (input.work) this.#assertBlocker(item, input.work);
    const changes = input.update ? this.#applyPatch(item, input.update) : [];
    const priority = changes.includes('priority') ? item.agentPriority : undefined;
    this.#cancelProposal(item);
    // A reply without a status asks the human something: it ends any work state.
    item.work = input.work ? this.#work(input.work) : undefined;
    const message = this.#append(item, {
      author: 'agent',
      event: 'reply',
      text: input.text,
      changes: changes.length ? changes : undefined,
      attachments: this.#knownAttachments(input.attachments),
      work: input.work?.state,
      priority: priority && { level: priority.level, reason: priority.reason },
    });
    return this.#commit(item, message);
  }

  /** Open cards the agent marked as blocked by `itemId`. */
  blockedBy(itemId: string): string[] {
    return [...this.#items.values()]
      .filter((i) => i.work?.blockedBy === itemId && i.resolution.state !== 'resolved')
      .map((i) => i.id);
  }

  /**
   * Set or clear (null) what the agent is doing about a card, without a
   * thread message: the card moves between "Needs you" and "Claude is
   * working" only.
   */
  setWork(itemId: string, input: WorkInput | null): Item {
    const item = this.#require(itemId);
    this.#assertNotResolved(item, 'set the status of');
    if (input) this.#assertBlocker(item, input);
    item.work = input ? this.#work(input) : undefined;
    return this.#commit(item);
  }

  /** Hand a card to another session. Page-only: no thread message. */
  setOwner(itemId: string, owner: string): Item {
    const item = this.#require(itemId);
    if (item.owner?.startsWith('omp_') && item.owner !== owner) {
      throw new DomainError('conflict', `Item "${itemId}" belongs to an OMP session.`);
    }
    item.owner = owner;
    return this.#commit(item);
  }

  // ── human commands ─────────────────────────────────────────────────────

  /**
   * The human's own name for a card (undefined or blank: back to Claude's).
   * Page-only: no thread message, nothing is sent to Claude.
   */
  renameItem(itemId: string, title: string | undefined): Item {
    const item = this.#require(itemId);
    const value = title?.trim() || undefined;
    if (value === item.humanTitle) return clone(item);
    item.humanTitle = value;
    return this.#commit(item);
  }

  /**
   * The human's own priority for a card (undefined: back to Claude's). It wins
   * over Claude's. Page-only: no thread message; Claude sees it in list_items.
   */
  setHumanPriority(itemId: string, level: PriorityLevel | undefined): Item {
    const item = this.#require(itemId);
    if (level === item.humanPriority) return clone(item);
    item.humanPriority = level;
    return this.#commit(item);
  }

  /** Pin a card to the top of its section, or unpin it. Page-only, open cards only. */
  setPinned(itemId: string, pinned: boolean): Item {
    const item = this.#require(itemId);
    if (pinned) this.#assertNotResolved(item, 'pin');
    const value = pinned ? true : undefined;
    if (value === item.pinned) return clone(item);
    item.pinned = value;
    return this.#commit(item);
  }

  humanReply(itemId: string, input: HumanReplyInput): HumanReplyResult {
    const item = this.#require(itemId);
    if (input.clientId) {
      const existing = item.thread.find((m) => m.clientId === input.clientId);
      if (existing) return { item: clone(item), message: clone(existing), duplicate: true };
    }
    this.#assertNotResolved(item, 'reply to');
    this.#assertCapacity(item, LIMITS.threadMessages);
    if (input.revision !== undefined && input.revision !== item.thread[0]?.id) {
      throw new DomainError(
        'conflict',
        `Claude rewrote "${item.id}" since you loaded it. Read it again before answering.`,
      );
    }
    if (
      input.choices?.length &&
      input.optionsVersion !== undefined &&
      input.optionsVersion !== item.optionsVersion
    ) {
      throw new DomainError(
        'conflict',
        `The options of "${item.id}" changed since you loaded them. Review and choose again.`,
      );
    }
    if (item.owner?.startsWith('omp_') && (input.verdict || input.other)) {
      throw new DomainError('invalid', 'Choose an option or send a clarification.');
    }
    const choices = this.#resolveChoices(item, input);
    if (item.owner?.startsWith('omp_') && choices?.length) {
      item.resolution = { state: 'resolved', at: this.#now() };
      item.work = undefined;
      item.pinned = undefined;
    }
    if (input.verdict && !VERDICTS_BY_KIND[item.kind].includes(input.verdict)) {
      throw new DomainError('invalid', `Verdict "${input.verdict}" is not valid for ${item.kind}.`);
    }
    // The same verdict again, while the agent is already on it, is a repeat
    // (e.g. a second tap): don't deliver it twice.
    const repeat = this.#repeatedVerdict(item, input);
    if (repeat) return { item: clone(item), message: clone(repeat), duplicate: true };
    this.#cancelProposal(item);
    const message = this.#append(item, {
      author: 'human',
      event: 'reply',
      text: input.text || undefined,
      choices,
      other: input.other || undefined,
      verdict: input.verdict,
      clientId: input.clientId,
      delivery: 'pending',
    });
    const committed = this.#commit(item, message);
    return { item: committed, message: clone(message), duplicate: false };
  }

  /**
   * A message the human typed in the page's prompt bar, to session `owner`:
   * it joins that session's open "prompt" card (one is made on the first
   * message, and again once the last is resolved or full). Delivered to
   * Claude like an answer. Idempotent on `clientId`.
   */
  postPrompt(
    owner: string,
    input: { text: string; clientId?: string | undefined },
  ): HumanReplyResult {
    const mine = [...this.#items.values()].filter((i) => i.kind === 'prompt' && i.owner === owner);
    if (input.clientId) {
      for (const item of mine) {
        const sent = item.thread.find((m) => m.clientId === input.clientId);
        if (sent) return { item: clone(item), message: clone(sent), duplicate: true };
      }
    }
    const room = LIMITS.threadMessages - RESOLUTION_HEADROOM;
    let item = mine.findLast((i) => i.resolution.state !== 'resolved' && i.thread.length < room);
    if (!item) {
      const stem = `you-${
        owner
          .replace(/[^A-Za-z0-9]/g, '')
          .slice(0, 8)
          .toLowerCase() || 'x'
      }`;
      let n = 1;
      while (this.#items.has(`${stem}-${n}`)) n += 1;
      const at = this.#now();
      item = {
        id: `${stem}-${n}`,
        kind: 'prompt',
        title: 'Messages from you',
        owner,
        optionsVersion: 1,
        thread: [],
        resolution: { state: 'open' },
        createdAt: at,
        updatedAt: at,
        version: 0,
      };
      this.#items.set(item.id, item);
    }
    return this.humanReply(item.id, {
      text: input.text,
      ...(input.clientId ? { clientId: input.clientId } : {}),
    });
  }

  withdraw(itemId: string, owner: string): Item {
    const item = this.#require(itemId);
    if (item.owner !== owner || !owner.startsWith('omp_')) {
      throw new DomainError('conflict', 'This question belongs to another session.');
    }
    if (item.resolution.state !== 'open') {
      throw new DomainError('invalid_state', 'This question is no longer open.');
    }
    item.resolution = { state: 'resolved', summary: 'Withdrawn', at: this.#now() };
    item.work = undefined;
    item.pinned = undefined;
    const message = this.#append(item, {
      author: 'agent',
      event: 'resolve_accept',
      text: 'Withdrawn',
    });
    return this.#commit(item, message);
  }

  // ── summarizing a card ─────────────────────────────────────────────────

  /**
   * The human asks Claude to summarize the card's conversation. Delivered to
   * Claude like an answer. Idempotent on `clientId`.
   */
  requestSummary(
    itemId: string,
    input: { mode: SummaryMode; clientId?: string | undefined },
  ): HumanReplyResult {
    const item = this.#require(itemId);
    if (input.clientId) {
      const existing = item.thread.find((m) => m.clientId === input.clientId);
      if (existing) return { item: clone(item), message: clone(existing), duplicate: true };
    }
    const why = summaryView(item).unavailable;
    if (why) throw new DomainError('invalid_state', SUMMARIZE_REFUSED[why]);
    this.#assertCapacity(item, LIMITS.threadMessages);
    const message = this.#append(item, {
      author: 'human',
      event: 'summarize_request',
      summaryMode: input.mode,
      clientId: input.clientId,
      delivery: 'pending',
    });
    const committed = this.#commit(item, message);
    return { item: committed, message: clone(message), duplicate: false };
  }

  /** Claude's summary, answering the human's latest request. Work and resolution stand. */
  agentSummary(itemId: string, input: { text: string }): Item {
    const item = this.#require(itemId);
    this.#assertNotResolved(item, 'summarize');
    const request = pendingRequest(item);
    if (!request) {
      throw new DomainError(
        'invalid_state',
        `The human hasn't asked to summarize "${item.id}". Summaries start from the card's Summarize button.`,
      );
    }
    // Room past the cap, like resolving: a full card can still get its summary.
    this.#assertCapacity(item, LIMITS.threadMessages + RESOLUTION_HEADROOM);
    const message = this.#append(item, {
      author: 'agent',
      event: 'summary',
      text: input.text,
      summaryMode: request.summaryMode,
      throughSeq: request.seq,
    });
    return this.#commit(item, message);
  }

  /**
   * The human deletes what a `delete` summary covers, for good. Refused while
   * Claude hasn't received a covered answer; a no-op once nothing is left.
   */
  deleteSummarized(itemId: string, summaryId?: string): Item {
    const item = this.#require(itemId);
    const view = summaryView(item);
    if (view.mode !== 'delete') {
      throw this.#stateError(item, 'has no summary whose earlier messages can be deleted');
    }
    // The page deletes what it showed: a newer summary may cover more.
    if (summaryId !== undefined && summaryId !== view.summaryId) {
      throw new DomainError(
        'conflict',
        'Claude summarized this card again since you loaded it. Read the new summary before deleting.',
      );
    }
    if (view.folded.length === 0) return clone(item);
    const folded = new Set(view.folded);
    const removed = item.thread.filter((m) => folded.has(m.id));
    if (removed.some((m) => m.author === 'human' && m.delivery !== 'delivered')) {
      throw new DomainError(
        'conflict',
        "Claude hasn't received every message yet. Try again once they show Delivered.",
      );
    }
    item.thread = item.thread.filter((m) => !folded.has(m.id));
    const used = new Set(
      [...this.#items.values()].flatMap((i) =>
        i.thread.flatMap((m) => (m.attachments ?? []).map((a) => a.id)),
      ),
    );
    this.attachments.remove(
      removed.flatMap((m) => (m.attachments ?? []).map((a) => a.id)).filter((id) => !used.has(id)),
    );
    return this.#commit(item);
  }

  /**
   * The human's "Clear resolved cards": remove every resolved card, and the
   * images no remaining card uses. Returns the removed ids.
   */
  clearResolved(): string[] {
    const gone = [...this.#items.values()].filter(
      (i) =>
        i.resolution.state === 'resolved' &&
        (!i.owner?.startsWith('omp_') ||
          !i.thread.some((m) => m.delivery && m.delivery !== 'delivered')),
    );
    if (gone.length === 0) return [];
    for (const item of gone) this.#items.delete(item.id);
    const refs = (items: Iterable<Item>) =>
      [...items].flatMap((i) => i.thread.flatMap((m) => (m.attachments ?? []).map((a) => a.id)));
    const used = new Set(refs(this.#items.values()));
    this.attachments.remove(refs(gone).filter((id) => !used.has(id)));
    const ids = gone.map((i) => i.id);
    this.#emit({ type: 'cleared', ids });
    return ids;
  }

  // ── resolution protocol (both sides) ───────────────────────────────────

  /**
   * Two-party resolution: one side proposes, the other accepts or declines.
   * Proposing when the other side already proposed counts as accepting.
   * Either side may reopen a resolved item. Idempotent on `clientId`.
   */
  resolve(
    itemId: string,
    actor: Author,
    action: ResolutionAction,
    options: { summary?: string | undefined; clientId?: string | undefined } = {},
  ): Item {
    const item = this.#require(itemId);
    if (item.owner?.startsWith('omp_')) {
      throw new DomainError('invalid_state', 'OMP questions cannot use the resolution protocol.');
    }
    const { clientId } = options;
    if (clientId && item.thread.some((m) => m.clientId === clientId)) return clone(item);
    const summary = options.summary || undefined;
    // Resolution events get headroom so a full thread can still be closed.
    this.#assertCapacity(item, LIMITS.threadMessages + RESOLUTION_HEADROOM);
    const r = item.resolution;
    const at = this.#now();
    let event: MessageEvent;

    switch (action) {
      case 'propose': {
        if (r.state === 'resolved') throw this.#stateError(item, 'already resolved');
        if (r.state === 'proposed' && r.by !== actor) {
          return this.resolve(itemId, actor, 'accept', { summary, clientId });
        }
        item.resolution = { state: 'proposed', by: actor, summary, at };
        if (actor === 'agent') item.work = undefined; // "done?" is the human's move
        event = 'resolve_propose';
        break;
      }
      case 'accept': {
        if (r.state !== 'proposed' || r.by === actor) {
          throw this.#stateError(item, `has no resolution proposal from the ${other(actor)}`);
        }
        item.resolution = { state: 'resolved', summary: summary ?? r.summary, at };
        item.work = undefined;
        item.pinned = undefined; // nothing left to bring to the top
        event = 'resolve_accept';
        break;
      }
      case 'decline': {
        if (r.state !== 'proposed' || r.by === actor) {
          throw this.#stateError(item, `has no resolution proposal from the ${other(actor)}`);
        }
        item.resolution = { state: 'open' };
        event = 'resolve_decline';
        break;
      }
      case 'reopen': {
        if (r.state !== 'resolved') throw this.#stateError(item, 'is not resolved');
        item.resolution = { state: 'open' };
        item.work = undefined;
        event = 'reopen';
        break;
      }
    }

    const message = this.#append(item, {
      author: actor,
      event,
      text: summary,
      clientId,
      delivery: actor === 'human' ? 'pending' : undefined,
    });
    return this.#commit(item, message);
  }

  // ── delivery bookkeeping (driven by Inbox) ─────────────────────────────

  /** Set delivery state on human messages. Never moves a message backwards. */
  setDelivery(messageIds: ReadonlySet<string>, state: Delivery): void {
    const rank: Record<Delivery, number> = { pending: 0, pushed: 1, delivered: 2 };
    for (const item of this.#items.values()) {
      let changed = false;
      for (const m of item.thread) {
        if (m.delivery && messageIds.has(m.id) && rank[state] > rank[m.delivery]) {
          m.delivery = state;
          changed = true;
        }
      }
      if (changed) this.#commit(item);
    }
  }

  updateSession(
    patch: Partial<Pick<SessionInfo, 'delivery' | 'name' | 'listening' | 'activity' | 'ended'>>,
  ): void {
    const next = { ...this.#session, ...patch };
    const same =
      next.delivery === this.#session.delivery &&
      next.name === this.#session.name &&
      next.listening === this.#session.listening &&
      next.activity === this.#session.activity &&
      next.ended === this.#session.ended;
    if (same) return;
    this.#session = next;
    this.#emit({ type: 'session', session: clone(next) });
  }

  // ── internals ──────────────────────────────────────────────────────────

  /** Only references to images this session actually holds. */
  #knownAttachments(refs: AttachmentRef[] | undefined): AttachmentRef[] | undefined {
    if (!refs?.length) return undefined;
    // Use the store's own record, never caller-supplied metadata.
    return refs.map((r) => {
      const stored = this.attachments.get(r.id);
      if (!stored) throw new DomainError('invalid', `Unknown attachment "${r.name}".`);
      return stored.ref;
    });
  }

  #require(itemId: string): Item {
    const item = this.#items.get(itemId);
    if (!item) throw notFound(itemId);
    return item;
  }

  /** Checked BEFORE any mutation, so a rejected command never leaves partial state. */
  #assertCapacity(item: Item, limit: number): void {
    if (item.thread.length >= limit) {
      throw new DomainError(
        'invalid_state',
        `The thread of "${item.id}" is full (${item.thread.length} messages). Resolve it and post a new item.`,
      );
    }
  }

  #assertNotResolved(item: Item, verb: string): void {
    if (item.resolution.state === 'resolved') {
      throw new DomainError(
        'invalid_state',
        `Cannot ${verb} "${item.id}": it is resolved. Reopen it first.`,
      );
    }
  }

  #stateError(item: Item, what: string): DomainError {
    return new DomainError('invalid_state', `Item "${item.id}" ${what}.`);
  }

  /**
   * The same bare verdict again while Claude is on it, with nothing asked in
   * between: only progress replies (`work` set) may follow the earlier one.
   */
  #repeatedVerdict(item: Item, input: HumanReplyInput): Message | undefined {
    if (!input.verdict || input.text || input.choices?.length || input.other) return undefined;
    if (statusOf(item) !== 'awaiting_agent') return undefined;
    const index = item.thread.findLastIndex((m) => m.author === 'human' && m.event === 'reply');
    const last = item.thread[index];
    if (!last || last.verdict !== input.verdict || last.text) return undefined;
    const since = item.thread.slice(index + 1);
    return since.every((m) => m.author === 'agent' && m.event === 'reply' && m.work)
      ? last
      : undefined;
  }

  #work(input: WorkInput): Work {
    return {
      state: input.state,
      note: input.note || undefined,
      blockedBy: input.blockedBy,
      at: this.#now(),
    };
  }

  #priority(input: PriorityInput) {
    return { level: input.level, reason: input.reason, at: this.#now() };
  }

  #assertBlocker(item: Item, input: WorkInput): void {
    if (!input.blockedBy) return;
    if (input.blockedBy === item.id) {
      throw new DomainError('invalid', `"${item.id}" can't be blocked by itself.`);
    }
    if (!this.#items.has(input.blockedBy)) {
      throw new DomainError('not_found', `No item "${input.blockedBy}" to be blocked by.`);
    }
  }

  /** A new reply means the conversation continues, so a pending proposal lapses. */
  #cancelProposal(item: Item): void {
    if (item.resolution.state === 'proposed') item.resolution = { state: 'open' };
  }

  #resolveChoices(item: Item, input: HumanReplyInput): ChoiceRef[] | undefined {
    const isChoice = CHOICE_KINDS.has(item.kind);
    if (!isChoice) {
      if (input.choices?.length || input.other) {
        throw new DomainError('invalid', `${item.kind} does not take choices.`);
      }
      return undefined;
    }
    if (input.other && !item.allowOther) {
      throw new DomainError('invalid', `"${item.id}" does not allow an "other" answer.`);
    }
    const ids = input.choices ?? [];
    if (item.kind === 'single_choice' && ids.length + (input.other ? 1 : 0) > 1) {
      throw new DomainError('invalid', `"${item.id}" takes a single choice.`);
    }
    if (new Set(ids).size !== ids.length) {
      throw new DomainError('invalid', 'Duplicate choices.');
    }
    const byId = new Map((item.options ?? []).map((o) => [o.id, o]));
    const refs = ids.map((id) => {
      const option = byId.get(id);
      if (!option) throw new DomainError('invalid', `Unknown option "${id}" for "${item.id}".`);
      return { id, label: option.label };
    });
    return refs.length ? refs : undefined;
  }

  #applyPatch(item: Item, patch: ItemPatch): string[] {
    if ((patch.options || patch.allowOther !== undefined) && !CHOICE_KINDS.has(item.kind)) {
      throw new DomainError('invalid', `${item.kind} does not take options.`);
    }
    const changes: string[] = [];
    for (const key of ['title', ...CONTENT_KEYS, 'options', 'allowOther'] as const) {
      const raw = patch[key];
      if (raw === undefined) continue;
      // An empty string or list clears an optional field.
      const value = raw === '' || (Array.isArray(raw) && raw.length === 0) ? undefined : raw;
      if (JSON.stringify(item[key]) === JSON.stringify(value)) continue;
      (item as unknown as Record<string, unknown>)[key] =
        value === undefined ? undefined : clone(value);
      changes.push(key);
      if (key === 'options') item.optionsVersion += 1;
    }
    const p = patch.priority;
    const current = item.agentPriority;
    if (p && (p.level !== current?.level || p.reason !== current?.reason)) {
      item.agentPriority = this.#priority(p);
      changes.push('priority');
    }
    return changes;
  }

  #append(item: Item, fields: Omit<Message, 'id' | 'seq' | 'at'>): Message {
    const seq = ++this.#seq;
    const message: Message = { id: `m${seq}`, seq, at: this.#now(), ...stripUndefined(fields) };
    item.thread.push(message);
    return message;
  }

  #commit(item: Item, message?: Message): Item {
    item.version += 1;
    item.updatedAt = this.#now();
    this.#emit({ type: 'item', item, message });
    return clone(item);
  }

  #emit(event: StoreEvent): void {
    for (const listener of this.#listeners) {
      try {
        // Each listener gets its own copy so none can affect another.
        listener(clone(event));
      } catch (error) {
        // A broken subscriber must not corrupt the store or starve the others.
        console.error('[asyncPrompts] store listener failed:', error);
      }
    }
  }
}

const other = (actor: Author): Author => (actor === 'agent' ? 'human' : 'agent');

/** A card can be re-posted under its id until anything follows the original post. */
const replaceable = (item: Item) => item.thread.length === 1 && item.resolution.state === 'open';

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
