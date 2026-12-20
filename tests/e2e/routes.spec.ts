import { test, expect } from '@playwright/test';
import { go, fresh, noErrors } from './helpers';
const ROUTES: [string, string][] = [['/', 'page-home'], ['/chat', 'page-chat'], ['/agents', 'page-agents'], ['/flows', 'page-flows'], ['/projects', 'page-projects'], ['/projects/proj-incident-copilot', 'page-projects'], ['/tools', 'page-tools'], ['/mcp', 'page-mcp'], ['/guardrails', 'page-guardrails'], ['/models', 'page-models'], ['/learn', 'page-learn']];
for (const [path, id] of ROUTES) {
  test(`route ${path} renders without errors @mobile`, async ({ page }) => {
    await fresh(page); const errors = await go(page, path);
    await expect(page.getByTestId(id)).toBeVisible();
    await page.waitForTimeout(300); noErrors(errors);
  });
}
test('unknown route shows 404', async ({ page }) => { await go(page, '/nope'); await expect(page.getByText('404')).toBeVisible(); });
test('sidebar navigation works', async ({ page }) => {
  await fresh(page); const errors = await go(page, '/');
  for (const n of ['chat', 'agents', 'flows', 'projects', 'tools', 'mcp', 'guardrails', 'models', 'learn', 'overview']) { await page.getByTestId(`nav-${n}`).click(); await page.waitForTimeout(150); }
  await expect(page.getByTestId('page-home')).toBeVisible(); noErrors(errors);
});
