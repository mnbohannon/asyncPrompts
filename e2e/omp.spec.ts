import { startDemo } from '../scripts/demo-agent.js';
import { decisionOwner } from '../src/hub/decision-channel.js';
import { expect, test } from './test.js';

const owner = decisionOwner(['synthetic', 'main']);
const question = {
  id: 'labels',
  title: 'Which labels?',
  background: 'Prepare the preview.',
  blockedWork: 'Render the labels.',
};
const choices = {
  id: 'choice',
  label: 'Labels',
  kind: 'multi_choice' as const,
  required: true,
  allowOther: true,
  options: [
    { id: 'date', label: 'Date' },
    { id: 'site', label: 'Site' },
  ],
};
const single = { ...choices, kind: 'single_choice' as const, allowOther: false };
let demo: Awaited<ReturnType<typeof startDemo>>;
test.beforeEach(async () => {
  demo = await startDemo({ port: 0, open: false, scripted: false });
});
test.afterEach(async () => {
  await demo.close();
});

test('a reply preserves picks and an unrelated draft, even across a live update and reload', async ({
  page,
}) => {
  const { store } = demo;
  const first = store.postForm(owner, {
    ...question,
    fields: [choices],
    recommendation: 'Use Date.',
  });
  const second = store.postForm(owner, {
    ...question,
    id: 'title',
    title: 'Report title?',
    fields: [{ id: 'answer', kind: 'long_text', label: 'Title', required: true }],
  });
  await page.goto(demo.newLaunchUrl());
  const labels = page.getByRole('article', { name: question.title });
  const title = page.getByRole('article', { name: second.title });
  const date = labels.getByRole('checkbox', { name: 'Date' });
  await expect(date).not.toBeChecked();
  await expect(labels.getByText('OMP suggests')).toBeVisible();
  await expect(labels.getByRole('button', { name: 'Mark resolved' })).toHaveCount(0);
  await title.getByRole('textbox').fill('Unsent title');
  await labels.getByText('Date', { exact: true }).click();
  await labels.getByRole('textbox', { name: 'Note for OMP' }).fill('Which date?');
  await labels.getByRole('button', { name: 'Send reply only' }).click();
  await expect.poll(() => store.get(first.id)?.thread.at(-1)?.text).toBe('Which date?');
  expect(store.get(first.id)?.resolution.state).toBe('open');
  store.agentReply(first.id, { text: 'Use the start date.' }, owner);
  await expect(labels.getByText('Use the start date.')).toBeVisible();
  await expect(date).toBeChecked();
  await expect(labels.getByText('Draft saved')).toBeVisible();
  await page.reload();
  await expect(title.getByRole('textbox')).toHaveValue('Unsent title');
  await expect(date).toBeChecked();
  await labels.getByText('Site', { exact: true }).click();
  await labels.getByRole('textbox', { name: 'Note for OMP' }).fill('Uppercase');
  await labels.getByRole('button', { name: 'Send choices' }).click();
  await expect
    .poll(() => store.get(first.id)?.thread.at(-1)?.submission)
    .toMatchObject({
      answers: [{ fieldId: 'choice', value: ['date', 'site'] }],
      note: 'Uppercase',
    });
  expect(store.get(second.id)?.resolution.state).toBe('open');
  // Deliver the live update first. Hold the HTTP response until the next draft exists.
  const answer = title.getByRole('textbox', { name: 'Your answer' });
  await page.route(
    `**/items/${second.id}/messages`,
    async (route) => {
      const response = await route.fetch();
      await expect(answer).toHaveValue('Annual report');
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await title.getByRole('textbox').press('Control+Enter');
  await expect.poll(() => store.get(second.id)?.thread.at(-1)?.text).toBe('Unsent title');
  expect(store.get(second.id)?.resolution.state).toBe('open');
  store.agentReply(second.id, { text: 'Use a short title.' }, owner);
  await expect(title.getByText('Use a short title.')).toBeVisible();
  await answer.fill('Annual report');
  await expect(title.getByRole('button', { name: 'Send answer' })).toBeEnabled();
  await expect(answer).toHaveValue('Annual report');
  await title.getByRole('button', { name: 'Send answer' }).click();
  await expect
    .poll(() => store.get(second.id)?.thread.at(-1)?.submission?.answers)
    .toEqual([{ fieldId: 'answer', value: 'Annual report' }]);
  await page.getByRole('button', { name: /^Resolved \d+ Show/ }).click();
  await expect(title.getByText('Saved. Waiting for OMP')).toBeVisible();
  await expect(title.getByRole('button', { name: 'Reopen' })).toHaveCount(0);
  const receipt = store.get(second.id)?.thread.at(-1)?.id;
  if (!receipt) throw new Error('Missing submission');
  const ids = new Set([receipt]);
  store.setDelivery(ids, 'pushed');
  await expect(title.getByText('Saved. OMP receipt unconfirmed')).toBeVisible();
  store.setDelivery(ids, 'delivered');
  await expect(title.getByText('Recorded by OMP')).toBeVisible();
});

test('a revised card invalidates a draft and a terminal decision closes the open browser card', async ({
  page,
}) => {
  const { store } = demo;
  const first = store.postForm(owner, { ...question, fields: [choices] });
  await page.goto(demo.newLaunchUrl());
  const card = page.getByRole('article', { name: question.title });
  const date = card.getByRole('checkbox', { name: 'Date' });
  await card.getByText('Date', { exact: true }).click();
  const revised = store.postForm(
    owner,
    { ...question, fields: [choices], background: 'Use a different preview.' },
    first.thread[0]?.id,
  );
  await expect(date).not.toBeChecked();
  await expect(card.getByText(/OMP changed the options/)).toBeVisible();
  const revision = revised.thread[0]?.id;
  if (!revision) throw new Error('Missing revision');
  store.submit(first.id, {
    revision,
    clientId: 'terminal',
    answers: [{ fieldId: 'choice', other: 'Region' }],
  });
  await expect(card.getByRole('checkbox')).toHaveCount(0);
  expect(store.get(first.id)?.thread.at(-1)?.other).toBe('Region');
});

test('a browser submission that a terminal answer overtakes is refused, and the terminal answer stays', async ({
  page,
}) => {
  const { store } = demo;
  const item = store.postForm(owner, { ...question, fields: [single] });
  const revision = item.thread[0]?.id;
  if (!revision) throw new Error('Missing revision');
  await page.goto(demo.newLaunchUrl());
  const card = page.getByRole('article', { name: question.title });
  await card.getByText('Date', { exact: true }).click();
  await card.getByRole('textbox', { name: 'Note for OMP' }).fill('From the old tab');
  // The page sends its answer. The terminal answer reaches the hub before that request.
  await page.route(
    `**/items/${item.id}/messages`,
    async (route) => {
      store.submit(item.id, {
        revision,
        clientId: 'terminal',
        answers: [{ fieldId: 'choice', value: 'site' }],
      });
      await route.continue();
    },
    { times: 1 },
  );
  const response = page.waitForResponse((r) => r.url().includes(`/items/${item.id}/messages`));
  await card.getByRole('button', { name: 'Send choice' }).click();
  expect((await response).status()).toBe(409);
  const thread = store.get(item.id)?.thread ?? [];
  expect(thread.filter((message) => message.submission)).toHaveLength(1);
  expect(thread.at(-1)?.submission).toMatchObject({
    clientId: 'terminal',
    answers: [{ fieldId: 'choice', value: 'site' }],
  });
  await expect(card.getByRole('radio')).toHaveCount(0);
});

test('a hub restart keeps an OMP answer, a draft and an unconfirmed receipt, and the old tab needs a new link', async ({
  page,
  context,
}) => {
  test.setTimeout(45_000);
  const sent = demo.store.postForm(owner, { ...question, fields: [single] });
  const drafted = demo.store.postForm(owner, {
    ...question,
    id: 'format',
    title: 'Which date format?',
    fields: [{ ...single, label: 'Format' }],
  });
  await page.goto(demo.newLaunchUrl());
  const card = page.getByRole('article', { name: question.title });
  await card.getByText('Date', { exact: true }).click();
  await card.getByRole('textbox', { name: 'Note for OMP' }).fill('Use the start date.');
  await card.getByRole('button', { name: 'Send choice' }).click();
  await expect
    .poll(() => demo.store.get(sent.id)?.thread.at(-1)?.submission)
    .toMatchObject({
      note: 'Use the start date.',
      answers: [{ fieldId: 'choice', value: 'date' }],
    });
  // OMP got the answer, but its receipt did not reach the hub before the hub stopped.
  const event = demo.store.get(sent.id)?.thread.at(-1)?.id;
  if (!event) throw new Error('Missing submission');
  demo.store.setDelivery(new Set([event]), 'pushed');
  const draft = page.getByRole('article', { name: drafted.title });
  await draft.getByText('Site', { exact: true }).click();
  await expect(draft.getByText('Draft saved')).toBeVisible();

  await demo.restartHub();
  await expect(page.getByRole('alert')).toContainText('new asyncPrompts link', { timeout: 30_000 });
  await expect(page.getByRole('article')).toHaveCount(0);

  const tab = await context.newPage();
  await tab.goto(demo.newLaunchUrl());
  const restored = tab.getByRole('article', { name: drafted.title });
  await expect(restored.getByRole('radio', { name: 'Site' })).toBeChecked();
  await tab.getByRole('button', { name: /^Resolved \d+ Show/ }).click();
  const answered = tab.getByRole('article', { name: question.title });
  await expect(answered.getByText('Saved. OMP receipt unconfirmed')).toBeVisible();
  const thread = demo.store.get(sent.id)?.thread ?? [];
  expect(thread.filter((message) => message.submission)).toHaveLength(1);
  expect(thread.at(-1)?.delivery).toBe('pushed');
});
