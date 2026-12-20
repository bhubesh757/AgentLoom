import { test, expect } from '@playwright/test';
import { TOOLS } from '../../src/lib/tools';
import { go, fresh } from './helpers';
test('tool catalog shows all tools and filters', async ({ page }) => {
  await fresh(page); await go(page, '/tools');
  await expect(page.locator('[data-testid^="tool-card-"]')).toHaveCount(TOOLS.length);
  await page.getByTestId('tool-search').fill('sha256'); await expect(page.getByTestId('tool-card-security-hash-sha256')).toBeVisible();
  await page.getByTestId('tool-search').fill('zzzzqqq'); await expect(page.locator('[data-testid^="tool-card-"]')).toHaveCount(0);
});
const withOutput = TOOLS.filter((t) => t.examples[0]);
for (const tool of withOutput) {
  test(`playground runs ${tool.id}`, async ({ page }) => {
    await fresh(page); await go(page, '/tools');
    await page.getByTestId('tool-search').fill(tool.id);
    await page.getByTestId(`tool-card-${tool.id}`).click();
    await expect(page.getByTestId('tool-modal')).toBeVisible();
    await page.getByTestId('tool-run').click();
    await expect(page.getByTestId('tool-output')).toHaveAttribute('data-ok', 'true');
  });
}
