import { createHash } from 'node:crypto';
import { z } from 'zod';
import { formSchema, submissionSchema } from '../core/decisions.js';
import { DomainError } from '../core/errors.js';
import { LIMITS, optionIdSchema, slugSchema } from '../core/schema.js';
import type { SessionStore } from '../core/store.js';
import type { Item, Message } from '../core/types.js';

export function decisionOwner(route: [string, string]): string {
  return `omp_${createHash('sha256').update(JSON.stringify(route)).digest('hex').slice(0, 48)}`;
}
// Negotiate this capability independently of the MCP socket and disk formats.
export const DECISION_VERSION = 1;
const revision = z.string().min(1).max(32);
const target = { itemId: slugSchema, revision };
const text = z.string().trim().min(1).max(LIMITS.text);
const clientId = z.string().min(1).max(100);
export const commandSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('post'),
    form: formSchema,
    previousRevision: revision.optional(),
  }),
  z.strictObject({ kind: z.literal('reply'), ...target, text }),
  z.strictObject({ kind: z.literal('withdraw'), ...target }),
  z.strictObject({ kind: z.literal('clarify'), ...target, text, clientId }),
  z.strictObject({ kind: z.literal('submit'), itemId: slugSchema, submission: submissionSchema }),
  z.strictObject({ kind: z.literal('receipt'), ...target, eventId: slugSchema }),
]);
export type DecisionCommand = z.infer<typeof commandSchema>;

export const resultSchema = z.object({
  id: slugSchema,
  revision,
  eventId: slugSchema,
  duplicate: z.boolean(),
});
export type DecisionResult = z.infer<typeof resultSchema>;

const envelope = {
  id: slugSchema,
  questionId: slugSchema,
  revision,
  eventId: slugSchema,
  title: z.string(),
  blockedWork: z.string(),
};
const choice = z.object({ id: optionIdSchema, label: z.string() });
export const eventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('clarification'), ...envelope, text }),
  z.strictObject({
    kind: z.literal('decision'),
    ...envelope,
    submission: submissionSchema,
    choice: choice.optional(),
  }),
]);
export type DecisionEvent = z.infer<typeof eventSchema>;

export function eventFor(item: Item, message: Message): DecisionEvent {
  const base = {
    id: item.id,
    questionId: item.form?.id ?? item.id,
    revision: item.thread[0]?.id,
    eventId: message.id,
    title: item.title,
    blockedWork: item.impact ?? '',
  };
  const selected = item.kind === 'single_choice' ? message.choices?.[0] : undefined;
  if (!message.submission && !selected) {
    return eventSchema.parse({ ...base, kind: 'clarification', text: message.text });
  }
  // A pending single choice from the first OMP build has no structured submission.
  const submission = message.submission ?? {
    revision: base.revision,
    clientId: message.clientId ?? message.id,
    answers: [{ fieldId: 'choice', value: selected?.id }],
    note: message.text,
  };
  return eventSchema.parse({ ...base, kind: 'decision', submission, choice: selected });
}

function result(item: Item, event = item.thread.at(-1), duplicate = false): DecisionResult {
  if (!event || !item.thread[0]) throw new Error('Missing decision event.');
  return { id: item.id, revision: item.thread[0].id, eventId: event.id, duplicate };
}

/** A command can address only a card on the socket's project and session branch. */
export function applyDecision(store: SessionStore, owner: string, input: unknown): DecisionResult {
  const command = commandSchema.parse(input);
  if (command.kind === 'post') {
    const posted = store.postForm(owner, command.form, command.previousRevision);
    return result(posted, posted.thread[0]);
  }
  const item = store.get(command.itemId);
  if (!item || item.owner !== owner || item.kind === 'prompt') {
    throw new DomainError('not_found', 'No owned question with that ID.');
  }
  const expected = command.kind === 'submit' ? command.submission.revision : command.revision;
  if (expected !== item.thread[0]?.id) throw new DomainError('conflict', 'The question changed.');
  switch (command.kind) {
    case 'reply':
      return result(store.agentReply(item.id, { text: command.text }, owner));
    case 'withdraw':
      return result(
        store.withdraw(item.id, owner),
        undefined,
        item.resolution.state === 'resolved',
      );
    case 'receipt': {
      const event = item.thread.find((m) => m.id === command.eventId);
      if (!event || (event.delivery !== 'pushed' && event.delivery !== 'delivered')) {
        throw new DomainError('conflict', 'No matching delivery attempt.');
      }
      store.setDelivery(new Set([event.id]), 'delivered');
      return result(item, event, event.delivery === 'delivered');
    }
    case 'clarify':
    case 'submit': {
      if (command.kind === 'submit' && !item.form) {
        const { answers, note, clientId } = command.submission;
        const answer = answers[0];
        if (
          item.kind !== 'single_choice' ||
          answers.length !== 1 ||
          answer?.fieldId !== 'choice' ||
          typeof answer.value !== 'string' ||
          answer.other ||
          answer.note ||
          answer.optionNotes
        ) {
          throw new DomainError('invalid', 'This saved question takes a single choice.');
        }
        const legacy = store.humanReply(item.id, {
          revision: expected,
          choices: [answer.value],
          text: note,
          clientId,
        });
        return result(legacy.item, legacy.message, legacy.duplicate);
      }
      const response =
        command.kind === 'clarify'
          ? store.humanReply(item.id, {
              text: command.text,
              revision: expected,
              clientId: command.clientId,
            })
          : store.submit(item.id, command.submission);
      return result(response.item, response.message, response.duplicate);
    }
  }
}
