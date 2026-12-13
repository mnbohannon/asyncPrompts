import { describe, expect, it } from 'vitest';
import {
  type Form,
  formSchema,
  historyView,
  type Submission,
  submissionSchema,
  validateSubmission,
} from './decisions.js';
import { DomainError } from './errors.js';

const form = (fields: unknown[], extra: object = {}) => ({
  id: 'f1',
  title: 'Pick things',
  background: 'Context.',
  blockedWork: 'The release.',
  fields,
  ...extra,
});
const choice = {
  id: 'db',
  label: 'Database',
  kind: 'single_choice',
  required: true,
  options: [
    { id: 'pg', label: 'Postgres' },
    { id: 'sqlite', label: 'SQLite' },
  ],
};
const multi = {
  id: 'feat',
  label: 'Features',
  kind: 'multi_choice',
  required: false,
  allowOther: true,
  maxSelections: 2,
  options: [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
    { id: 'c', label: 'C' },
  ],
};
const short = { id: 'name', label: 'Name', kind: 'short_text', required: false, maxLength: 10 };
const long = { id: 'why', label: 'Why', kind: 'long_text', required: false };
const num = {
  id: 'n',
  label: 'Count',
  kind: 'number',
  required: false,
  min: 1,
  max: 10,
  integer: true,
};

const full = formSchema.parse(form([choice, multi, short, long, num]));
const sub = (answers: Submission['answers'], extra: Partial<Submission> = {}): Submission => ({
  revision: 'm1',
  clientId: 'c1',
  answers,
  ...extra,
});
const rejects = (s: Submission, f: Form = full) => {
  try {
    validateSubmission(f, s);
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe('invalid');
    return (e as DomainError).message;
  }
  throw new Error('expected the submission to be rejected');
};

describe('formSchema', () => {
  it('accepts every field kind and a 300 character label', () => {
    expect(
      formSchema.safeParse(form([{ ...choice, label: 'x'.repeat(300) }, multi, short, long, num]))
        .success,
    ).toBe(true);
  });

  it.each([
    ['no fields', form([])],
    ['21 fields', form(Array.from({ length: 21 }, (_, i) => ({ ...short, id: `f${i}` })))],
    ['duplicate field ids', form([short, short])],
    ['a choice without options', form([{ ...choice, options: undefined }])],
    ['one option', form([{ ...choice, options: [choice.options[0]] }])],
    [
      'duplicate option ids',
      form([{ ...choice, options: [choice.options[0], choice.options[0]] }]),
    ],
    ['options on a text field', form([{ ...short, options: choice.options }])],
    ['allowOther on a number', form([{ ...num, allowOther: true }])],
    ['maxLength on a number', form([{ ...num, maxLength: 5 }])],
    ['min over max', form([{ ...num, min: 5, max: 1 }])],
    ['a selection count on a single choice', form([{ ...choice, maxSelections: 1 }])],
    ['maxSelections over the answers possible', form([{ ...multi, maxSelections: 5 }])],
    ['minSelections over maxSelections', form([{ ...multi, minSelections: 2, maxSelections: 1 }])],
    ['a short text over its ceiling', form([{ ...short, maxLength: 501 }])],
    ['an unknown field key', form([{ ...short, placeholder: 'x' }])],
    ['an unknown form key', form([short], { html: '<b>x</b>' })],
    ['a bad field id', form([{ ...short, id: 'has space' }])],
    ['a blank label', form([{ ...short, label: '  ' }])],
    ['required not a boolean', form([{ ...short, required: 'yes' }])],
    ['a blank blockedWork', form([short], { blockedWork: ' ' })],
    ['a label over 300', form([{ ...short, label: 'x'.repeat(301) }])],
  ])('rejects %s', (_label, input) => {
    expect(formSchema.safeParse(input).success).toBe(false);
  });
});

describe('submissionSchema', () => {
  it.each([
    ['an unknown key', { ...sub([]), extra: 1 }],
    ['an unknown answer key', sub([{ fieldId: 'n', value: 1, nope: true } as never])],
    ['a missing client id', { revision: 'm1', answers: [] }],
    ['a revision over 32 characters', { ...sub([]), revision: 'x'.repeat(33) }],
    ['a boolean value', sub([{ fieldId: 'n', value: true } as never])],
    ['a bad option note key', sub([{ fieldId: 'db', optionNotes: { 'a b': 'x' } }])],
  ])('rejects %s', (_label, input) => {
    expect(submissionSchema.safeParse(input).success).toBe(false);
  });
});

describe('validateSubmission', () => {
  it('returns answers in field order, trimmed, with options in form order', () => {
    const result = validateSubmission(
      full,
      sub(
        [
          { fieldId: 'n', value: 3 },
          { fieldId: 'feat', value: ['b', 'a'], note: '  both  ' },
          { fieldId: 'name', value: '  Ada  ' },
          { fieldId: 'db', value: 'pg', optionNotes: { sqlite: ' too small ', pg: '   ' } },
        ],
        { note: ' thanks ' },
      ),
    );
    expect(result.answers).toEqual([
      { fieldId: 'db', value: 'pg', optionNotes: { sqlite: 'too small' } },
      { fieldId: 'feat', value: ['a', 'b'], note: 'both' },
      { fieldId: 'name', value: 'Ada' },
      { fieldId: 'n', value: 3 },
    ]);
    expect(result.note).toBe('thanks');
  });

  it('drops optional fields that carry nothing', () => {
    const result = validateSubmission(
      full,
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'name', value: '   ' },
        { fieldId: 'feat', value: [] },
        { fieldId: 'why' },
      ]),
    );
    expect(result.answers).toEqual([{ fieldId: 'db', value: 'pg' }]);
  });

  it('accepts an "other" answer in place of an option', () => {
    const open = formSchema.parse(form([{ ...choice, allowOther: true }]));
    expect(validateSubmission(open, sub([{ fieldId: 'db', other: ' Mongo ' }])).answers).toEqual([
      { fieldId: 'db', other: 'Mongo' },
    ]);
  });

  it.each([
    [
      'an unknown field',
      sub([
        { fieldId: 'zzz', value: 'x' },
        { fieldId: 'db', value: 'pg' },
      ]),
    ],
    [
      'the same field twice',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'db', value: 'sqlite' },
      ]),
    ],
    ['a missing required field', sub([{ fieldId: 'name', value: 'Ada' }])],
    ['a blank required field', sub([{ fieldId: 'db', value: '  ' }])],
    ['an unknown option', sub([{ fieldId: 'db', value: 'oracle' }])],
    ['a label instead of an option id', sub([{ fieldId: 'db', value: 'Postgres' }])],
    ['a list for a single choice', sub([{ fieldId: 'db', value: ['pg'] }])],
    [
      'a string for a multi choice',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'feat', value: 'a' },
      ]),
    ],
    [
      'a duplicate pick',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'feat', value: ['a', 'a'] },
      ]),
    ],
    [
      'too many picks',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'feat', value: ['a', 'b', 'c'] },
      ]),
    ],
    [
      'picks plus "other" over the maximum',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'feat', value: ['a', 'b'], other: 'z' },
      ]),
    ],
    ['an "other" on a field that forbids it', sub([{ fieldId: 'db', value: 'pg', other: 'z' }])],
    [
      'an "other" on a text field',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'name', other: 'z' },
      ]),
    ],
    ['an option and "other" on a single choice', sub([{ fieldId: 'db', value: 'pg', other: 'z' }])],
    [
      'a number as text',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'name', value: 5 },
      ]),
    ],
    [
      'a numeric string for a number',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'n', value: '3' as never },
      ]),
    ],
    [
      'a number under min',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'n', value: 0 },
      ]),
    ],
    [
      'a number over max',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'n', value: 11 },
      ]),
    ],
    [
      'a fraction for an integer',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'n', value: 2.5 },
      ]),
    ],
    [
      'text over maxLength',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'name', value: 'x'.repeat(11) },
      ]),
    ],
    [
      'a line break in a short text',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'name', value: 'a\nb' },
      ]),
    ],
    [
      'an unknown option in a note',
      sub([{ fieldId: 'db', value: 'pg', optionNotes: { oracle: 'x' } }]),
    ],
    [
      'option notes on a text field',
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'name', value: 'A', optionNotes: { pg: 'x' } },
      ]),
    ],
    ['an over-long note', sub([{ fieldId: 'db', value: 'pg', note: 'x'.repeat(2_001) }])],
  ])('rejects %s', (_label, input) => {
    rejects(input);
  });

  it('rejects an answer made only of notes', () => {
    const optional = formSchema.parse(form([{ ...short, required: false }]));
    expect(rejects(sub([], { note: 'I think so.' }), optional)).toMatch(/answers no field/);
    expect(rejects(sub([{ fieldId: 'name', note: 'hm' }], { note: 'x' }), optional)).toMatch(
      /note but no answer/,
    );
  });

  it('rejects a note on an unanswered field even when another field is answered', () => {
    rejects(
      sub([
        { fieldId: 'db', value: 'pg' },
        { fieldId: 'feat', optionNotes: { a: 'maybe' } },
      ]),
    );
  });

  it('rejects a submission too large for the HTTP body', () => {
    const wide = formSchema.parse(
      form(Array.from({ length: 5 }, (_, i) => ({ ...long, id: `l${i}`, maxLength: 20_000 }))),
    );
    const answers = Array.from({ length: 5 }, (_, i) => ({
      fieldId: `l${i}`,
      value: 'x'.repeat(9_000),
    }));
    expect(rejects(sub(answers), wide)).toMatch(/too large/);
  });
});

describe('historyView', () => {
  const one = formSchema.parse(form([{ ...choice, allowOther: true }]));

  it('maps a lone choice field to the choices of an older reply', () => {
    const clean = validateSubmission(one, sub([{ fieldId: 'db', value: 'sqlite', note: 'light' }]));
    expect(historyView(one, clean)).toEqual({
      choices: [{ id: 'sqlite', label: 'SQLite' }],
      text: 'light',
    });
  });

  it('carries an "other" answer, and prefers the form note', () => {
    const clean = validateSubmission(
      one,
      sub([{ fieldId: 'db', other: 'Mongo', note: 'field' }], { note: 'overall' }),
    );
    expect(historyView(one, clean)).toEqual({ other: 'Mongo', text: 'overall' });
  });

  it('adds nothing for a form with several fields', () => {
    const clean = validateSubmission(full, sub([{ fieldId: 'db', value: 'pg' }]));
    expect(historyView(full, clean)).toEqual({});
  });
});
