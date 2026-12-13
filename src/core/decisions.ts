/**
 * Typed decision forms: what an agent asks, what the human submits, and the
 * rules that connect them. Pure data and validation, no I/O.
 *
 * A form is one decision. Each field has an id, a kind and bounds. A submission
 * answers the fields of ONE revision of the form. Choices are always option
 * ids, never labels.
 */
import { z } from 'zod';
import { DomainError } from './errors.js';
import { LIMITS, optionIdSchema, slugSchema } from './schema.js';
import type { ChoiceRef, Item, Message } from './types.js';

export const FORM_LIMITS = {
  fields: 20,
  fieldLabel: LIMITS.title,
  fieldDescription: 1_000,
  blockedWork: 500,
  /** Default and highest `maxLength` of a short text field. */
  shortText: 500,
  /** Default `maxLength` of a long text field. */
  longText: 10_000,
  /** Highest `maxLength` a form may set on a long text field. */
  longTextCeiling: 20_000,
  other: 1_000,
  note: 2_000,
  /** The JSON of one form. */
  formBytes: 100_000,
  /** The JSON of one submission: it must fit the 64 KiB HTTP body with room to spare. */
  submissionBytes: 40_000,
  /** Superseded revisions a card keeps. */
  revisions: 20,
} as const;

export const FIELD_KINDS = [
  'single_choice',
  'multi_choice',
  'short_text',
  'long_text',
  'number',
] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

const isChoiceKind = (kind: FieldKind) => kind === 'single_choice' || kind === 'multi_choice';

const fieldOptionSchema = z.strictObject({
  id: optionIdSchema,
  label: z.string().trim().min(1).max(LIMITS.optionLabel),
  description: z.string().max(LIMITS.optionDescription).optional(),
});

export const fieldSchema = z
  .strictObject({
    id: slugSchema,
    label: z.string().trim().min(1).max(FORM_LIMITS.fieldLabel),
    description: z.string().trim().min(1).max(FORM_LIMITS.fieldDescription).optional(),
    kind: z.enum(FIELD_KINDS),
    required: z.boolean(),
    /** Choice kinds: the options, 2 to 20, with unique ids. */
    options: z.array(fieldOptionSchema).min(LIMITS.minOptions).max(LIMITS.maxOptions).optional(),
    /** Choice kinds: the human may write an answer that is not an option. */
    allowOther: z.boolean().optional(),
    /** multi_choice: the fewest and the most picks (an "other" answer counts as a pick). */
    minSelections: z
      .number()
      .int()
      .min(1)
      .max(LIMITS.maxOptions + 1)
      .optional(),
    maxSelections: z
      .number()
      .int()
      .min(1)
      .max(LIMITS.maxOptions + 1)
      .optional(),
    /** Text kinds: the longest answer, in characters. */
    maxLength: z.number().int().min(1).max(FORM_LIMITS.longTextCeiling).optional(),
    /** number: inclusive bounds, and whether it must be a whole number. */
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    integer: z.boolean().optional(),
  })
  .superRefine((field, ctx) => {
    const bad = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    const set = (keys: readonly (keyof typeof field)[], why: string) => {
      for (const key of keys) if (field[key] !== undefined) bad(key, why);
    };
    const kind = field.kind;
    if (isChoiceKind(kind)) {
      set(['maxLength', 'min', 'max', 'integer'], `${kind} does not take this property.`);
      if (!field.options) bad('options', `${kind} requires options.`);
      else if (new Set(field.options.map((o) => o.id)).size !== field.options.length) {
        bad('options', 'Option ids must be unique.');
      }
      if (kind === 'single_choice') {
        set(['minSelections', 'maxSelections'], 'Only multi_choice takes a selection count.');
      } else {
        const picks = (field.options?.length ?? 0) + (field.allowOther ? 1 : 0);
        if ((field.maxSelections ?? 0) > picks) {
          bad('maxSelections', 'maxSelections is more than the answers possible.');
        }
        if ((field.minSelections ?? 0) > picks) {
          bad('minSelections', 'minSelections is more than the answers possible.');
        }
        if (
          field.minSelections !== undefined &&
          field.maxSelections !== undefined &&
          field.minSelections > field.maxSelections
        ) {
          bad('minSelections', 'minSelections is more than maxSelections.');
        }
      }
      return;
    }
    set(['options', 'allowOther', 'minSelections', 'maxSelections'], `${kind} takes no choices.`);
    if (kind === 'number') {
      set(['maxLength'], 'number does not take maxLength.');
      if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
        bad('min', 'min is more than max.');
      }
      return;
    }
    set(['min', 'max', 'integer'], `${kind} does not take this property.`);
    const ceiling = kind === 'short_text' ? FORM_LIMITS.shortText : FORM_LIMITS.longTextCeiling;
    if ((field.maxLength ?? 0) > ceiling) bad('maxLength', `maxLength is over ${ceiling}.`);
  });
export type Field = z.infer<typeof fieldSchema>;

export const formSchema = z
  .strictObject({
    /** Session-local slug. The store gives the card its own unique id. */
    id: slugSchema,
    title: z.string().trim().min(1).max(LIMITS.title),
    background: z.string().trim().min(1).max(LIMITS.background),
    /** What work waits for this decision. */
    blockedWork: z.string().trim().min(1).max(FORM_LIMITS.blockedWork),
    /** Shown to the human, never preselected. */
    recommendation: z.string().trim().min(1).max(LIMITS.recommendation).optional(),
    fields: z.array(fieldSchema).min(1).max(FORM_LIMITS.fields),
  })
  .superRefine((form, ctx) => {
    if (new Set(form.fields.map((f) => f.id)).size !== form.fields.length) {
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'Field ids must be unique.' });
    }
    if (byteLength(form) > FORM_LIMITS.formBytes) {
      ctx.addIssue({ code: 'custom', message: 'The form is too large.' });
    }
  });
export type Form = z.infer<typeof formSchema>;

const answerSchema = z.strictObject({
  fieldId: slugSchema,
  /**
   * single_choice: an option id. multi_choice: option ids. number: a number.
   * Text kinds: the text.
   */
  value: z
    .union([z.string(), z.number().finite(), z.array(z.string()).max(LIMITS.maxOptions)])
    .optional(),
  /** Choice fields with allowOther: the human's own answer. */
  other: z.string().optional(),
  note: z.string().optional(),
  /** Notes on options of this field, by option id. */
  optionNotes: z.record(optionIdSchema, z.string()).optional(),
});
export type Answer = z.infer<typeof answerSchema>;

export const submissionSchema = z.strictObject({
  /** The revision answered: the id of the form's current post (thread[0]). */
  revision: z.string().min(1).max(32),
  /** Idempotency key: a retry with the same key and answers is a duplicate. */
  clientId: z.string().min(1).max(100),
  answers: z.array(answerSchema).max(FORM_LIMITS.fields),
  note: z.string().max(LIMITS.text).optional(),
});
export type Submission = z.infer<typeof submissionSchema>;

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Whether a card is bound to its session: nobody else may adopt, change, summarize or prune it. */
export const isBoundOwner = (owner: string | undefined): boolean =>
  owner?.startsWith('omp_') === true;
export const isBound = (item: Pick<Item, 'form' | 'owner'>): boolean =>
  item.form !== undefined || isBoundOwner(item.owner);

/** Whether two forms are the same ask, field for field. */
export const sameForm = (a: Form, b: Form): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether two normalised submissions carry the same answers (the client id is not compared). */
export const sameAnswers = (a: Submission, b: Submission): boolean =>
  JSON.stringify([a.revision, a.answers, a.note ?? null]) ===
  JSON.stringify([b.revision, b.answers, b.note ?? null]);

/** The text of a parse failure as one line, for a DomainError. */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join(' ');
}

export function parseForm(input: unknown): Form {
  const parsed = formSchema.safeParse(input);
  if (!parsed.success) throw new DomainError('invalid', describeIssues(parsed.error));
  return parsed.data;
}

export function parseSubmission(input: unknown): Submission {
  const parsed = submissionSchema.safeParse(input);
  if (!parsed.success) throw new DomainError('invalid', describeIssues(parsed.error));
  return parsed.data;
}

function invalid(message: string): never {
  throw new DomainError('invalid', message);
}

/** Empty or blank text counts as "not answered". */
const text = (value: string | undefined): string | undefined => value?.trim() || undefined;

function cleanNotes(field: Field, answer: Answer): Pick<Answer, 'note' | 'optionNotes'> {
  const note = text(answer.note);
  if (note && note.length > FORM_LIMITS.note) {
    invalid(`The note on "${field.id}" is over ${FORM_LIMITS.note} characters.`);
  }
  let optionNotes: Record<string, string> | undefined;
  if (answer.optionNotes !== undefined) {
    if (!isChoiceKind(field.kind)) invalid(`"${field.id}" has no options to note.`);
    const known = new Set(field.options?.map((o) => o.id));
    for (const [optionId, raw] of Object.entries(answer.optionNotes)) {
      if (!known.has(optionId)) invalid(`Unknown option "${optionId}" in a note on "${field.id}".`);
      const value = text(raw);
      if (!value) continue;
      if (value.length > FORM_LIMITS.note) {
        invalid(`The note on option "${optionId}" is over ${FORM_LIMITS.note} characters.`);
      }
      optionNotes ??= {};
      optionNotes[optionId] = value;
    }
  }
  return {
    ...(note ? { note } : {}),
    ...(optionNotes ? { optionNotes } : {}),
  };
}

/** The answered value of one field, in canonical form; undefined if it has none. */
function cleanValue(field: Field, answer: Answer): Pick<Answer, 'value' | 'other'> {
  const { value } = answer;
  const other = text(answer.other);
  if (other !== undefined) {
    if (!isChoiceKind(field.kind) || !field.allowOther) {
      invalid(`"${field.id}" does not allow an "other" answer.`);
    }
    if (other.length > FORM_LIMITS.other) {
      invalid(`The "other" answer on "${field.id}" is over ${FORM_LIMITS.other} characters.`);
    }
  } else if (answer.other !== undefined && !isChoiceKind(field.kind)) {
    invalid(`"${field.id}" does not allow an "other" answer.`);
  }
  const options = field.options ?? [];
  switch (field.kind) {
    case 'single_choice': {
      if (value !== undefined && typeof value !== 'string') {
        invalid(`"${field.id}" takes one option id.`);
      }
      const id = text(value as string | undefined);
      if (id !== undefined && !options.some((o) => o.id === id)) {
        invalid(`Unknown option "${id}" for "${field.id}".`);
      }
      if (id !== undefined && other !== undefined) {
        invalid(`"${field.id}" takes one answer: an option or another answer, not both.`);
      }
      return { ...(id !== undefined ? { value: id } : {}), ...(other ? { other } : {}) };
    }
    case 'multi_choice': {
      if (value !== undefined && !Array.isArray(value)) {
        invalid(`"${field.id}" takes a list of option ids.`);
      }
      const ids = (value as string[] | undefined) ?? [];
      if (new Set(ids).size !== ids.length) invalid(`Duplicate options for "${field.id}".`);
      for (const id of ids) {
        if (!options.some((o) => o.id === id)) invalid(`Unknown option "${id}" for "${field.id}".`);
      }
      const count = ids.length + (other !== undefined ? 1 : 0);
      if (count > 0) {
        if (field.minSelections !== undefined && count < field.minSelections) {
          invalid(`"${field.id}" needs at least ${field.minSelections} answers.`);
        }
        if (field.maxSelections !== undefined && count > field.maxSelections) {
          invalid(`"${field.id}" takes at most ${field.maxSelections} answers.`);
        }
      }
      // The form's option order, so equal answers compare equal.
      const ordered = options.map((o) => o.id).filter((id) => ids.includes(id));
      return { ...(ordered.length ? { value: ordered } : {}), ...(other ? { other } : {}) };
    }
    case 'short_text':
    case 'long_text': {
      if (value !== undefined && typeof value !== 'string') invalid(`"${field.id}" takes text.`);
      const body = text(value as string | undefined);
      if (body === undefined) return {};
      const limit =
        field.maxLength ??
        (field.kind === 'short_text' ? FORM_LIMITS.shortText : FORM_LIMITS.longText);
      if (body.length > limit) invalid(`The answer to "${field.id}" is over ${limit} characters.`);
      if (field.kind === 'short_text' && /[\r\n]/.test(body)) {
        invalid(`"${field.id}" takes one line.`);
      }
      return { value: body };
    }
    case 'number': {
      if (value === undefined) return {};
      if (typeof value !== 'number') invalid(`"${field.id}" takes a number.`);
      const n = value as number;
      if (field.integer && !Number.isSafeInteger(n)) invalid(`"${field.id}" takes a whole number.`);
      if (field.min !== undefined && n < field.min) invalid(`"${field.id}" is under ${field.min}.`);
      if (field.max !== undefined && n > field.max) invalid(`"${field.id}" is over ${field.max}.`);
      return { value: n };
    }
  }
}

/**
 * Check a submission against the form revision it answers and return it in
 * canonical form: answers in field order, text trimmed, unanswered fields and
 * empty notes dropped. Throws DomainError `invalid` with the first problem.
 * It does not check the revision id or the client id: the store does.
 */
export function validateSubmission(form: Form, submission: Submission): Submission {
  const fields = new Map(form.fields.map((f) => [f.id, f]));
  const given = new Map<string, Answer>();
  for (const answer of submission.answers) {
    if (!fields.has(answer.fieldId)) invalid(`Unknown field "${answer.fieldId}".`);
    if (given.has(answer.fieldId)) invalid(`Field "${answer.fieldId}" is answered twice.`);
    given.set(answer.fieldId, answer);
  }
  const answers: Answer[] = [];
  for (const field of form.fields) {
    const answer = given.get(field.id);
    const clean = answer && { ...cleanValue(field, answer), ...cleanNotes(field, answer) };
    const answered = clean?.value !== undefined || clean?.other !== undefined;
    if (field.required && !answered) invalid(`"${field.label}" (${field.id}) needs an answer.`);
    // A note explains an answer. It never stands in for one.
    if (clean && !answered && (clean.note || clean.optionNotes)) {
      invalid(`"${field.id}" has a note but no answer.`);
    }
    if (clean && answered) answers.push({ fieldId: field.id, ...clean });
  }
  const note = text(submission.note);
  if (answers.length === 0) invalid('The submission answers no field.');
  const result: Submission = {
    revision: submission.revision,
    clientId: submission.clientId,
    answers,
    ...(note ? { note } : {}),
  };
  if (byteLength(result) > FORM_LIMITS.submissionBytes) invalid('The submission is too large.');
  return result;
}

/**
 * What the older single-choice history shows for a submission: a card with one
 * choice field keeps the plain `choices`, `other` and note fields of a reply.
 * Other forms show their typed `submission` only.
 */
export function historyView(
  form: Form,
  submission: Submission,
): Pick<Message, 'choices' | 'other' | 'text'> {
  const field = form.fields.length === 1 ? form.fields[0] : undefined;
  const answer = submission.answers[0];
  if (
    field &&
    (field.kind === 'long_text' || field.kind === 'short_text') &&
    typeof answer?.value === 'string'
  ) {
    return { text: [answer.value, submission.note].filter(Boolean).join('\n') };
  }
  if (!field || !answer || !isChoiceKind(field.kind)) return {};
  const ids = Array.isArray(answer.value)
    ? answer.value
    : typeof answer.value === 'string'
      ? [answer.value]
      : [];
  const choices: ChoiceRef[] = ids.flatMap((id) => {
    const option = field.options?.find((o) => o.id === id);
    return option ? [{ id, label: option.label }] : [];
  });
  const note = submission.note ?? answer.note;
  return {
    ...(choices.length ? { choices } : {}),
    ...(answer.other ? { other: answer.other } : {}),
    ...(note ? { text: note } : {}),
  };
}
