import { startDemo } from '../scripts/demo-agent.js';
import { expect, type Page, test } from './test.js';

type Demo = Awaited<ReturnType<typeof startDemo>>;
let demo: Demo;

test.beforeEach(async () => {
  demo = await startDemo({ port: 0, open: false, delayMs: 300 });
});
test.afterEach(async () => {
  await demo.close();
});

const card = (page: Page, title: RegExp) => page.getByRole('article', { name: title });
const open = async (page: Page) => {
  await page.goto(demo.newLaunchUrl());
  await expect(page.getByRole('heading', { level: 1 })).toContainText('need you');
};

test('the launch code is exchanged and removed from the address bar', async ({ page }) => {
  await open(page);
  expect(page.url()).not.toContain('code=');
  await expect(card(page, /guest cart/)).toBeVisible();
});

test('a used or bogus link shows the gate, not the app', async ({ page }) => {
  await page.goto(`${demo.origin}/#code=bogus`);
  await expect(page.getByText(/new asyncPrompts link/)).toBeVisible();
});

test('answer → Claude works → in-card reply → agree & resolve → reopen', async ({ page }) => {
  await open(page);
  const guest = card(page, /guest cart/);
  await guest.getByRole('textbox').first().fill('Merge them, keep the larger quantity.');
  await guest.getByRole('button', { name: 'Send answer' }).click();

  // The scripted agent replies inside the card and proposes resolving it.
  await expect(guest.getByText('Claude thinks this is resolved')).toBeVisible();
  // The whole thread stays in the card; the human message's ticks say delivered.
  await guest.getByText('Delivered').scrollIntoViewIfNeeded();
  await expect(guest.getByText('Delivered')).toBeVisible();
  await guest.getByRole('button', { name: 'Agree & resolve' }).click();

  const resolvedToggle = page.getByRole('button', { name: /^Resolved \d+ (Show|Hide)/ });
  await resolvedToggle.click();
  const resolved = card(page, /guest cart/);
  await resolved.getByRole('button', { name: 'Reopen' }).click();
  await expect(
    card(page, /guest cart/)
      .getByRole('textbox')
      .first(),
  ).toBeVisible();
});

test('"I did not understand" gets a clarification inside the same card', async ({ page }) => {
  await open(page);
  const coupons = card(page, /coupons_v1/);
  await coupons
    .getByRole('textbox')
    .first()
    .fill("I didn't understand, can you explain in more detail?");
  await coupons.getByRole('button', { name: /Send/ }).click();
  await expect(coupons.getByText(/here's more detail/i)).toBeVisible();
  // Not resolved: the conversation continues in the card.
  await expect(coupons.getByText('Claude thinks this is resolved')).toHaveCount(0);
});

test('single choice, suggestion and result controls reach the agent', async ({ page }) => {
  await open(page);
  const provider = card(page, /payment provider/);
  await provider.getByText('Stripe', { exact: true }).click();
  await provider.getByRole('button', { name: 'Send choice' }).click();
  await expect(provider.getByText(/going with/i)).toBeVisible();

  const suggestion = card(page, /keyset pagination/);
  await suggestion.getByRole('button', { name: 'Approve' }).click();
  await expect(suggestion.getByText(/Applying it now/)).toBeVisible();

  const result = card(page, /8 times faster/);
  await result.getByRole('button', { name: 'Acknowledge' }).click();
  await expect(result.getByText('Claude thinks this is resolved')).toBeVisible();

  const thread = demo.store.get('payment-provider')?.thread ?? [];
  expect(thread.some((m) => m.author === 'human' && m.choices?.[0]?.id === 'stripe')).toBe(true);
});

test('drafts survive a reload', async ({ page }) => {
  await open(page);
  await card(page, /guest cart/)
    .getByRole('textbox')
    .first()
    .fill('half-written thought');
  await page.waitForTimeout(600); // debounce
  await page.reload();
  await expect(
    card(page, /guest cart/)
      .getByRole('textbox')
      .first(),
  ).toHaveValue('half-written thought');
});

test('theme toggle switches and persists', async ({ page }) => {
  await open(page);
  await page.getByRole('radio', { name: /dark/i }).check({ force: true });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('radio', { name: /light/i }).check({ force: true });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('a single choice can be unpicked: clicking the picked option again clears it', async ({
  page,
}) => {
  await page.goto(demo.newLaunchUrl());
  const c = card(page, /Which payment provider/);
  const stripe = c.getByRole('radio', { name: /^Stripe/ });
  const other = c.getByRole('radio', { name: /^Adyen/ });
  await c.locator('.opt', { hasText: 'Stripe' }).click();
  await expect(stripe).toBeChecked();
  await c.locator('.opt', { hasText: 'Stripe' }).click();
  await expect(stripe).not.toBeChecked();
  await expect(c.getByText('Nothing picked')).toHaveCount(0); // options still open
  // Picking another, then arrowing, still moves the pick as a radio group does.
  await c.locator('.opt', { hasText: 'Adyen' }).click();
  await expect(other).toBeChecked();
  await other.press('ArrowUp');
  await expect(stripe).toBeChecked();
  await expect(other).not.toBeChecked();
  // Space on the picked option clears it too.
  await stripe.press('Space');
  await expect(stripe).not.toBeChecked();
  // And the cleared pick survives a reload (the draft is saved).
  await page.reload();
  await expect(
    card(page, /Which payment provider/).getByRole('radio', { checked: true }),
  ).toHaveCount(0);
});
