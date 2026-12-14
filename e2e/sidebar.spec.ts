/**
 * The project sidebar: every project on one page, switched without a reload,
 * ended ones still answerable, and the per-project Clear and Remove.
 */

import { startDemo } from '../scripts/demo-agent.js';
import { expect, type Page, test } from './test.js';

type Demo = Awaited<ReturnType<typeof startDemo>>;
let demo: Demo;

test.beforeEach(async () => {
  demo = await startDemo({ port: 0, open: false, scripted: false });
});
test.afterEach(async () => {
  await demo.close();
});

const card = (page: Page, title: RegExp) => page.getByRole('article', { name: title });
const projects = (page: Page) => page.getByRole('navigation', { name: 'Projects' });
const row = (page: Page, name: string) =>
  projects(page).getByRole('link', { name: new RegExp(`^${name}\\b`) });
const menuOf = (page: Page, name: string) =>
  projects(page).getByRole('button', { name: `More for ${name}` });
const open = async (page: Page, url = demo.newLaunchUrl()) => {
  await page.goto(url);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
};
const homelab = () =>
  demo.addFolder('homelab', [{ id: 'dns', kind: 'question', title: 'Which DNS resolver?' }]);

test('the sidebar lists both projects with their needs counts and the total', async ({ page }) => {
  await homelab();
  await open(page);
  await expect(projects(page)).toContainText('7 cards need you across 2 projects');
  await expect(row(page, 'shop-api')).toHaveAttribute('aria-current', 'page');
  await expect(row(page, 'homelab')).toBeVisible();
  await expect(projects(page).getByText('6 need you')).toBeAttached();
  await expect(page).toHaveTitle('(7) asyncPrompts');
});

test('clicking a project switches cards without a reload; Back returns, and the draft is kept', async ({
  page,
}) => {
  const other = await homelab();
  await open(page);
  await page.evaluate(() => {
    (window as unknown as { loaded: number }).loaded = 1;
  });
  const guest = card(page, /guest cart/);
  await guest.getByRole('textbox').first().fill('half-written thought');
  await page.waitForTimeout(600); // past the draft debounce

  await row(page, 'homelab').click();
  await expect(card(page, /DNS resolver/)).toBeVisible();
  await expect(card(page, /guest cart/)).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe(`#/p/${other.projectKey}`);

  await page.goBack();
  await expect(
    card(page, /guest cart/)
      .getByRole('textbox')
      .first(),
  ).toHaveValue('half-written thought');
  expect(new URL(page.url()).hash).toBe(`#/p/${demo.projectKey}`);
  await page.goForward();
  await expect(card(page, /DNS resolver/)).toBeVisible();
  // One page load the whole time.
  expect(await page.evaluate(() => (window as unknown as { loaded?: number }).loaded)).toBe(1);
});

test('an ended project after a hub restart is listed, dimmed, and answerable', async ({ page }) => {
  await demo.addFolder('billing', [
    { id: 'invoice-format', kind: 'question', title: 'PDF or HTML invoices?' },
  ]);
  await demo.restartHub();
  await open(page);
  await expect(row(page, 'billing')).toContainText('Session ended');
  await row(page, 'billing').click();
  const invoices = card(page, /invoices/);
  await invoices.getByRole('textbox').first().fill('PDF, please.');
  await invoices.getByRole('button', { name: 'Send answer' }).click();
  await expect(invoices.getByText('PDF, please.')).toBeVisible();
  await expect(
    invoices.getByText('Waiting: the session that asked is gone', { exact: true }),
  ).toBeVisible();
});

test('Clear resolved cards empties Resolved for that project only', async ({ page }) => {
  const other = await homelab();
  const resolve = (store: typeof demo.store | undefined, id: string) => {
    store?.postItems([{ id, kind: 'question', title: `Done ${id}?` }]);
    store?.resolve(id, 'agent', 'propose', {});
    store?.resolve(id, 'human', 'accept', {});
  };
  resolve(demo.store, 'done-here');
  resolve(other.store(), 'done-there');
  await open(page);
  await expect(page.getByRole('button', { name: /Resolved/ })).toContainText('1');

  await menuOf(page, 'shop-api').click();
  await page.getByRole('menuitem', { name: 'Clear resolved cards' }).click();
  await expect(page.getByRole('button', { name: /Resolved/ })).toContainText('0');
  expect(demo.store.get('done-here')).toBeUndefined();
  expect(other.store()?.get('done-there')).toBeDefined();
  // Nothing left to clear: the item says so, in words and with a "can't" cursor.
  await menuOf(page, 'shop-api').click();
  const clear = page.getByRole('menuitem', { name: /Clear resolved cards/ });
  await expect(clear).toHaveAttribute('aria-disabled', 'true');
  await expect(clear).toContainText('No resolved cards yet');
  await expect(clear).toHaveCSS('cursor', 'not-allowed');
});

test('usage from the status line: model and cost on the row, plan limits at the foot of the list', async ({
  page,
}) => {
  await open(page);
  const plan = projects(page).getByRole('region', { name: 'Plan usage' });
  await expect(plan).toHaveCount(0); // nothing reported yet: nothing shown
  const hour = 3_600_000;
  demo.usage({
    model: 'Opus 5.5',
    costUsd: 4.82,
    fiveHour: { usedPct: 82, resetsAt: Date.now() + 2 * hour },
    sevenDay: { usedPct: 31, resetsAt: Date.now() + 72 * hour },
  });
  await expect(row(page, 'shop-api')).toContainText('Opus 5.5 · $4.82');
  await expect(row(page, 'shop-api')).not.toContainText('context');
  await expect(plan).toContainText('5 hours');
  await expect(plan).toContainText('82%');
  await expect(plan).toContainText('7 days');
  await expect(plan).toContainText('31%');
  await expect(plan).toContainText('updated just now');
  // A plan: no dollar estimate.
  await expect(projects(page).getByRole('region', { name: 'Pay-per-use' })).toHaveCount(0);
});

test('only the projects scroll: plan usage stays in view', async ({ page }) => {
  for (const name of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']) {
    await demo.addFolder(name, [{ id: 'q', kind: 'question', title: 'Which one?' }]);
  }
  await page.setViewportSize({ width: 1200, height: 560 });
  await open(page);
  demo.usage({ fiveHour: { usedPct: 40, resetsAt: Date.now() + 3_600_000 } });
  const plan = projects(page).getByRole('region', { name: 'Plan usage' });
  await expect(plan).toBeInViewport();
  const list = page.locator('.sidebar__scroll');
  await list.hover();
  await page.mouse.wheel(0, 2000);
  await expect(row(page, 'a1')).not.toBeInViewport();
  await expect(plan).toBeInViewport();
});

test('pay-per-use (no plan limits reported) shows the cost estimate instead', async ({ page }) => {
  await open(page);
  demo.usage({ costUsd: 4.82 });
  const cost = projects(page).getByRole('region', { name: 'Pay-per-use' });
  await expect(cost).toContainText('$4.82');
  await expect(cost).toContainText('list-price estimate');
  await expect(projects(page).getByRole('region', { name: 'Plan usage' })).toHaveCount(0);
});

test('Rename… names the project; Esc cancels and a blank name goes back to the folder', async ({
  page,
}) => {
  await open(page);
  await menuOf(page, 'shop-api').click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const form = page.getByRole('form', { name: 'Rename shop-api' });
  const field = form.getByRole('textbox', { name: 'Name' });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('shop-api');
  await field.fill('Shop API');
  await field.press('Enter');
  await expect(form).toBeHidden();
  await expect(row(page, 'Shop API')).toBeVisible();

  await page.reload(); // saved by the hub, not the tab
  await expect(row(page, 'Shop API')).toBeVisible();

  await menuOf(page, 'Shop API').click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Never mind');
  await page.keyboard.press('Escape');
  await expect(menuOf(page, 'Shop API')).toBeFocused();
  await expect(row(page, 'Shop API')).toBeVisible();

  await menuOf(page, 'Shop API').click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(row(page, 'shop-api')).toBeVisible();
});

test('Remove project… waits for its sessions to end; then the tab moves to another project', async ({
  page,
}) => {
  const other = await homelab();
  await open(page, other.newLaunchUrl());
  await expect(card(page, /DNS resolver/)).toBeVisible();

  await menuOf(page, 'homelab').click();
  const remove = page.getByRole('menuitem', { name: /Remove project…/ });
  await expect(remove).toHaveAttribute('aria-disabled', 'true');
  await expect(remove).toContainText('Close its Claude sessions first');
  await expect(remove).toHaveCSS('cursor', 'not-allowed');
  await page.keyboard.press('Escape');

  other.detach();
  await expect(row(page, 'homelab')).toContainText('Session ended');
  await menuOf(page, 'homelab').click();
  await page.getByRole('menuitem', { name: 'Remove project…' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Remove homelab' });
  await expect(confirm).toContainText('Remove homelab? This deletes its 1 open card for good.');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(menuOf(page, 'homelab')).toBeFocused();
  await expect(row(page, 'homelab')).toBeVisible();

  await menuOf(page, 'homelab').click();
  await page.getByRole('menuitem', { name: 'Remove project…' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
  await expect(row(page, 'homelab')).toHaveCount(0);
  await expect(card(page, /guest cart/)).toBeVisible();
  expect(new URL(page.url()).hash).toBe(`#/p/${demo.projectKey}`);
});

test('a second tab on a removed project says so and keeps the sidebar', async ({
  page,
  context,
}) => {
  const other = await homelab();
  await open(page);
  const second = await context.newPage();
  await open(second, other.newLaunchUrl());
  await expect(card(second, /DNS resolver/)).toBeVisible();

  other.detach();
  await expect(row(page, 'homelab')).toContainText('Session ended');
  await menuOf(page, 'homelab').click();
  await page.getByRole('menuitem', { name: 'Remove project…' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();

  await expect(
    second.getByRole('status').filter({ hasText: 'isn’t in asyncPrompts any more' }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(row(second, 'homelab')).toHaveCount(0);
  await row(second, 'shop-api').click();
  await expect(card(second, /guest cart/)).toBeVisible();
});

test('at 700px wide the tabs layout shows instead of the rail', async ({ page }) => {
  await homelab();
  await page.setViewportSize({ width: 700, height: 900 });
  await open(page);
  await expect(page.locator('.sidebar')).toBeHidden();
  const tabs = page.getByRole('banner').getByRole('navigation', { name: 'Projects' });
  await expect(tabs).toBeVisible();
  await tabs.getByRole('link', { name: /homelab/ }).click();
  await expect(card(page, /DNS resolver/)).toBeVisible();
});

test('four tabs open: each still loads, and an answer still sends', async ({ page, context }) => {
  await homelab();
  const tabs = [page, await context.newPage(), await context.newPage(), await context.newPage()];
  for (const tab of tabs) await open(tab);
  const first = tabs[0] as Page;
  const guest = card(first, /guest cart/);
  await guest.getByRole('textbox').first().fill('Merge them.');
  await guest.getByRole('button', { name: 'Send answer' }).click();
  await expect(guest.getByText('Sent. Claude hasn’t seen it yet')).toBeVisible();
});

test('Remove project… can be confirmed from the keyboard', async ({ page }) => {
  const other = await homelab();
  await open(page);
  other.detach();
  await expect(row(page, 'homelab')).toContainText('Session ended');
  await menuOf(page, 'homelab').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Pin to top' })).toBeFocused();
  await page.keyboard.press('ArrowUp'); // wraps round to the last item
  await expect(page.getByRole('menuitem', { name: 'Remove project…' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('alertdialog').getByRole('button', { name: 'Remove' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(row(page, 'homelab')).toHaveCount(0);
});

test('a card blocked by a card that was cleared shows it settled, not waiting', async ({
  page,
}) => {
  const store = demo.store;
  store.postItems(
    [
      { id: 'base', kind: 'question', title: 'Base question?' },
      { id: 'next', kind: 'question', title: 'Next question?' },
    ],
    demo.sessionId,
  );
  const sent = store.humanReply('next', { text: 'go' }).item.thread.at(-1);
  store.setDelivery(new Set([sent?.id ?? '']), 'delivered'); // Claude has it
  store.setWork('next', { state: 'blocked', blockedBy: 'base' });
  store.resolve('base', 'agent', 'propose', {});
  store.resolve('base', 'human', 'accept', {});
  await open(page);
  const next = card(page, /Next question/);
  await expect(next).toContainText('is settled; waiting for Claude to carry on');
  await menuOf(page, 'shop-api').click();
  await page.getByRole('menuitem', { name: 'Clear resolved cards' }).click();
  await expect(page.getByRole('button', { name: /Resolved/ })).toContainText('0');
  await expect(next).toContainText('settled; waiting for Claude to carry on');
  await expect(next).not.toContainText('Waiting on another card');
});

test('a Remove confirmation never moves to another project', async ({ page }) => {
  const other = await homelab();
  await page.setViewportSize({ width: 700, height: 900 });
  await open(page);
  const tabs = page.getByRole('banner').getByRole('navigation', { name: 'Projects' });
  await tabs.getByRole('link', { name: /homelab/ }).click();
  await expect(card(page, /DNS resolver/)).toBeVisible();
  other.detach();
  await expect(tabs.getByRole('link', { name: /homelab/ })).toHaveAttribute(
    'title',
    /Session ended/,
  );
  await tabs.getByRole('button', { name: 'More for homelab' }).click();
  await page.getByRole('menuitem', { name: 'Remove project…' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Remove homelab' })).toBeVisible();
  await page.goBack(); // shop-api again
  await expect(card(page, /guest cart/)).toBeVisible();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('the project list collapses to a thin strip and comes back, remembered', async ({ page }) => {
  await homelab();
  await page.setViewportSize({ width: 1400, height: 900 });
  await open(page);
  const hide = page.getByRole('button', { name: 'Collapse project list' });
  await hide.click();
  await expect(projects(page)).toBeHidden();
  const show = page.getByRole('button', { name: 'Show project list' });
  await expect(show).toBeFocused();
  await page.reload();
  await expect(show).toBeVisible();
  await expect(projects(page)).toBeHidden();
  await show.click();
  await expect(row(page, 'homelab')).toBeVisible();
  await expect(hide).toBeFocused();
});

/** The rail's project names, top to bottom. */
const order = (page: Page) =>
  projects(page).locator('.sidebar .prow__name, .prow__name').allTextContents();

test('Pin to top puts a project in a Pinned group; Unpin returns it to the top of the others', async ({
  page,
}) => {
  await homelab();
  await open(page);
  await expect.poll(() => order(page)).toEqual(['homelab', 'shop-api']);
  await menuOf(page, 'shop-api').click();
  await page.getByRole('menuitem', { name: 'Pin to top' }).click();
  await expect(projects(page).getByRole('heading', { name: 'Pinned' })).toBeVisible();
  await expect(projects(page).getByRole('heading', { name: 'Others' })).toBeVisible();
  await expect.poll(() => order(page)).toEqual(['shop-api', 'homelab']);
  await expect(projects(page).getByRole('list', { name: 'Pinned projects' })).toContainText(
    'shop-api',
  );

  // Kept by the hub: a reload shows the same.
  await page.reload();
  await expect.poll(() => order(page)).toEqual(['shop-api', 'homelab']);

  await menuOf(page, 'shop-api').click();
  await page.getByRole('menuitem', { name: 'Unpin' }).click();
  await expect(projects(page).getByRole('heading', { name: 'Pinned' })).toHaveCount(0);
  await expect.poll(() => order(page)).toEqual(['shop-api', 'homelab']);
});

test('Move up / Move down and ⌥↑ / ⌥↓ reorder a group; the ends say why they can’t', async ({
  page,
}) => {
  await homelab();
  await demo.addFolder('notes', [{ id: 'n', kind: 'question', title: 'Keep the notes?' }]);
  await open(page);
  await expect.poll(() => order(page)).toEqual(['homelab', 'notes', 'shop-api']);

  await menuOf(page, 'homelab').click();
  await expect(page.getByRole('menuitem', { name: /Move up/ })).toContainText(
    'Already first in its group',
  );
  await page.getByRole('menuitem', { name: 'Move down' }).click();
  await expect.poll(() => order(page)).toEqual(['notes', 'homelab', 'shop-api']);

  await row(page, 'shop-api').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => order(page)).toEqual(['notes', 'shop-api', 'homelab']);
  await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(() => order(page)).toEqual(['notes', 'homelab', 'shop-api']);

  await page.reload();
  await expect.poll(() => order(page)).toEqual(['notes', 'homelab', 'shop-api']);
});

test('a project is dragged by its grip to a new place in its group', async ({ page }) => {
  await homelab();
  await demo.addFolder('notes', [{ id: 'n', kind: 'question', title: 'Keep the notes?' }]);
  await open(page);
  await expect.poll(() => order(page)).toEqual(['homelab', 'notes', 'shop-api']);
  const shop = projects(page).locator('li.prow', { hasText: 'shop-api' });
  const top = projects(page).locator('li.prow', { hasText: 'homelab' });
  await shop.hover();
  await shop.locator('.prow__grip').dragTo(top, { targetPosition: { x: 40, y: 4 } });
  await expect.poll(() => order(page)).toEqual(['shop-api', 'homelab', 'notes']);
});
