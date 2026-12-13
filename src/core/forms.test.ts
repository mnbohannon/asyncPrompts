import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Form, formSchema, type Submission } from './decisions.js';
import { DomainError } from './errors.js';
import { Inbox } from './inbox.js';
import type { NewItemInput } from './schema.js';
import { SessionStore, type StoreEvent, statusOf } from './store.js';
import type { Item, PersistedState } from './types.js';

const OWNER = 'omp_aaaa';
const OTHER = 'omp_bbbb';

const form = (extra: Partial<Form> = {}): Form =>
  formSchema.parse({
    id: 'db',
    title: 'Which database?',
    background: 'We need storage.',
    blockedWork: 'The schema migration.',
    fields: [
      {
        id: 'pick',
        label: 'Database',
        kind: 'single_choice',
        required: true,
        options: [
          { id: 'pg', label: 'Postgres' },
          { id: 'sqlite', label: 'SQLite' },
        ],
      },
    ],
    ...extra,
  });
const twoFields = () =>
  form({
    fields: [...form().fields, { id: 'why', label: 'Why', kind: 'long_text', required: false }],
  });

const submission = (revision: string, extra: Partial<Submission> = {}): Submission => ({
  revision,
  clientId: 'c1',
  answers: [{ fieldId: 'pick', value: 'pg' }],
  ...extra,
});

const rev = (item: Item) => item.thread[0]?.id ?? '';

function expectCode(fn: () => unknown, code: DomainError['code']) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe(code);
    return;
  }
  throw new Error(`expected DomainError ${code}`);
}

function makeStore(options: Partial<ConstructorParameters<typeof SessionStore>[0]> = {}) {
  let t = 1000;
  let u = 0;
  return new SessionStore({
    session: { id: 's', name: 'test', delivery: 'poll' },
    now: () => ++t,
    uid: () => `u${String(++u).padStart(4, '0')}`,
    ...options,
  });
}

describe('postForm', () => {
  let store: SessionStore;
  beforeEach(() => {
    store = makeStore();
  });

  it('makes a card with its own id, keeping the local id in item.form.id', () => {
    const item = store.postForm(OWNER, form());
    expect(item.id).not.toBe('db');
    expect(item.id).toMatch(/^f_[A-Za-z0-9]+$/);
    expect(item.form?.id).toBe('db');
    expect(item.owner).toBe(OWNER);
    expect(item.title).toBe('Which database?');
    expect(item.impact).toBe('The schema migration.');
    expect(item.thread).toHaveLength(1);
    expect(statusOf(item)).toBe('awaiting_human');
    expect(store.findForm(OWNER, 'db')?.id).toBe(item.id);
    expect(store.findForm(OTHER, 'db')).toBeUndefined();
  });

  it('gives message ids a unique suffix so another project cannot repeat them', () => {
    const item = store.postForm(OWNER, form());
    expect(rev(item)).toBe('m1-u0002');
    expect(rev(item).length).toBeLessThanOrEqual(32);
  });

  it('lets two owners use the same local id', () => {
    const a = store.postForm(OWNER, form());
    const b = store.postForm(OTHER, form());
    expect(a.id).not.toBe(b.id);
    expect(rev(a)).not.toBe(rev(b));
    expect(store.findForm(OWNER, 'db')?.id).toBe(a.id);
    expect(store.findForm(OTHER, 'db')?.id).toBe(b.id);
  });

  it('returns the same card for an identical retry and refuses a changed form under the id', () => {
    const first = store.postForm(OWNER, form());
    expect(store.postForm(OWNER, form()).version).toBe(first.version);
    expect(store.list()).toHaveLength(1);
    expectCode(() => store.postForm(OWNER, form({ title: 'Changed?' })), 'conflict');
  });

  it('validates the form', () => {
    expectCode(() => store.postForm(OWNER, { ...form(), fields: [] }), 'invalid');
    expectCode(() => store.postForm(OWNER, { ...form(), extra: 1 } as Form), 'invalid');
    expect(store.list()).toHaveLength(0);
  });

  describe('revising', () => {
    it('replaces the form, gives a new revision and keeps the old one with its thread', () => {
      const first = store.postForm(OWNER, form());
      store.humanReply(first.id, { text: 'Why?', revision: rev(first), clientId: 'q1' });
      store.setDelivery(new Set(first.thread.map((m) => m.id)), 'delivered');
      const asked = store.get(first.id) as Item;
      store.setDelivery(new Set(asked.thread.map((m) => m.id)), 'delivered');
      const next = store.postForm(OWNER, form({ title: 'Which store?' }), rev(first));
      expect(next.id).toBe(first.id);
      expect(rev(next)).not.toBe(rev(first));
      expect(next.thread).toHaveLength(1);
      expect(next.title).toBe('Which store?');
      expect(next.form?.title).toBe('Which store?');
      expect(next.revisions).toHaveLength(1);
      expect(next.revisions?.[0]?.revision).toBe(rev(first));
      expect(next.revisions?.[0]?.form.title).toBe('Which database?');
      expect(next.revisions?.[0]?.thread.map((m) => m.text)).toContain('Why?');
      expect(next.version).toBeGreaterThan(first.version);
    });

    it('rejects a stale previous revision and never changes the card', () => {
      const first = store.postForm(OWNER, form());
      const second = store.postForm(OWNER, form({ title: 'v2' }), rev(first));
      expectCode(() => store.postForm(OWNER, form({ title: 'v3' }), rev(first)), 'conflict');
      expect(store.get(first.id)?.form?.title).toBe('v2');
      expect(rev(store.get(first.id) as Item)).toBe(rev(second));
    });

    it('treats a retry of a revision that was made as done', () => {
      const first = store.postForm(OWNER, form());
      const second = store.postForm(OWNER, form({ title: 'v2' }), rev(first));
      const again = store.postForm(OWNER, form({ title: 'v2' }), rev(first));
      expect(rev(again)).toBe(rev(second));
      expect(again.revisions).toHaveLength(1);
    });

    it('makes no new revision for an identical form', () => {
      const first = store.postForm(OWNER, form());
      const same = store.postForm(OWNER, form(), rev(first));
      expect(rev(same)).toBe(rev(first));
      expect(same.revisions).toBeUndefined();
    });

    it('refuses a closed form, an unknown form and another owner', () => {
      const first = store.postForm(OWNER, form());
      expectCode(() => store.postForm(OTHER, form({ title: 'x' }), rev(first)), 'not_found');
      store.submit(first.id, submission(rev(first)));
      expectCode(() => store.postForm(OWNER, form({ title: 'x' }), rev(first)), 'invalid_state');
    });

    it('refuses to bury a message the agent has not received', () => {
      const first = store.postForm(OWNER, form());
      const asked = store.humanReply(first.id, {
        text: 'Which?',
        revision: rev(first),
        clientId: 'q',
      });
      expectCode(() => store.postForm(OWNER, form({ title: 'x' }), rev(first)), 'conflict');
      store.setDelivery(new Set([asked.message.id]), 'delivered');
      expect(store.postForm(OWNER, form({ title: 'x' }), rev(first)).title).toBe('x');
    });

    it('invalidates a submission made against the old revision', () => {
      const first = store.postForm(OWNER, form());
      const second = store.postForm(OWNER, form({ title: 'v2' }), rev(first));
      expectCode(() => store.submit(first.id, submission(rev(first))), 'conflict');
      expect(store.get(first.id)?.resolution.state).toBe('open');
      expect(store.submit(first.id, submission(rev(second))).duplicate).toBe(false);
    });
  });
});

describe('submit', () => {
  let store: SessionStore;
  let events: StoreEvent[];
  let card: Item;
  beforeEach(() => {
    store = makeStore();
    card = store.postForm(OWNER, twoFields());
    events = [];
    store.subscribe((e) => events.push(e));
  });

  it('closes the card as submitted and queues one pending human message', () => {
    const result = store.submit(card.id, submission(rev(card), { note: 'ok' }));
    expect(result.duplicate).toBe(false);
    expect(result.message.event).toBe('submission');
    expect(result.message.delivery).toBe('pending');
    expect(result.message.clientId).toBe('c1');
    expect(result.message.submission?.answers).toEqual([{ fieldId: 'pick', value: 'pg' }]);
    expect(result.item.resolution).toMatchObject({ state: 'resolved', outcome: 'submitted' });
    expect(statusOf(result.item)).toBe('resolved');
    expect(events).toHaveLength(1);
  });

  it('keeps plain choices for the older single-choice history', () => {
    const one = store.postForm(OWNER, form({ id: 'solo' }));
    const result = store.submit(
      one.id,
      submission(rev(one), { answers: [{ fieldId: 'pick', value: 'sqlite', note: 'small' }] }),
    );
    expect(result.message.choices).toEqual([{ id: 'sqlite', label: 'SQLite' }]);
    expect(result.message.text).toBe('small');
  });

  it('accepts only the first valid submission', () => {
    store.submit(card.id, submission(rev(card)));
    expectCode(
      () =>
        store.submit(
          card.id,
          submission(rev(card), {
            clientId: 'c2',
            answers: [{ fieldId: 'pick', value: 'sqlite' }],
          }),
        ),
      'invalid_state',
    );
    const kept = store.get(card.id) as Item;
    expect(kept.thread.filter((m) => m.event === 'submission')).toHaveLength(1);
    expect(kept.thread.at(-1)?.submission?.answers[0]?.value).toBe('pg');
  });

  it('treats a retry with the same client id and answers as a duplicate', () => {
    const first = store.submit(card.id, submission(rev(card)));
    const again = store.submit(card.id, submission(rev(card)));
    expect(again.duplicate).toBe(true);
    expect(again.message.id).toBe(first.message.id);
    expect(store.get(card.id)?.thread).toHaveLength(2);
  });

  it('refuses a client id reused for other answers', () => {
    store.submit(card.id, submission(rev(card)));
    expectCode(
      () =>
        store.submit(
          card.id,
          submission(rev(card), { answers: [{ fieldId: 'pick', value: 'sqlite' }] }),
        ),
      'conflict',
    );
  });

  it('leaves the card open after an invalid answer', () => {
    expectCode(
      () =>
        store.submit(
          card.id,
          submission(rev(card), { answers: [{ fieldId: 'pick', value: 'oracle' }] }),
        ),
      'invalid',
    );
    expectCode(
      () =>
        store.submit(card.id, submission(rev(card), { answers: [{ fieldId: 'why', value: 'x' }] })),
      'invalid',
    );
    expectCode(
      () => store.submit(card.id, { ...submission(rev(card)), extra: 1 } as Submission),
      'invalid',
    );
    const kept = store.get(card.id) as Item;
    expect(kept.resolution.state).toBe('open');
    expect(kept.thread).toHaveLength(1);
    expect(events).toHaveLength(0);
  });

  it('refuses a card that is not a form', () => {
    const plain: NewItemInput = { id: 'q', kind: 'question', title: 'Q?' };
    store.postItems([plain]);
    expectCode(() => store.submit('q', submission('m1')), 'invalid');
    expectCode(() => store.submit('nope', submission('m1')), 'not_found');
  });

  it('refuses a submission after a withdrawal', () => {
    store.withdraw(card.id, OWNER);
    expectCode(() => store.submit(card.id, submission(rev(card))), 'invalid_state');
  });
});

describe('withdraw', () => {
  it('closes the card with a typed withdrawal, not a submission', () => {
    const store = makeStore();
    const card = store.postForm(OWNER, form());
    const item = store.withdraw(card.id, OWNER);
    expect(item.resolution).toMatchObject({ state: 'resolved', outcome: 'withdrawn' });
    expect(item.thread.at(-1)).toMatchObject({ author: 'agent', event: 'withdraw' });
    expect(item.thread.some((m) => m.delivery)).toBe(false);
    expect(store.withdraw(card.id, OWNER).version).toBe(item.version);
  });

  it('refuses another owner, an answered card and an ordinary card', () => {
    const store = makeStore();
    const card = store.postForm(OWNER, form());
    expectCode(() => store.withdraw(card.id, OTHER), 'conflict');
    store.submit(card.id, submission(rev(card)));
    expectCode(() => store.withdraw(card.id, OWNER), 'invalid_state');
    store.postItems([{ id: 'q', kind: 'question', title: 'Q?' }], 's');
    expectCode(() => store.withdraw('q', 's'), 'conflict');
  });
});

describe('clarification and replies on a form card', () => {
  let store: SessionStore;
  let card: Item;
  beforeEach(() => {
    store = makeStore();
    card = store.postForm(OWNER, form());
  });

  it('needs the revision and a client id', () => {
    expectCode(() => store.humanReply(card.id, { text: 'hm', clientId: 'c' }), 'invalid');
    expectCode(() => store.humanReply(card.id, { text: 'hm', revision: rev(card) }), 'invalid');
  });

  it('delivers a clarification without closing, then waits for the agent', () => {
    const result = store.humanReply(card.id, { text: 'Why?', revision: rev(card), clientId: 'c' });
    expect(result.item.resolution.state).toBe('open');
    expect(statusOf(result.item)).toBe('awaiting_agent');
    store.agentReply(card.id, { text: 'Because.' }, OWNER);
    expect(statusOf(store.get(card.id) as Item)).toBe('awaiting_human');
    expect(store.get(card.id)?.resolution.state).toBe('open');
  });

  it('does not accept part of a grouped decision through a reply', () => {
    card = store.postForm(OWNER, twoFields(), rev(card));
    for (const extra of [{ choices: ['pg'] }, { other: 'x' }, { verdict: 'approve' as const }]) {
      expectCode(
        () =>
          store.humanReply(card.id, { text: 't', ...extra, revision: rev(card), clientId: 'c' }),
        'invalid',
      );
    }
    expect(store.get(card.id)?.resolution.state).toBe('open');
  });

  it('rejects a stale revision and a client id reused for a different reply', () => {
    expectCode(
      () => store.humanReply(card.id, { text: 'x', revision: 'm0', clientId: 'c' }),
      'conflict',
    );
    store.humanReply(card.id, { text: 'one', revision: rev(card), clientId: 'c' });
    expect(
      store.humanReply(card.id, { text: 'one', revision: rev(card), clientId: 'c' }).duplicate,
    ).toBe(true);
    expectCode(
      () => store.humanReply(card.id, { text: 'two', revision: rev(card), clientId: 'c' }),
      'conflict',
    );
  });

  it('lets only the owner reply, and without status or edits', () => {
    expectCode(() => store.agentReply(card.id, { text: 'x' }), 'conflict');
    expectCode(() => store.agentReply(card.id, { text: 'x' }, OTHER), 'conflict');
    expectCode(
      () => store.agentReply(card.id, { text: 'x', work: { state: 'working' } }, OWNER),
      'invalid',
    );
    expectCode(
      () => store.agentReply(card.id, { text: 'x', update: { title: 'new' } }, OWNER),
      'invalid',
    );
    expect(store.agentReply(card.id, { text: 'ok' }, OWNER).thread).toHaveLength(2);
  });
});

describe('bound cards and the routes of ordinary cards', () => {
  let store: SessionStore;
  let forms: Item;
  let legacy: Item;
  beforeEach(() => {
    store = makeStore();
    forms = store.postForm(OWNER, form());
    const ask: NewItemInput = {
      id: 'old',
      kind: 'single_choice',
      title: 'Legacy?',
      options: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
      ],
    };
    legacy = store.postItems([ask], OWNER)[0] as Item;
  });

  it.each(['forms', 'legacy'] as const)('protects the %s card from other routes', (which) => {
    const item = which === 'forms' ? forms : legacy;
    expectCode(() => store.setOwner(item.id, 's'), 'conflict');
    expectCode(() => store.setWork(item.id, { state: 'working' }), 'invalid_state');
    expectCode(() => store.requestSummary(item.id, { mode: 'fold' }), 'invalid_state');
    expectCode(() => store.agentSummary(item.id, { text: 's' }), 'invalid_state');
    expectCode(() => store.deleteSummarized(item.id), 'invalid_state');
    expectCode(() => store.resolve(item.id, 'human', 'propose'), 'invalid_state');
    expectCode(() => store.resolve(item.id, 'agent', 'propose'), 'invalid_state');
    expect(store.setOwner(item.id, OWNER).owner).toBe(OWNER);
  });

  it('never replaces a bound card by posting its id again', () => {
    const again: NewItemInput = { id: 'old', kind: 'question', title: 'Changed' };
    expectCode(() => store.postItems([again], 's'), 'conflict');
    expectCode(() => store.postItems([again], OWNER), 'conflict');
    expectCode(() => store.postItems([{ ...again, id: forms.id }], 's'), 'conflict');
    expect(store.get('old')?.title).toBe('Legacy?');
  });

  it('does not let an ordinary card be handed to a bound owner', () => {
    store.postItems([{ id: 'plain', kind: 'question', title: 'Q' }], 's');
    expectCode(() => store.setOwner('plain', OWNER), 'conflict');
  });

  describe('a legacy single-choice card', () => {
    it('needs the revision and a client id to be answered', () => {
      expectCode(() => store.humanReply('old', { choices: ['a'] }), 'invalid');
      expectCode(() => store.humanReply('old', { choices: ['a'], clientId: 'c' }), 'invalid');
      expectCode(
        () => store.humanReply('old', { choices: ['a'], revision: rev(legacy) }),
        'invalid',
      );
      expect(store.get('old')?.resolution.state).toBe('open');
    });

    it('closes on the first choice, as submitted, and refuses a second', () => {
      const result = store.humanReply('old', {
        choices: ['a'],
        text: 'note',
        revision: rev(legacy),
        clientId: 'c',
      });
      expect(result.item.resolution).toMatchObject({ state: 'resolved', outcome: 'submitted' });
      expect(result.message.choices).toEqual([{ id: 'a', label: 'A' }]);
      expectCode(
        () => store.humanReply('old', { choices: ['b'], revision: rev(legacy), clientId: 'd' }),
        'invalid_state',
      );
      expect(
        store.humanReply('old', {
          choices: ['a'],
          text: 'note',
          revision: rev(legacy),
          clientId: 'c',
        }).duplicate,
      ).toBe(true);
      expectCode(
        () => store.humanReply('old', { choices: ['b'], revision: rev(legacy), clientId: 'c' }),
        'conflict',
      );
    });

    it('types a withdrawal', () => {
      const item = store.withdraw('old', OWNER);
      expect(item.resolution).toMatchObject({ state: 'resolved', outcome: 'withdrawn' });
      expect(item.thread.at(-1)?.event).toBe('withdraw');
    });
  });

  it('leaves an ordinary card as it was', () => {
    const plain = store.postItems([{ id: 'plain', kind: 'question', title: 'Q' }], 's')[0] as Item;
    expect(plain.thread[0]?.id).toBe('m3');
    expect(store.humanReply('plain', { text: 'hi' }).duplicate).toBe(false);
    expect(store.agentReply('plain', { text: 'yes' }).thread).toHaveLength(3);
    expect(store.setWork('plain', { state: 'working' }).work?.state).toBe('working');
  });
});

describe('pruning', () => {
  const day = 24 * 3600_000;

  it('keeps a resolved bound card whose submission is unconfirmed, on clear and on restore', () => {
    let now = 10_000;
    const store = makeStore({ now: () => now });
    const card = store.postForm(OWNER, form());
    store.submit(card.id, submission(rev(card)));
    expect(store.clearResolved()).toEqual([]);
    const state = store.snapshot();
    now += 60 * day;
    const restored = makeStore({ now: () => now, restore: state });
    expect(restored.get(card.id)?.resolution.state).toBe('resolved');
    const message = restored.get(card.id)?.thread.at(-1);
    restored.setDelivery(new Set([message?.id as string]), 'delivered');
    expect(restored.clearResolved()).toEqual([card.id]);
  });

  it('drops an old resolved bound card once its delivery is confirmed', () => {
    let now = 10_000;
    const store = makeStore({ now: () => now });
    const card = store.postForm(OWNER, form());
    const done = store.submit(card.id, submission(rev(card)));
    store.setDelivery(new Set([done.message.id]), 'delivered');
    const state: PersistedState = store.snapshot();
    now += 60 * day;
    expect(makeStore({ now: () => now, restore: state }).list()).toHaveLength(0);
  });

  it('keeps an old legacy omp_ card with an unconfirmed answer', () => {
    let now = 10_000;
    const store = makeStore({ now: () => now });
    const [card] = store.postItems(
      [
        {
          id: 'old',
          kind: 'single_choice',
          title: 'L',
          options: [
            { id: 'a', label: 'A' },
            { id: 'b', label: 'B' },
          ],
        },
      ],
      OWNER,
    );
    store.humanReply('old', { choices: ['a'], revision: rev(card as Item), clientId: 'c' });
    const state = store.snapshot();
    now += 60 * day;
    expect(makeStore({ now: () => now, restore: state }).get('old')).toBeDefined();
  });
});

describe('persistDecision', () => {
  it('runs after the change and before listeners hear of it', () => {
    const log: string[] = [];
    const store = makeStore({
      persistDecision: () => log.push(`save:${store.list().length}`),
    });
    store.subscribe(() => log.push('event'));
    store.postForm(OWNER, form());
    expect(log).toEqual(['save:1', 'event']);
  });

  it('saves bound cards only', () => {
    let saves = 0;
    const store = makeStore({ persistDecision: () => (saves += 1) });
    store.postItems([{ id: 'q', kind: 'question', title: 'Q' }], 's');
    store.humanReply('q', { text: 'hi' });
    expect(saves).toBe(0);
    store.postForm(OWNER, form());
    expect(saves).toBe(1);
  });

  describe('when saving fails', () => {
    let failing = false;
    let store: SessionStore;
    let heard: StoreEvent[];
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      failing = false;
      store = makeStore({
        persistDecision: () => {
          if (failing) throw new Error('disk full');
        },
      });
      heard = [];
      store.subscribe((e) => heard.push(e));
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('does not create the card', () => {
      failing = true;
      expectCode(() => store.postForm(OWNER, form()), 'unavailable');
      expect(store.list()).toHaveLength(0);
      expect(store.seq).toBe(0);
      expect(heard).toHaveLength(0);
      failing = false;
      expect(store.postForm(OWNER, form()).thread[0]?.id).toMatch(/^m1-/);
    });

    it('does not accept a submission, and a retry can still win', () => {
      const card = store.postForm(OWNER, form());
      heard.length = 0;
      failing = true;
      expectCode(() => store.submit(card.id, submission(rev(card))), 'unavailable');
      const kept = store.get(card.id) as Item;
      expect(kept).toEqual(card);
      expect(store.seq).toBe(1);
      expect(heard).toHaveLength(0);
      failing = false;
      expect(store.submit(card.id, submission(rev(card))).duplicate).toBe(false);
    });

    it('does not mark a delivery, a revision or a withdrawal', () => {
      const card = store.postForm(OWNER, form());
      const sent = store.humanReply(card.id, { text: 'q', revision: rev(card), clientId: 'c' });
      failing = true;
      expectCode(() => store.setDelivery(new Set([sent.message.id]), 'pushed'), 'unavailable');
      expect(store.get(card.id)?.thread.at(-1)?.delivery).toBe('pending');
      expectCode(() => store.withdraw(card.id, OWNER), 'unavailable');
      expect(store.get(card.id)?.resolution.state).toBe('open');
      failing = false;
      store.setDelivery(new Set([sent.message.id]), 'delivered');
      failing = true;
      expectCode(() => store.postForm(OWNER, form({ title: 'v2' }), rev(card)), 'unavailable');
      expect(store.get(card.id)?.form?.title).toBe('Which database?');
      expect(store.get(card.id)?.revisions).toBeUndefined();
      expect(rev(store.get(card.id) as Item)).toBe(rev(card));
    });
  });
});

describe('inbox and bound cards', () => {
  function setup() {
    const store = makeStore();
    const inbox = new Inbox(store, { mode: 'poll', sessionId: OWNER, isLive: () => false });
    const card = store.postForm(OWNER, form());
    return { store, inbox, card };
  }

  it('lists a bound answer as undelivered but never hands it over through a tool', () => {
    const { store, inbox, card } = setup();
    store.submit(card.id, submission(rev(card)));
    expect(inbox.undelivered()).toHaveLength(1);
    expect(inbox.take()).toEqual([]);
    expect(inbox.takePiggyback()).toEqual([]);
    expect(inbox.acknowledge(card.id)).toEqual([]);
    expect(store.get(card.id)?.thread.at(-1)?.delivery).toBe('pending');
  });

  it('does not let another session adopt a bound card through get_updates', () => {
    const { store, card } = setup();
    store.submit(card.id, submission(rev(card)));
    const other = new Inbox(store, { mode: 'poll', sessionId: 'plain', isLive: () => false });
    expect(other.orphans()).toEqual([]);
    expect(other.takeWithOrphans()).toEqual({ entries: [], adopted: new Set() });
    expect(store.get(card.id)?.owner).toBe(OWNER);
  });

  it('does not make an idle get_updates return at once for a bound answer', async () => {
    const { store, inbox, card } = setup();
    store.submit(card.id, submission(rev(card)));
    const started = Date.now();
    expect(await inbox.waitAndTake(40)).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  });
});
