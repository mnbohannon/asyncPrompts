/**
 * Input validation for domain commands. Shared by the MCP and HTTP layers so
 * both edges enforce the same rules.
 */
import { z } from 'zod';
import { AGENT_KINDS, CHOICE_KINDS, SUMMARY_MODES } from './types.js';

export const LIMITS = {
  idLength: 64,
  title: 300,
  body: 20_000,
  background: 2_000,
  recommendation: 500,
  impact: 500,
  otherFacts: 12,
  otherFact: 240,
  optionLabel: 200,
  optionDescription: 1_000,
  minOptions: 2,
  maxOptions: 20,
  group: 80,
  text: 20_000,
  summary: 2_000,
  workNote: 300,
  priorityReason: 200,
  itemsPerBatch: 50,
  /** Per-item thread cap: bounds memory and per-event payload size. */
  threadMessages: 500,
} as const;

/** Item and field ids: short slugs. Kept identifier-friendly for channel meta values and URLs. */
export const slugSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
    'Use letters, digits, "-" or "_", starting with a letter or digit.',
  )
  .max(LIMITS.idLength);

/**
 * Option ids: slugs that can also contain ".", so that ids such as "apache-2.0" or "3.11"
 * stay valid. Option ids do not go into channel meta or URLs.
 */
export const optionIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'Use letters, digits, ".", "-" or "_", starting with a letter or digit.',
  )
  .max(LIMITS.idLength);

export const optionSchema = z.object({
  id: optionIdSchema,
  label: z.string().trim().min(1).max(LIMITS.optionLabel),
  description: z.string().max(LIMITS.optionDescription).optional(),
});

const uniqueOptionIds = (options: { id: string }[] | undefined) =>
  !options || new Set(options.map((o) => o.id)).size === options.length;

/** A reference to an image already in the session's AttachmentStore. */
export const attachmentRefSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().min(1).max(255),
  mime: z.string().max(64),
  size: z.number().int().nonnegative(),
});
const attachmentsSchema = z.array(attachmentRefSchema).max(6).optional();

export const priorityLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

/** Claude's priority for a card: a level and the one-line reason for it. */
export const prioritySchema = z.object({
  level: priorityLevelSchema,
  reason: z.string().trim().min(1).max(LIMITS.priorityReason),
});
export type PriorityInput = z.infer<typeof prioritySchema>;

/** The card's text, shared by posting and patching. */
const contentFields = {
  background: z.string().trim().max(LIMITS.background).optional(),
  recommendation: z.string().trim().max(LIMITS.recommendation).optional(),
  impact: z.string().trim().max(LIMITS.impact).optional(),
  body: z.string().max(LIMITS.body).optional(),
  otherFacts: z
    .array(z.string().trim().min(1).max(LIMITS.otherFact))
    .max(LIMITS.otherFacts)
    .optional(),
};

/** Card text fields, in display order. */
export const CONTENT_KEYS = [
  'background',
  'recommendation',
  'impact',
  'body',
  'otherFacts',
] as const;

export const newItemSchema = z
  .object({
    id: slugSchema,
    kind: z.enum(AGENT_KINDS),
    title: z.string().trim().min(1).max(LIMITS.title),
    ...contentFields,
    options: z.array(optionSchema).min(LIMITS.minOptions).max(LIMITS.maxOptions).optional(),
    allowOther: z.boolean().optional(),
    group: z.string().trim().max(LIMITS.group).optional(),
    priority: prioritySchema.optional(),
    attachments: attachmentsSchema,
  })
  .superRefine((item, ctx) => {
    const isChoice = CHOICE_KINDS.has(item.kind);
    if (isChoice && !item.options) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: `${item.kind} requires options.`,
      });
    }
    if (!isChoice && item.options) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: `${item.kind} does not take options.`,
      });
    }
    if (!isChoice && item.allowOther) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowOther'],
        message: 'allowOther is only valid for choice kinds.',
      });
    }
    if (!uniqueOptionIds(item.options)) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Option ids must be unique.' });
    }
  });
export type NewItemInput = z.infer<typeof newItemSchema>;

export const newItemsSchema = z
  .array(newItemSchema)
  .min(1)
  .max(LIMITS.itemsPerBatch)
  .refine((items) => new Set(items.map((i) => i.id)).size === items.length, {
    message: 'Item ids must be unique within a batch.',
  });

/** Fields the agent may patch when replying. Kind and id are immutable. */
export const itemPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(LIMITS.title).optional(),
    ...contentFields,
    // Required on post, so it can be changed but not removed.
    background: z.string().trim().min(1).max(LIMITS.background).optional(),
    options: z.array(optionSchema).min(LIMITS.minOptions).max(LIMITS.maxOptions).optional(),
    allowOther: z.boolean().optional(),
    priority: prioritySchema.optional(),
  })
  .strict()
  .refine((p) => uniqueOptionIds(p.options), { message: 'Option ids must be unique.' });
export type ItemPatch = z.infer<typeof itemPatchSchema>;

/** What the agent sets with `status`: a work state, or `needs_human` to clear it. */
export const workInputSchema = z
  .object({
    state: z.enum(['working', 'on_hold', 'blocked']),
    note: z.string().trim().max(LIMITS.workNote).optional(),
    blockedBy: slugSchema.optional(),
  })
  .refine((w) => w.state === 'blocked' || w.blockedBy === undefined, {
    message: 'blocked_by goes with status "blocked".',
  });
export type WorkInput = z.infer<typeof workInputSchema>;

export const agentReplySchema = z.object({
  text: z.string().trim().min(1).max(LIMITS.text),
  update: itemPatchSchema.optional(),
  attachments: attachmentsSchema,
  /** Keep (or put) the card out of "Needs you": a progress update, not a question. */
  work: workInputSchema.optional(),
});
export type AgentReplyInput = z.infer<typeof agentReplySchema>;

export const humanReplySchema = z
  .object({
    text: z.string().trim().max(LIMITS.text).optional(),
    choices: z.array(optionIdSchema).max(LIMITS.maxOptions).optional(),
    other: z
      .string()
      .trim()
      .max(LIMITS.optionLabel * 5)
      .optional(),
    verdict: z.enum(['approve', 'reject', 'acknowledge']).optional(),
    clientId: z.string().min(1).max(100).optional(),
    /** The options version the human saw (Item.optionsVersion). */
    optionsVersion: z.number().int().positive().optional(),
    /** The post the human answered (thread[0].id): changes when the card is replaced. */
    revision: z.string().max(32).optional(),
  })
  .refine((r) => Boolean(r.text || r.choices?.length || r.other || r.verdict), {
    message: 'A reply needs text, a choice, an "other" answer, or a verdict.',
  });
export type HumanReplyInput = z.infer<typeof humanReplySchema>;

export const renameSchema = z.object({
  /** Empty or null: back to Claude's title. */
  title: z.string().max(LIMITS.title).nullable(),
});

export const prioritySetSchema = z.object({
  /** null: back to Claude's priority. */
  level: priorityLevelSchema.nullable(),
});

export const pinSchema = z.object({ pinned: z.boolean() });

export const resolutionActionSchema = z.object({
  action: z.enum(['propose', 'accept', 'decline', 'reopen']),
  summary: z.string().trim().max(LIMITS.summary).optional(),
  clientId: z.string().min(1).max(100).optional(),
});
export type ResolutionAction = z.infer<typeof resolutionActionSchema>['action'];

/** The page asks Claude to summarize a card, with the human's setting for the older messages. */
export const summarizeRequestSchema = z.object({
  mode: z.enum(SUMMARY_MODES),
  clientId: z.string().min(1).max(100),
});
