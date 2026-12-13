import { describe, expect, it } from 'vitest';
import {
  agentReplySchema,
  humanReplySchema,
  newItemSchema,
  newItemsSchema,
  resolutionActionSchema,
} from './schema.js';

const opts = [
  { id: 'a', label: 'A' },
  { id: 'b', label: 'B' },
];

describe('schemas', () => {
  it.each([
    ['choice without options', { id: 'x', kind: 'single_choice', title: 'T' }],
    ['options on a question', { id: 'x', kind: 'question', title: 'T', options: opts }],
    ['allowOther on a suggestion', { id: 'x', kind: 'suggestion', title: 'T', allowOther: true }],
    [
      'duplicate option ids',
      { id: 'x', kind: 'multi_choice', title: 'T', options: [opts[0], opts[0]] },
    ],
    ['a single option', { id: 'x', kind: 'multi_choice', title: 'T', options: [opts[0]] }],
    ['a bad slug', { id: 'has space', kind: 'question', title: 'T' }],
    ['a blank title', { id: 'x', kind: 'question', title: '   ' }],
  ])('newItemSchema rejects %s', (_l, input) => {
    expect(newItemSchema.safeParse(input).success).toBe(false);
  });

  it('newItemSchema accepts a well-formed choice', () => {
    const r = newItemSchema.safeParse({
      id: 'db-choice',
      kind: 'single_choice',
      title: 'DB?',
      options: opts,
      allowOther: true,
    });
    expect(r.success).toBe(true);
  });

  it('accepts option ids that contain a dot, in a card and in a reply', () => {
    const options = [
      { id: 'apache-2.0', label: 'Apache-2.0' },
      { id: '3.11', label: 'Python 3.11' },
    ];
    const card = { id: 'license', kind: 'single_choice', title: 'T', options };
    expect(newItemSchema.safeParse(card).success).toBe(true);
    expect(humanReplySchema.safeParse({ choices: ['3.11'] }).success).toBe(true);
  });

  it('newItemsSchema rejects duplicate ids in a batch', () => {
    const q = { id: 'x', kind: 'question', title: 'T' };
    expect(newItemsSchema.safeParse([q, q]).success).toBe(false);
  });

  it('agentReplySchema rejects unknown update keys (no silent no-ops)', () => {
    const r = agentReplySchema.safeParse({ text: 'x', update: { kind: 'question' } });
    expect(r.success).toBe(false);
  });

  it('humanReplySchema requires some content', () => {
    expect(humanReplySchema.safeParse({}).success).toBe(false);
    expect(humanReplySchema.safeParse({ text: '   ' }).success).toBe(false);
    expect(humanReplySchema.safeParse({ verdict: 'approve' }).success).toBe(true);
  });

  it('resolutionActionSchema accepts clientId and known actions only', () => {
    expect(resolutionActionSchema.safeParse({ action: 'accept', clientId: 'c' }).success).toBe(
      true,
    );
    expect(resolutionActionSchema.safeParse({ action: 'delete' }).success).toBe(false);
  });
});
