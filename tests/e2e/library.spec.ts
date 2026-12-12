import { test, expect } from './fixtures';
import { readFileSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
test('Library saves a workspace, searches notes and restores text', async ({
  clipboardArchive: a,
}) => {
  const page = a.palette;
  await a.copy('sample original');
  await a.copy('another copy');
  await page.getByRole('tab', { name: 'Library' }).click();
  await page.getByText('sample original').click();
  await page.getByPlaceholder('Workspace').fill('Mars');
  await page.getByPlaceholder('Notes', { exact: true }).fill('red planet');
  await page.getByText('Save details').click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.getByLabel('Filter workspace').selectOption('Mars');
  await page.getByLabel('Library query').fill('PLANET');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.locator('.liblist strong')).toHaveText('sample original');
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect.poll(() => a.readClipboard()).toBe('sample original');
  await page.getByRole('button', { name: 'Timeline' }).click();
  await expect(page.locator('.liblist h4')).toHaveCount(1);
});
test('Library flattens a redaction and finds the source', async ({ clipboardArchive: a }) => {
  const page = a.palette;
  await a.copyImage(readFileSync('tests/fixtures/ocr/terminal.png'), { exe: 'SnippingTool.exe' });
  await page.getByRole('tab', { name: 'Library' }).click();
  await page.locator('.liblist strong').first().click();
  const canvas = page.locator('canvas');
  await expect(canvas).toHaveAttribute('width', '900');
  await page.getByText('Redact', { exact: true }).click();
  const rect = (await canvas.boundingBox())!;
  await page.mouse.move(rect.x + 10, rect.y + 10);
  await page.mouse.down();
  await page.mouse.move(rect.x + 80, rect.y + 45);
  await page.mouse.up();
  await page.getByText('Save copy', { exact: true }).click();
  await expect(page.locator('.liblist strong')).toHaveCount(2);
  await page.getByText('Similar images').click();
  await expect(page.locator('.liblist strong')).toHaveCount(1);
  await page.locator('.liblist strong').click();
  await page.getByRole('button', { name: /Compare with/ }).click();
  await expect(page.getByText(/[1-9]\d* changed pixels in pink/)).toBeVisible();
});

test('Timed pause skips capture and resumes from Library', async ({ clipboardArchive: a }) => {
  const page = a.palette;
  await page.getByRole('tab', { name: 'Library' }).click();
  await page.getByText('Privacy & archive').click();
  await page.getByPlaceholder('example.com, internal.test').fill('blocked.test');
  await page.getByText('Pause 15 min').click();
  await expect(page.getByText(/Paused until/)).toBeVisible();
  await a.copy('during pause');
  await page.evaluate(() =>
    (
      globalThis as unknown as {
        clipboardArchive: {
          settings: { update(p: { captureEnabled: boolean }): Promise<unknown> };
        };
      }
    ).clipboardArchive.settings.update({ captureEnabled: true }),
  );
  await expect(page.getByPlaceholder('example.com, internal.test')).toHaveValue('blocked.test');
  await page.getByText('Save rules and limits').click();
  await expect(page.getByText(/Saved. Removed/)).toBeVisible();
  await a.copy('excluded', { url: 'https://blocked.test/page' });
  await expect(page.getByText(/Paused until/)).toHaveCount(0);
  await a.copy('resumed');
  await page.getByText('Back to clips').click();
  await expect(page.locator('.liblist strong')).toHaveText('resumed');
});
test('Local Ollama ranks text across languages', async ({ clipboardArchive: a }) => {
  test.skip(!process.env.LIBRARY_TEST_OLLAMA);
  test.setTimeout(120000);
  const page = a.palette;
  await a.copy('PostgreSQL connection refused ECONNREFUSED');
  await a.copy('Chocolate cake recipe');
  await page.getByRole('tab', { name: 'Library' }).click();
  await page.getByLabel('Library query').fill('błąd połączenia z bazą');
  await page.getByRole('button', { name: 'Semantic' }).click();
  await expect(page.locator('.liblist strong').first()).toContainText('PostgreSQL', {
    timeout: 90000,
  });
});

test('Import, export, clear and restore an image and a text clip', async ({
  clipboardArchive: a,
}) => {
  test.setTimeout(90000);
  const page = a.palette;
  const root = await a.app.evaluate(({ app }) => app.getPath('userData'));
  const folder = join(root, 'import-fixture');
  mkdirSync(folder);
  copyFileSync('tests/fixtures/ocr/terminal.png', join(folder, 'sample.png'));
  async function pick(path: string) {
    await a.app.evaluate(({ dialog }, value) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [value] });
      dialog.showMessageBoxSync = () => 1;
    }, path);
  }
  await a.copy('fixture text');
  await page.getByRole('tab', { name: 'Library' }).click();
  await page.getByText('Privacy & archive').click();
  await pick(folder);
  await page.getByText('Import screenshot folder').click();
  await expect(page.getByText(/Added 1, skipped 0, failed 0/)).toBeVisible();
  await page.getByText('Export backup').click();
  await expect(page.getByText('Exported 2 clips.')).toBeVisible();
  const saved = readdirSync(folder).find((name) => name.startsWith('Clipboard-'));
  if (!saved) throw Error('Missing backup');
  await pick(join(folder, saved));
  await page.evaluate(() =>
    (
      globalThis as unknown as {
        clipboardArchive: { history: { clear(options: { keepPinned: boolean }): Promise<number> } };
      }
    ).clipboardArchive.history.clear({ keepPinned: false }),
  );
  await page.getByText('Restore backup').click();
  await expect(page.getByText(/Added 2, skipped 0, failed 0/)).toBeVisible();
  await page.getByText('Back to clips').click();
  await expect(page.locator('.liblist strong')).toHaveCount(2);
  await page.locator('.liblist strong').filter({ hasText: 'Image' }).click();
  await expect(page.locator('canvas')).toHaveAttribute('width', '900');
  await expect(page.getByLabel('OCR output')).toBeVisible({ timeout: 30000 });
});
