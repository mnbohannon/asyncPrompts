import { randomUUID } from 'node:crypto';
import type { Answer } from '../core/decisions.js';
import type { Item } from '../core/types.js';
import type { HubClient } from '../hub/client.js';
import type { Delivery } from './delivery.js';
import type { Context } from './host.js';

const ASK = 'Ask for details';
const OTHER = 'Other';
const DONE = 'Review selections';
const WRITE = 'Write an answer';

type Response = { answer: Answer; summary: string } | { clarification: string };

async function compose(ui: Context['ui'], item: Item): Promise<Response | undefined> {
  const field = item.form?.fields[0];
  const options = item.options ?? [];
  const multi = item.kind === 'multi_choice';
  const text = field?.kind === 'long_text' || field?.kind === 'short_text';
  if ((item.form && item.form.fields.length !== 1) || (!text && !options.length)) {
    ui.notify('This question needs a client that supports all its fields.', 'warning');
    return;
  }
  const info = [
    item.title,
    item.background,
    item.impact && `Waiting: ${item.impact}`,
    item.recommendation && `Recommendation: ${item.recommendation}`,
    ...item.thread.slice(1).map((m) => `${m.author === 'human' ? 'You' : 'OMP'}: ${m.text}`),
  ]
    .filter(Boolean)
    .join('\n');
  const fieldId = field?.id ?? 'choice';
  const selected = new Set<string>();
  let other: string | undefined;
  // Only an operator action advances this menu. Escape cancels the whole draft.
  for (;;) {
    const labels = options.map(
      (o) =>
        `${selected.has(o.id) ? '[x] ' : ''}${o.id}: ${o.label}${o.description ? ` - ${o.description}` : ''}`,
    );
    if (text) labels.push(WRITE);
    const custom = other ? `[x] ${OTHER}: ${other}` : OTHER;
    if (item.allowOther) labels.push(custom);
    if (multi && (selected.size || other)) labels.push(DONE);
    labels.push(ASK);
    const choice = await ui.select(info, labels);
    if (!choice) return;
    if (choice === ASK) {
      const clarification = (await ui.input('Ask OMP for details (not a decision)'))?.trim();
      return clarification ? { clarification } : undefined;
    }
    if (choice === WRITE) {
      const value = (await ui.input('Your answer'))?.trim();
      return value ? { answer: { fieldId, value }, summary: value } : undefined;
    }
    if (choice === DONE) break;
    if (choice === custom) {
      other = other ? undefined : (await ui.input('Other answer'))?.trim();
      if (!multi && !other) return;
    } else {
      const option = options[labels.indexOf(choice)];
      if (!option) return;
      if (!selected.delete(option.id)) selected.add(option.id);
    }
    if (!multi) break;
  }
  const picks = options.filter((o) => selected.has(o.id));
  return {
    answer: { fieldId, value: multi ? picks.map((o) => o.id) : picks[0]?.id, other },
    summary: [...picks.map((o) => `${o.id}: ${o.label}`), other].filter(Boolean).join('\n'),
  };
}

export async function terminal(ctx: Context, client: HubClient, delivery: Delivery) {
  const { ui } = ctx;
  const items = await client.questions(AbortSignal.timeout(10_000));
  if (!items.length) return ui.notify('No open questions.', 'info');
  const titles = items.map((item, i) => `${i + 1}. ${item.title}`);
  const title = await ui.select('asyncPrompts', titles);
  if (!title) return;
  const item = items[titles.indexOf(title)];
  if (!item) return;
  const revision = item.thread[0]?.id;
  if (!revision) throw new Error('This question has no revision.');
  if (item.thread.some((m) => m.delivery === 'pushed') || item.resolution.state === 'resolved') {
    ui.notify(
      `Check the conversation for ${item.id} before you act. Delivery is unconfirmed.`,
      'warning',
    );
    return;
  }
  const response = await compose(ui, item);
  if (!response) return;
  const target = { itemId: item.id, revision, clientId: randomUUID() };
  if ('clarification' in response) {
    if (!(await ui.confirm('Send a question without an answer?', response.clarification))) return;
    if (!delivery.current()) throw new Error('This question belongs to a different branch.');
    await client.decision(
      { kind: 'clarify', ...target, text: response.clarification },
      AbortSignal.timeout(10_000),
    );
    return;
  }
  const note = await ui.input('Optional note (Enter to skip)');
  if (
    note === undefined ||
    !(await ui.confirm('Submit answer?', [response.summary, note].join('\n')))
  )
    return;
  if (!delivery.current()) throw new Error('This question belongs to a different branch.');
  await client.decision(
    {
      kind: 'submit',
      itemId: item.id,
      submission: {
        revision,
        clientId: target.clientId,
        answers: [response.answer],
        ...(note && { note }),
      },
    },
    AbortSignal.timeout(10_000),
  );
}
