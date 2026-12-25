import type { BrowserContext, Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures.ts';

const PASSWORD = 'correct horse battery';

// One story told in steps. Each step continues where the previous one ended.
test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
const problems: string[] = [];

test.beforeAll(async ({ browser, app }, info) => {
  const { viewport, isMobile, hasTouch, deviceScaleFactor } = info.project.use;
  context = await browser.newContext({ baseURL: app.url, viewport, isMobile, hasTouch, deviceScaleFactor });
  page = await context.newPage();
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    // Asking who is signed in answers 401 to a guest and browsers write that down.
    if (message.type() === 'error' && !/status of (401|409)/.test(message.text())) problems.push(message.text());
  });
});
test.afterAll(() => context.close());
test.afterEach(() => expect(problems.splice(0)).toEqual([]));

const look = async (name: string, info = test.info()) => {
  await page.screenshot({ path: path.join('test-results/screens', info.project.name, `${name}.png`), animations: 'disabled' });
  const extra = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(extra, `${name} fits the width of the screen`).toBeLessThanOrEqual(0);
};
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
/** A file or a folder in the file browser. The size and the date follow the name. */
const file = (name: string) => page.getByRole('main').getByRole('link', { name: new RegExp(`^${name.replaceAll('.', '\\.')}`) });
const dialog = () => page.getByRole('dialog');
const inDialog = (name: string) => dialog().getByRole('button', { name, exact: true });
const tab = (name: string) => page.getByRole('navigation', { name: 'Server' }).getByRole('link', { name, exact: true }).click();
const state = (name: string) => expect(page.getByRole('main').getByText(name, { exact: true }).first()).toBeVisible({ timeout: 20_000 });

test('the first admin signs up with the code from the log', async ({ app }) => {
  await page.goto('/');
  await page.getByLabel('Setup code').fill(app.setupCode.toLowerCase());
  await page.getByLabel('Your name').fill('Lucy');
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Password again').fill(PASSWORD);
  await look('setup');
  await button('Create account').click();
  await expect(page.getByText('No servers yet')).toBeVisible();
  await look('home-empty');
});

test('an existing folder becomes a server', async ({ app }) => {
  app.folder('plimbus', { motd: '\\u00a7bPlimbus \\u00a77just friends' });
  app.folder('atm-10');
  await page.goto('/new/import');
  await expect(page.getByText('atm-10')).toBeVisible();
  await look('new');
  await button('Import plimbus').click();
  await page.getByLabel('Name', { exact: true }).fill('Plimbus');
  await page.getByLabel('Address for players (optional)').fill('play.example.com');
  await look('import');
  await button('Import').click();
  await expect(page).toHaveURL(/\/servers\/plimbus/);
  await state('Stopped');

  await page.goto('/new/import?folder=atm-10');
  // The folder says the port of the first server, so another one is offered.
  await expect(page.getByLabel('Port', { exact: true })).toHaveValue(String(app.firstPort + 1));
  await button('Import').click();
  await expect(page).toHaveURL(/\/servers\/atm-10/);
});

test('a server starts and takes commands', async () => {
  await page.goto('/servers/plimbus');
  await button('Start').click();
  await state('Running');
  await expect(page.getByText(/Done \(/)).toBeVisible();
  await page.getByRole('textbox', { name: 'Command' }).fill('join Steve');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Steve joined the game')).toBeVisible();
  await expect(page.getByText('1/20 players').first()).toBeVisible();
  await look('console');
});

test('resources show this server’s storage, heap limit and player count', async () => {
  await tab('Resources');
  await expect(page.getByText('Java heap limit')).toBeVisible();
  await expect(page.getByText('1 / 20', { exact: true })).toBeVisible();
  await expect(page.getByText('Server files').locator('..')).toContainText(/\d+ (B|KB|MB)/);
  await look('resources');
});

test('players', async () => {
  await tab('Players');
  await expect(page.getByText('Steve').first()).toBeVisible();
  await look('players');
});

test('settings that need a restart say so', async () => {
  await tab('Settings');
  await page.getByLabel('Max players').fill('7');
  await page.getByLabel('Description').fill('§bPlimbus\nsecond line');
  await look('settings-general');
  await button('Save changes').click();
  await expect(page.getByText('Changes apply after a restart.')).toBeVisible();
  await look('settings-saved');
  await button('Restart now').click();
  await expect(page.getByText('Changes apply after a restart.')).toBeHidden({ timeout: 20_000 });
  await state('Running');
  for (const [file, heading] of [['performance', 'Performance'], ['network', 'Main port'], ['delete', 'Delete server']] as const) {
    await page.goto(`/servers/plimbus/settings/${file}`);
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await look(`settings-${file}`);
  }
});

test('files can be edited and a change is not lost by accident', async ({ app }) => {
  await page.goto('/servers/plimbus/settings/files');
  await expect(page).toHaveURL(/\/servers\/plimbus\/files$/);
  await look('files');
  await file('server.properties').click();
  const editor = page.getByRole('textbox', { name: 'Contents of server.properties' });
  await editor.click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('# my note\n');
  await look('editor');
  await page.getByRole('link', { name: 'Close', exact: true }).click();
  await expect(page.getByText('Close without saving?')).toBeVisible();
  await button('Cancel').click();
  await button('Save').click();
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  expect(readFileSync(path.join(app.serversDir, 'plimbus/server.properties'), 'utf8')).toMatch(/^# my note\n/);

  await editor.click();
  await page.keyboard.type('thrown away');
  await page.goBack();
  await inDialog('Throw changes away').click();
  await expect(editor).toBeHidden();
  await expect(file('server.properties')).toBeVisible();
});

test('files are created, packed, unpacked, moved and deleted', async ({ app }) => {
  const at = (...parts: string[]) => path.join(app.serversDir, 'plimbus', ...parts);
  const more = async (name: string, action: string) => {
    await button(`More for ${name}`).click();
    await button(action).click();
  };
  await button('New folder').click();
  await page.getByLabel('Name', { exact: true }).fill('notes');
  await inDialog('Create').click();
  await expect(page.getByText('This folder is empty.')).toBeVisible();
  await button('New file').click();
  await page.getByLabel('Name', { exact: true }).fill('list.json');
  await inDialog('Create').click();
  await page.getByRole('textbox', { name: 'Contents of list.json' }).click();
  await page.keyboard.type('{"a": oops');
  await expect(page.locator('.cm-lint-marker-error')).toBeVisible();
  await look('editor-json');
  await page.keyboard.press('Control+s');
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  await page.getByRole('link', { name: 'Close', exact: true }).click();

  await page.getByLabel('Files to upload').setInputFiles({ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
  await expect(file('hello.txt')).toBeVisible();
  await page.getByLabel('Select all').check();
  await look('files-selected');
  await button('ZIP').click();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('notes.zip');
  await inDialog('Pack').click();
  await button(/^notes\.zip/).click();
  await page.getByLabel('Folder name').fill('again');
  await look('unpack');
  await inDialog('Unpack').click();
  await file('again').click();
  await expect(file('hello.txt')).toBeVisible();
  expect(readFileSync(at('notes', 'again', 'hello.txt'), 'utf8')).toBe('hi');

  await button('More for hello.txt').click();
  await look('files-menu');
  await button('Rename').click();
  await page.getByLabel('Name', { exact: true }).fill('moved.txt');
  await inDialog('Rename').click();
  await more('moved.txt', 'Move');
  await dialog().getByRole('button', { name: 'plimbus', exact: true }).click();
  await look('files-move');
  await inDialog('Move here').click();
  await expect(file('moved.txt')).toBeHidden();
  expect(existsSync(at('moved.txt'))).toBe(true);

  await page.getByRole('navigation', { name: 'Folder' }).getByRole('link', { name: 'plimbus' }).click();
  await page.getByLabel('Select notes').check();
  await page.getByLabel('Select moved.txt').check();
  await page.getByRole('group', { name: 'With the selected' }).getByRole('button', { name: 'Delete' }).click();
  await inDialog('Delete').click();
  await expect(file('moved.txt')).toBeHidden();
  expect(existsSync(at('notes'))).toBe(false);
});

test('a restart at 0:05 with warnings', async () => {
  await tab('Schedules');
  await button('New schedule').click();
  await page.getByLabel('Time').fill('00:05');
  await look('schedule-dialog');
  await inDialog('Save').click();
  await expect(page.getByText(/warned 5 and 1 min before/)).toBeVisible();
  await look('schedules');
});

test('a backup of a running server and its restore', async () => {
  await tab('Backups');
  await expect(page.getByText('every day at 04:00')).toBeVisible();
  await button('Add a time').click();
  await page.getByLabel('Time').fill('16:00');
  await look('backup-time-dialog');
  await inDialog('Save').click();
  await expect(page.getByText('every day at 16:00')).toBeVisible();
  await button('Change limit').click();
  await dialog().getByLabel('Keep').selectOption('newest');
  await dialog().getByLabel('Number of backups').fill('5');
  await look('backup-limit-dialog');
  await inDialog('Save').click();
  await expect(page.getByText('the newest 5')).toBeVisible();

  await button('Back up now').click();
  await page.getByLabel('Note (optional)').fill('Before the party');
  await inDialog('Back up').click();
  await expect(page.getByText('Before the party')).toBeVisible({ timeout: 40_000 });
  await look('backups');
  await button(/^Restore the backup from/).first().click();
  await look('restore-dialog');
  await inDialog('Restore').click();
  await expect(page.getByText('Before a restore', { exact: true }).first()).toBeVisible({ timeout: 40_000 });
  await state('Running');
});

test('an operator sees only their server', async ({ browser, app }, info) => {
  await page.goto('/settings/users');
  await button('Invite a user').click();
  await dialog().getByLabel('Name').fill('Olga');
  await dialog().getByLabel('Plimbus').selectOption('operator');
  await look('user-dialog');
  await inDialog('Create invite link').click();
  const link = await page.getByLabel('Invite link', { exact: true }).inputValue();
  await look('invite-link');
  await inDialog('Close').last().click();
  await look('users');

  const { viewport, isMobile, hasTouch } = info.project.use;
  const other = await browser.newContext({ baseURL: app.url, viewport, isMobile, hasTouch });
  const guest = await other.newPage();
  await guest.goto(link);
  await guest.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await guest.getByLabel('Password again').fill(PASSWORD);
  await guest.screenshot({ path: path.join('test-results/screens', info.project.name, 'invite.png') });
  await guest.getByRole('button', { name: 'Save and sign in' }).click();
  await expect(guest.getByRole('main').getByText('Plimbus').first()).toBeVisible();
  await expect(guest.getByText('atm-10')).toHaveCount(0);
  await guest.goto('/servers/plimbus');
  await expect(guest.getByRole('navigation', { name: 'Server' }).getByRole('link')).toHaveText(['Console', 'Players', 'Resources']);
  await guest.getByRole('link', { name: 'Resources' }).click();
  await expect(guest.getByText('Server files', { exact: true })).toBeVisible();
  await guest.goto('/servers/atm-10');
  await expect(guest.getByRole('navigation', { name: 'Server' })).toHaveCount(0);
  await other.close();
});

test('the pages about the whole application', async () => {
  for (const [url, name] of [['/', 'home'], ['/settings/ports', 'ports'], ['/settings/addresses', 'addresses'], ['/settings/history', 'history'], ['/settings/app', 'application'], ['/account', 'account']] as const) {
    await page.goto(url);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    await look(name);
  }
});

test('a server stops, is deleted and comes back', async () => {
  await page.goto('/servers/plimbus');
  await button('Stop').click();
  await state('Stopped');
  await page.goto('/servers/plimbus/settings/delete');
  await button(/^Delete Plimbus/).click();
  await dialog().getByRole('textbox').fill('Plimbus');
  await inDialog('Delete server').click();
  await expect(page).not.toHaveURL(/plimbus/, { timeout: 40_000 });
  await look('after-delete');
  await page.goto('/new/import');
  await button(/^Restore Plimbus/).first().click();
  await inDialog('Restore folder').click();
  await expect(button('Import plimbus')).toBeVisible({ timeout: 40_000 });
  await look('deleted-restored');
});
