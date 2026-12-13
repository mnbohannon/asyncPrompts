/**
 * The agent's tools, apart from any transport: schemas, descriptions and
 * handlers. A handler works on a ToolContext, so the same code serves one
 * in-process session and a thin relay in front of the hub.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { AgentActivity } from '../core/activity.js';
import { ATTACHMENT_LIMITS, AttachmentStore } from '../core/attachments.js';
import { DomainError, notFound } from '../core/errors.js';
import type { Inbox, InboxEntry } from '../core/inbox.js';
import {
  agentReplySchema,
  LIMITS,
  newItemsSchema,
  optionSchema,
  slugSchema,
  type WorkInput,
  workInputSchema,
} from '../core/schema.js';
import { type SessionStore, statusOf } from '../core/store.js';
import { summaryView } from '../core/summary.js';
import type { AttachmentRef } from '../core/types.js';
import { AGENT_KINDS } from '../core/types.js';
import { ASK_EXAMPLES } from './examples.js';
import type { FileReader, ReadFile } from './files.js';
import {
  cardMarks,
  formatEntries,
  formatHumanEvent,
  formatItem,
  unblocked,
  type WaitingOn,
  withPiggyback,
} from './format.js';
import { coldReaderNotes } from './lint.js';

/**
 * opened: we just opened a tab · opening: a tab was opened moments ago and is
 * still connecting · connected: a tab is live · manual: nothing was opened;
 * `link` is a single-use URL the human can open themselves.
 */
export type OpenState = 'opened' | 'opening' | 'connected' | 'manual';

export interface OpenResult {
  url: string;
  state: OpenState;
  link?: string | undefined;
}

/** Opens (or reuses) the browser tab. Injected so tests never launch a browser. */
export interface UiController {
  /** Start the web server (idempotent); rejects if it can't. */
  ready(): Promise<void>;
  ensureOpen(options: {
    openBrowser: boolean;
    /** Open even if a tab seems connected. */
    force?: boolean;
  }): Promise<OpenResult>;
}

/** For a not-yet-open page: the link, on its own line, for the agent to relay verbatim. */
const linkBlock = ({ state, link }: OpenResult): string[] =>
  state === 'manual' && link
    ? [
        '',
        'Show the human this link exactly as written, on a line of its own, so they can open it in any browser they like (single-use, valid 2 hours; call ui_link for a new one):',
        link,
      ]
    : [];

const describeOpen = ({ state }: OpenResult): string => {
  switch (state) {
    case 'opened':
      return 'opened it in the browser';
    case 'opening':
      return 'the browser tab is opening';
    case 'connected':
      return 'the UI is already open';
    case 'manual':
      return "the page isn't open in a browser yet; link below";
  }
};

/** What renders in body / reply text, so the agent uses it. */
const MARKDOWN_HELP =
  'Markdown: GitHub tables, lists, links; fenced code with a language (```ts, ```bash: highlighted, with a copy button); ASCII diagrams in a plain ``` block; ```mermaid for flowcharts/sequence diagrams. For images use `attachments`.';

/** The ask tool's description: the reader, the two layers, the wording rules, two examples. */
const ASK_DESCRIPTION = `Post one or more cards to the human's asyncPrompts inbox: a question, a choice, a suggestion to approve, or a result. Returns immediately; each answer arrives later, per card.

The human reads each card later, away from the terminal, without this conversation, and in any order. The aim: they grasp the question as you mean it, quickly, from the card alone.

Two layers.
- Shown (title, background, options, recommendation, impact): only what the human needs to see what is being asked and to decide. A fact belongs here if the right answer would change were it different.
- Folded (body, other_facts): everything else you know that is related. Do not drop a fact because you judge it irrelevant; the human may see a connection you cannot. Move it to other_facts.
Cut words, not facts.

Wording.
- Say what the thing is before asking about it.
- Explain each project-specific name in a few words where it first appears. Use the human's own words, and one name per thing.
- One idea per sentence. Say who does what.
- Make consequences concrete: what happens, to whom, how much. Give a number together with what it means.
- No preamble, hedging or account of your steps. State a real doubt once, as a fact ("Not checked: production data").
- Quote the lines that matter. The human cannot open your files, the chat or other cards.

A simple yes/no needs only a title and one sentence of background.

Examples
${ASK_EXAMPLES.map((e) => JSON.stringify(e)).join('\n')}`;

const attachmentsParam = z
  .array(z.string().max(1024))
  .max(ATTACHMENT_LIMITS.perMessage)
  .optional()
  .describe(
    'Image files to show (PNG, JPEG, GIF or WebP, up to 5 MB each), e.g. screenshots or charts. Paths inside the project folder or the system temp folder.',
  );

const MAX_WAIT_SECONDS = 600;

const text = (t: string): CallToolResult => ({ content: [{ type: 'text', text: t }] });
const failure = (t: string): CallToolResult => ({ ...text(t), isError: true });

const channelAckSchema = z
  .string()
  .max(64)
  .optional()
  .describe('The ack attribute of the <channel> event you are responding to, if any.');

/** Errors speak the tool's snake_case, not the domain's camelCase. */
const toolErrorText = (error: DomainError | z.ZodError) =>
  (error instanceof z.ZodError ? z.prettifyError(error) : error.message)
    .replaceAll('allowOther', 'allow_other')
    .replaceAll('otherFacts', 'other_facts');

/** Human messages on this item the agent has not seen yet (e.g. sent while it was replying). */
const withUnseen = (result: string, unseen: InboxEntry[]) =>
  unseen.length === 0
    ? result
    : `${result}\n\nNewer human message(s) on this item you have not seen yet:\n\n${formatEntries(unseen)}`;

/**
 * Field text the agent sees. Written for one reader: the human, later, away
 * from the terminal, without this conversation (docs/ARCHITECTURE.md §7.2).
 */
const FIELD = {
  kind: 'question: free-text answer. single_choice / multi_choice: pick from options. suggestion: a change you propose, approved or rejected. result: something you finished, acknowledged or commented on.',
  title:
    'The ask itself, as one complete plain sentence that makes sense with nothing else on screen: "Can I drop the legacy `coupons_v1` table?", not "Drop it?" or "Migration question". For a result, state the finding with its key number. Aim for under 120 characters.',
  background:
    'Required, always shown under the title. What the human needs in order to see what is being asked: what the thing is, what is true now, and what makes this a question. 1-3 plain sentences. Only facts that bear on the answer; other related facts go in other_facts. Not a repeat of the title.',
  recommendation:
    'Optional, shown. The answer you would pick and the main reason, in one sentence, so the human can simply agree. For a choice, name the option. Leave it out if you have no real preference.',
  impact:
    'Optional, shown. What the answer sets in motion: what waits on it, what you will change once answered, and anything costly to undo (deleted data, a public API change, spend). One sentence.',
  body: `Optional evidence, folded: the code, diff, log lines, table or diagram the shown text rests on. Paste the relevant excerpt rather than a path. ${MARKDOWN_HELP}`,
  other_facts:
    'Optional, folded. Related things you know but left out of the background because, as far as you can tell, they do not change the answer. The human may see a connection you cannot, so list them instead of dropping them. One short line each, starting with what it is about. Include options you ruled out (with the reason) and anything you assumed or did not check ("Not checked: …").',
  priority:
    'Required: how much this card holds you up. P1: blocks your main work now. P2: needed soon, or blocks part of the work. P3: can wait. Give priority_reason with it. Use P1 sparingly. The human sees it as a label (cards are never reordered) and may set their own, which wins.',
  priority_reason:
    'Required with priority: one short line on why, e.g. "Every later step depends on this".',
  option_description:
    'What happens if this option is picked: who is affected and how, in one concrete sentence. Describe every option on the same points so they can be compared. Not a repeat of the label.',
};

const askOptionSchema = optionSchema.extend({
  description: z
    .string()
    .max(LIMITS.optionDescription)
    .optional()
    .describe(FIELD.option_description),
});

const PRIORITY_REQUIRED =
  'priority is required on every card: P1 (blocks your main work now), P2 (needed soon, or blocks part of the work) or P3 (can wait), with a one-line priority_reason.';

/** Priority as the agent writes it: a label plus its reason (snake_case at this edge). */
const priorityParams = {
  priority: z.enum(['P1', 'P2', 'P3']).optional().describe(FIELD.priority),
  priority_reason: z.string().max(LIMITS.priorityReason).optional().describe(FIELD.priority_reason),
};

/** The card text fields, as the agent writes them (snake_case at this edge). */
const contentParams = {
  background: z.string().max(LIMITS.background),
  recommendation: z.string().max(LIMITS.recommendation).optional().describe(FIELD.recommendation),
  impact: z.string().max(LIMITS.impact).optional().describe(FIELD.impact),
  body: z.string().max(LIMITS.body).optional().describe(FIELD.body),
  other_facts: z
    .array(z.string().max(LIMITS.otherFact))
    .max(LIMITS.otherFacts)
    .optional()
    .describe(FIELD.other_facts),
};

const askItemSchema = z.strictObject({
  id: slugSchema.describe(
    'Stable, descriptive id, unique in this session, e.g. "db-choice". Posting the same id again replaces the card until the human has replied.',
  ),
  kind: z.enum(AGENT_KINDS).describe(FIELD.kind),
  title: z.string().max(LIMITS.title).describe(FIELD.title),
  ...contentParams,
  background: z
    .string({
      error:
        'background is required: one to three plain sentences on what this is about and what is true now, for a reader who has not seen this conversation.',
    })
    .trim()
    .min(
      1,
      'background is required: one to three plain sentences on what this is about and what is true now, for a reader who has not seen this conversation.',
    )
    .max(LIMITS.background)
    .describe(FIELD.background),
  options: z.array(askOptionSchema).optional().describe('Required for single_choice/multi_choice.'),
  allow_other: z.boolean().optional().describe('Choice kinds: allow a free-text answer.'),
  group: z.string().max(LIMITS.group).optional().describe('Optional batch label.'),
  // Required on a new card, so the human always sees P1-P3 (optional in reply updates).
  priority: z
    .enum(['P1', 'P2', 'P3'], {
      error: (issue) =>
        issue.input === undefined ? PRIORITY_REQUIRED : 'priority must be "P1", "P2" or "P3".',
    })
    .describe(FIELD.priority),
  priority_reason: z
    .string({
      error: (issue) =>
        issue.input === undefined
          ? 'priority_reason is required with priority: one short line on why.'
          : undefined,
    })
    .max(
      LIMITS.priorityReason,
      `priority_reason must be one short line (at most ${LIMITS.priorityReason} characters).`,
    )
    .describe(FIELD.priority_reason),
  attachments: attachmentsParam,
});

/** The domain's camelCase field names as the agent knows them. */
const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** "P1" → 1. */
const LEVELS = { P1: 1, P2: 2, P3: 3 } as const;

/** priority + priority_reason → the domain's { level, reason }; one without the other is an error. */
function priorityFromTool(
  priority: keyof typeof LEVELS | undefined,
  reason: string | undefined,
): { level: 1 | 2 | 3; reason: string } | undefined {
  if (priority === undefined && reason === undefined) return undefined;
  if (priority === undefined) {
    throw new DomainError('invalid', 'priority_reason goes with priority (P1, P2 or P3).');
  }
  if (!reason?.trim()) {
    throw new DomainError(
      'invalid',
      `priority ${priority} needs a priority_reason: one short line on why.`,
    );
  }
  return { level: LEVELS[priority], reason };
}

/** snake_case tool fields → the domain's camelCase. */
const fromTool = <
  T extends {
    allow_other?: boolean | undefined;
    other_facts?: string[] | undefined;
    priority?: keyof typeof LEVELS | undefined;
    priority_reason?: string | undefined;
  },
>({
  allow_other,
  other_facts,
  priority,
  priority_reason,
  ...rest
}: T) => ({
  ...rest,
  allowOther: allow_other,
  otherFacts: other_facts,
  priority: priorityFromTool(priority, priority_reason),
});
function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

const STATUS = z.enum(['working', 'on_hold', 'blocked', 'needs_human']);

const statusParams = {
  status: STATUS.optional().describe(
    'working: you are doing what they answered; on_hold: paused; blocked: waits on blocked_by. Omit when you are asking them something (needs_human means the same).',
  ),
  status_note: z
    .string()
    .max(LIMITS.workNote)
    .optional()
    .describe('Shown on the card, e.g. "Building demo16: merge + tests (~20 min)".'),
  blocked_by: slugSchema.optional().describe('status=blocked: the card this one waits on.'),
};

function workFromTool(st: {
  status?: 'working' | 'on_hold' | 'blocked' | 'needs_human' | undefined;
  status_note?: string | undefined;
  blocked_by?: string | undefined;
}): WorkInput {
  return workInputSchema.parse(
    stripUndefined({ state: st.status, note: st.status_note, blockedBy: st.blocked_by }),
  );
}

export type ToolName =
  | 'ask'
  | 'reply'
  | 'set_status'
  | 'summarize'
  | 'resolve'
  | 'get_updates'
  | 'list_items'
  | 'ui_link'
  | 'hook_activity';

interface ToolDef {
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
}

export const TOOL_DEFS = {
  ask: {
    title: 'Ask the human (async)',
    description: ASK_DESCRIPTION,
    inputSchema: {
      items: z.array(askItemSchema).min(1).max(LIMITS.itemsPerBatch),
    },
  },
  reply: {
    title: 'Reply inside a card',
    description:
      'Add your message to an item\'s thread (e.g. a clarification the human asked for). Optionally update the card\'s text or options at the same time. Use this instead of answering in chat. Write replies like cards: for a reader without this conversation. Without `status`, the reply asks the human something and the card goes to their "Needs you" list; with status="working" (or on_hold/blocked) it is a progress update and the card stays under "Claude is working".',
    inputSchema: {
      item_id: slugSchema,
      text: z.string().min(1).max(LIMITS.text).describe(MARKDOWN_HELP),
      attachments: attachmentsParam,
      update: z
        .strictObject({
          title: z.string().max(LIMITS.title).optional(),
          ...contentParams,
          background: contentParams.background.optional(),
          options: z.array(askOptionSchema).optional(),
          allow_other: z.boolean().optional(),
          ...priorityParams,
        })
        .optional(),
      ...statusParams,
      channel_ack: channelAckSchema,
    },
  },
  summarize: {
    title: 'Summarize a card',
    description:
      "Only after the human pressed Summarize on a card (you received a summarize request for it): write one summary of the card's conversation so far. It replaces the older messages on the card, for the human and in what list_items shows you. Keep every decision, open point and fact the human gave; leave out the back-and-forth. Write it for a reader without this conversation.",
    inputSchema: {
      item_id: slugSchema,
      summary: z.string().trim().min(1).max(LIMITS.text).describe(MARKDOWN_HELP),
      channel_ack: channelAckSchema,
    },
  },
  set_status: {
    title: 'Set what you are doing about a card',
    description:
      'Move a card out of the human\'s "Needs you" list without posting a message: working (you are on it), on_hold (paused, e.g. waiting for research), blocked (waits on another card: blocked_by). needs_human puts it back in their list. Posting a reply without status, or proposing resolve, also returns it to them.',
    inputSchema: {
      item_id: slugSchema,
      ...statusParams,
      status: STATUS.describe(
        'working: you are doing what they answered; on_hold: paused; blocked: waits on blocked_by; needs_human: their move.',
      ),
      channel_ack: channelAckSchema,
    },
  },
  resolve: {
    title: 'Resolve an item (two-party)',
    description:
      'propose: suggest the item is settled (closes only when the human agrees). accept/decline: answer a proposal the human made. reopen: reopen a resolved item.',
    inputSchema: {
      item_id: slugSchema,
      action: z.enum(['propose', 'accept', 'decline', 'reopen']),
      summary: z
        .string()
        .max(LIMITS.summary)
        .optional()
        .describe('One-line outcome (propose/accept) or reason (decline/reopen).'),
      channel_ack: channelAckSchema,
    },
  },
  get_updates: {
    title: 'Get human updates',
    description:
      'Return human answers not yet delivered to you. With wait_seconds > 0, block until at least one arrives (use only when you have nothing else to do and channels are unavailable).',
    inputSchema: {
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(MAX_WAIT_SECONDS)
        .optional()
        .describe('Block up to this long for the next answer (default 0: return immediately).'),
    },
  },
  list_items: {
    title: 'List items',
    description:
      'Snapshot of cards with their threads — use after context compaction to recover state.',
    inputSchema: {
      status: z.enum(['awaiting_human', 'awaiting_agent', 'resolved', 'all']).optional(),
      item_id: slugSchema.optional(),
    },
  },
  ui_link: {
    title: 'Link to the asyncPrompts page',
    description:
      'Get a link to the web page, for example when the human asks for it, closed the tab, or says the link expired. Show the link to the human exactly as returned.',
    inputSchema: {},
  },
  hook_activity: {
    title: 'Hook: agent busy/idle (internal)',
    description:
      'Internal: Claude Code hooks call this to report whether you are mid-turn. Do not call it yourself.',
    inputSchema: { state: z.enum(['busy', 'idle']) },
  },
} satisfies Record<ToolName, ToolDef>;

type Args<N extends ToolName> = z.infer<z.ZodObject<(typeof TOOL_DEFS)[N]['inputSchema']>>;

export type ToolHandlers = {
  [N in ToolName]: (args: Args<N>, signal: AbortSignal) => Promise<CallToolResult>;
};

export interface ToolContext {
  store: SessionStore;
  inbox: Inbox;
  activity: AgentActivity;
  sessionId: string;
  harness?: 'omp' | undefined;
  /**
   * Change card `itemId` with `write`, then make it this session's (adopt an
   * orphan). Throws `conflict` before writing if another live session owns
   * it. Only a write that succeeds adopts: a failed call leaves the owner as
   * it was.
   */
  claim<T>(itemId: string, write: () => T): T;
  ui: UiController;
  readAttachment: FileReader;
  /** Open cards from sessions that are no longer connected. */
  earlierCount(): number;
  /** Whether `owner` is a session connected right now. */
  isLive(owner?: string): boolean;
}

/**
 * Throws `conflict` if another session that is still connected owns the card.
 * Unknown ids pass: they are the store's to reject.
 */
export function assertNotLiveElsewhere(
  store: SessionStore,
  sessionId: string,
  isLive: (owner?: string) => boolean,
  itemId: string,
): void {
  const owner = store.get(itemId)?.owner;
  if (
    owner !== undefined &&
    owner !== sessionId &&
    (owner.startsWith('omp_') || sessionId.startsWith('omp_') || isLive(owner))
  ) {
    throw new DomainError(
      'conflict',
      `Card "${itemId}" belongs to another session that is still connected, so you cannot change it. Call list_items to see which cards are yours.`,
    );
  }
}

/** The ownership rules behind ToolContext.claim. */
export function makeClaim(
  store: SessionStore,
  sessionId: string,
  isLive: (owner?: string) => boolean,
): ToolContext['claim'] {
  return (itemId, write) => {
    assertNotLiveElsewhere(store, sessionId, isLive, itemId);
    const result = write();
    // Synchronous with the write: nothing can take the card in between.
    if (store.get(itemId)?.owner !== sessionId) store.setOwner(itemId, sessionId);
    return result;
  };
}

/** `ask` never takes a card over: an id posted by any other session is refused. */
function assertOwnId(store: SessionStore, sessionId: string, id: string): void {
  const item = store.get(id);
  if (item && item.owner !== sessionId) {
    throw new DomainError(
      'conflict',
      `Card "${id}" was posted by another session, so ask cannot replace it; use another id. Call list_items to see it. Replying on the card (reply) takes it over if that session has ended.`,
    );
  }
}

/** The ownership rules behind ToolContext.earlierCount. */
export function makeEarlierCount(
  store: SessionStore,
  sessionId: string,
  isLive: (owner?: string) => boolean,
): () => number {
  return () =>
    store
      .list()
      .filter(
        (i) =>
          statusOf(i) !== 'resolved' &&
          i.owner !== sessionId &&
          !i.owner?.startsWith('omp_') &&
          !isLive(i.owner),
      ).length;
}

const FROM_EARLIER = '(asked by an earlier session)';
const FROM_OTHER = '(asked by another session)';
const EARLIER_ANSWERS =
  "Answers on an earlier session's card are not pushed to you: you get them when you reply on the card (which takes it over) or call get_updates.";

export function createToolHandlers(ctx: ToolContext): ToolHandlers {
  const { store, inbox, activity, ui, sessionId } = ctx;
  const ownIds = (ids: readonly string[]) => {
    for (const id of ids) assertOwnId(store, sessionId, id);
  };
  const waitingOn: WaitingOn = (id) => store.blockedBy(id);
  let firstResultDone = false;

  /** Said once, on the first result: cards the human may still expect answers on. */
  const earlierNote = (): string => {
    if (firstResultDone) return '';
    firstResultDone = true;
    const n = ctx.earlierCount();
    return n > 0
      ? `\n\n${n} open card(s) from earlier sessions in this folder: call list_items to see them. Their answers are not pushed to you: reply on a card (which takes it over) or call get_updates to get them.`
      : '';
  };

  /**
   * Run a handler, map domain errors, and include undelivered human updates.
   * A cancelled call takes nothing: its response is dropped by the client, so
   * anything piggybacked on it would be marked delivered but never seen.
   */
  const tool =
    <A>(
      handler: (
        args: A,
        signal: AbortSignal,
      ) =>
        | Promise<string | { text: string; link: string }>
        | string
        | { text: string; link: string },
    ) =>
    async (args: A, signal: AbortSignal): Promise<CallToolResult> => {
      if (ctx.harness !== 'omp') activity.busy('tool');
      const piggyback = (t: string) =>
        signal.aborted || ctx.harness === 'omp'
          ? t
          : `${withPiggyback(t, inbox.takePiggyback(), waitingOn)}${earlierNote()}`;
      try {
        const value = await handler(args, signal);
        const result = text(piggyback(typeof value === 'string' ? value : value.text));
        if (typeof value !== 'string') result.structuredContent = { link: value.link };
        return result;
      } catch (error) {
        if (error instanceof DomainError || error instanceof z.ZodError) {
          return failure(piggyback(toolErrorText(error)));
        }
        throw error;
      }
    };

  /**
   * Read and check every file (one at a time, at most `perCall`), make sure
   * they fit the session budget, then store them and run `post`. If `post`
   * fails, the stored images are removed again: a failed call costs nothing.
   */
  const withAttachments = async <T>(
    groups: (string[] | undefined)[],
    post: (refs: (AttachmentRef[] | undefined)[]) => T,
    freeing = 0,
  ): Promise<T> => {
    const count = groups.reduce((n, g) => n + (g?.length ?? 0), 0);
    if (count > ATTACHMENT_LIMITS.perCall) {
      throw new DomainError('invalid', `At most ${ATTACHMENT_LIMITS.perCall} images per call.`);
    }
    const files: ReadFile[][] = [];
    let bytes = 0;
    for (const group of groups) {
      const read: ReadFile[] = [];
      for (const path of group ?? []) {
        const file = await ctx.readAttachment(path);
        AttachmentStore.check(file.name, file.bytes);
        bytes += file.bytes.byteLength;
        read.push(file);
      }
      files.push(read);
    }
    store.attachments.assertRoom(bytes, freeing);
    const added: string[] = [];
    try {
      const refs = files.map((group) =>
        group.length
          ? group.map((f) => {
              const ref = store.attachments.add(f.name, f.bytes);
              added.push(ref.id);
              return ref;
            })
          : undefined,
      );
      return post(refs);
    } catch (error) {
      store.attachments.remove(added);
      throw error;
    }
  };

  const deliveryHint = () => {
    switch (inbox.health) {
      case 'channel_live':
        return 'Keep working (or end your turn); each answer arrives as a <channel> event.';
      case 'channel_unconfirmed':
        return 'Keep working. Answers arrive as <channel> events if live delivery is on; it is not confirmed yet, so if you run out of work first, call get_updates(wait_seconds=300) rather than ending your turn.';
      case 'poll':
        return 'Keep working. Answers do not arrive on their own: when you run out of work, call get_updates(wait_seconds=300).';
    }
  };

  return {
    ask: tool(async ({ items }: Args<'ask'>) => {
      const base = items.map(({ attachments: _paths, ...rest }) => fromTool(rest));
      const parsed = newItemsSchema.parse(base); // reject bad input before reading any file
      ownIds(parsed.map((i) => i.id)); // before reading any file
      const replacing = new Set(parsed.filter((i) => store.get(i.id)).map((i) => i.id));
      // Start the server first: if it can't start, nothing is half-posted.
      await ui.ready();
      const created = await withAttachments(
        items.map((i) => i.attachments),
        (refs) => {
          // Again, right before posting: another session may have posted the
          // same id while this call was reading files.
          ownIds(parsed.map((i) => i.id));
          return store.postItems(
            newItemsSchema.parse(base.map((b, i) => ({ ...b, attachments: refs[i] }))),
            sessionId,
          );
        },
        // Images on cards this call replaces are freed, so they don't count twice.
        store.replaceableBytes(parsed.map((i) => i.id)),
      );
      const opened = await ui.ensureOpen({ openBrowser: true });
      const notes = parsed.flatMap((i) => coldReaderNotes(i).map((n) => `- ${i.id}: ${n}`));
      const result = [
        `Posted ${created.length} item(s) to ${opened.url} (${describeOpen(opened)}):`,
        ...created.map((i) => {
          const images = i.thread[0]?.attachments?.length;
          const replaced = replacing.has(i.id) ? ' (replaced the earlier version)' : '';
          const marks = cardMarks(i);
          return `- ${i.id} (${i.kind}): ${i.title}${images ? ` [${images} image(s)]` : ''}${marks.length ? ` (${marks.join('; ')})` : ''}${replaced}`;
        }),
        ...(notes.length
          ? [
              'Notes for a reader who has not seen this conversation (all cards were posted; act on a note only if it is right):',
              ...notes,
              'To fix a card the human has not replied to yet, call ask again with the same id.',
            ]
          : []),
        deliveryHint(),
        ...linkBlock(opened),
      ].join('\n');
      return ctx.harness === 'omp' && opened.state === 'manual' && opened.link
        ? { text: result, link: opened.link }
        : result;
    }),

    reply: tool(
      async ({
        item_id,
        text: replyText,
        update,
        channel_ack,
        attachments,
        ...st
      }: Args<'reply'>) => {
        const patch = update && fromTool(update);
        // Before reading any files: a card we can't change costs no reads or blobs.
        if (!store.get(item_id)) throw notFound(item_id);
        assertNotLiveElsewhere(store, sessionId, ctx.isLive, item_id);
        const work = st.status && st.status !== 'needs_human' ? workFromTool(st) : undefined;
        const base = {
          text: replyText,
          update: patch && stripUndefined(patch),
          ...(work ? { work } : {}),
        };
        agentReplySchema.parse(base);
        // Claimed only with the write, after every file was read and checked.
        const item = await withAttachments([attachments], ([refs]) =>
          ctx.claim(item_id, () =>
            store.agentReply(item_id, agentReplySchema.parse({ ...base, attachments: refs })),
          ),
        );
        const unseen = ctx.harness === 'omp' ? [] : inbox.acknowledge(item_id, channel_ack);
        const changed = item.thread.at(-1)?.changes;
        const marks = cardMarks(item);
        return withUnseen(
          `Replied in "${item.id}"${changed ? ` (updated ${changed.map(snake).join(', ')})` : ''}. Status: ${statusOf(item)}.${marks.length ? ` Card: ${marks.join('; ')}.` : ''}`,
          unseen,
        );
      },
    ),

    set_status: tool(({ item_id, channel_ack, ...st }: Args<'set_status'>) => {
      const work = st.status === 'needs_human' ? null : workFromTool(st);
      const item = ctx.claim(item_id, () => store.setWork(item_id, work));
      const unseen = inbox.acknowledge(item_id, channel_ack);
      const where =
        statusOf(item) === 'awaiting_human'
          ? 'It is in the human\'s "Needs you" list'
          : 'It waits under "Claude is working", off the human\'s list';
      return withUnseen(
        `"${item.id}": ${item.work ? `marked ${item.work.state}` : 'status cleared'}. ${where}. Status: ${statusOf(item)}.`,
        unseen,
      );
    }),

    resolve: tool(({ item_id, action, summary, channel_ack }: Args<'resolve'>) => {
      const item = ctx.claim(item_id, () => store.resolve(item_id, 'agent', action, { summary }));
      const unseen = inbox.acknowledge(item_id, channel_ack);
      const state = item.resolution.state;
      return withUnseen(
        state === 'proposed'
          ? `Proposed resolving "${item.id}"; waiting for the human to agree.`
          : [
              `"${item.id}" is now ${state}.`,
              state === 'resolved' ? unblocked(waitingOn(item.id)) : '',
            ]
              .filter(Boolean)
              .join('\n'),
        unseen,
      );
    }),

    summarize: tool(({ item_id, summary, channel_ack }: Args<'summarize'>) => {
      const item = ctx.claim(item_id, () => store.agentSummary(item_id, { text: summary }));
      const unseen = inbox.acknowledge(item_id, channel_ack);
      const view = summaryView(item);
      return withUnseen(
        `Summarized "${item.id}": ${view.folded.length} earlier messages are folded away on the card.${view.mode === 'delete' ? ' The human can delete them.' : ''}`,
        unseen,
      );
    }),

    get_updates: tool(async ({ wait_seconds }: Args<'get_updates'>, signal) => {
      // `adopted`: cards taken over from earlier sessions by this very call.
      const { entries, adopted } = await inbox.waitAndTakeWithOrphans(
        (wait_seconds ?? 0) * 1000,
        signal,
      );
      if (entries.length === 0) {
        const open = store.list().filter((i) => statusOf(i) === 'awaiting_human').length;
        const none = `No new human updates. ${open} item(s) are waiting on the human.`;
        if (open === 0 || inbox.health === 'channel_live') return none;
        // Nothing can wake an idle agent without a live channel: say what to do.
        return `${none} Answers reach you only through asyncPrompts tool calls. If you have no other work, call get_updates(wait_seconds=300) again. If you end your turn instead, first tell the human that you will see their answers when they next message you (for example "check asyncPrompts").`;
      }
      return entries
        .map((e) => {
          const lines = formatHumanEvent(e.item, e.message, undefined, waitingOn).split('\n');
          if (adopted.has(e.item.id)) lines[0] = `${lines[0]} ${FROM_EARLIER}`;
          return lines.join('\n');
        })
        .join('\n\n');
    }),

    list_items: tool(({ status, item_id }: Args<'list_items'>) => {
      const items = store
        .list()
        .filter((i) => (item_id ? i.id === item_id : true))
        .filter((i) => !status || status === 'all' || statusOf(i) === status);
      if (items.length === 0) return 'No matching items.';
      return items
        .map((i) => {
          const lines = formatItem(i).split('\n');
          if (i.owner !== sessionId) {
            lines[0] = `${lines[0]} ${ctx.isLive(i.owner) ? FROM_OTHER : FROM_EARLIER}`;
          }
          return lines.join('\n');
        })
        .concat(
          items.some((i) => i.owner !== sessionId && !ctx.isLive(i.owner)) ? [EARLIER_ANSWERS] : [],
        )
        .join('\n\n');
    }),

    ui_link: tool(async () => {
      const opened = await ui.ensureOpen({ openBrowser: true, force: true });
      const result = [
        `asyncPrompts UI at ${opened.url}: ${describeOpen(opened)}.`,
        ...linkBlock(opened),
      ].join('\n');
      return ctx.harness === 'omp' && opened.state === 'manual' && opened.link
        ? { text: result, link: opened.link }
        : result;
    }),

    // Called by Claude Code hooks, not by the agent: no piggyback (the result
    // goes to the hook, so anything included would be marked seen but never
    // read), and it doesn't count as the agent being busy.
    hook_activity: async ({ state }: Args<'hook_activity'>) => {
      if (state === 'busy') activity.busy('hook');
      else activity.idle('hook');
      return text('{}');
    },
  };
}
