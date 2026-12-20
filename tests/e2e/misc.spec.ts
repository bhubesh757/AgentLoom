import { test, expect } from '@playwright/test';
import { TUTORIALS } from '../../src/content/tutorials';
import { go, fresh, noErrors } from './helpers';
for (const p of ['injection', 'pii', 'secret', 'toxic']) {
  test(`guardrail preset ${p} is caught`, async ({ page }) => {
    await fresh(page); await go(page, '/guardrails');
    await page.getByTestId(`preset-${p}`).click(); await page.getByTestId('guard-check').click();
    await expect(page.locator('[data-testid^="guard-row-"][data-passed="false"]').first()).toBeVisible();
  });
}
test('guardrail toggle persists', async ({ page }) => {
  await fresh(page); await go(page, '/guardrails');
  const t = page.getByTestId('policy-toggle-gr-topic'); await t.click(); await page.reload();
  await expect(page.getByTestId('policy-toggle-gr-topic')).toHaveAttribute('aria-checked', 'true');
});
for (const t of TUTORIALS) {
  test(`tutorial ${t.id} opens`, async ({ page }) => {
    await fresh(page); const errors = await go(page, '/learn');
    await page.getByTestId(`tutorial-${t.id}`).click(); await expect(page.getByTestId('tutorial-detail')).toContainText(t.title); noErrors(errors);
  });
}
test('learn level filter', async ({ page }) => { await fresh(page); await go(page, '/learn'); for (const l of ['beginner', 'intermediate', 'advanced', 'all']) await page.getByTestId(`level-${l}`).click(); });
test('save provider key masked and remove', async ({ page }) => {
  await fresh(page); await go(page, '/models');
  await page.getByTestId('key-openai').fill('sk-test-1234567890abcdef'); await page.getByTestId('key-save-openai').click();
  await expect(page.getByTestId('key-masked-openai')).toBeVisible(); await expect(page.getByText('sk-test-1234567890abcdef')).toHaveCount(0);
  await page.getByTestId('key-remove-openai').click(); await expect(page.getByTestId('key-masked-openai')).toHaveCount(0);
});
test('export workspace downloads JSON', async ({ page }) => {
  await fresh(page); await go(page, '/models');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-all').click()]);
  expect(dl.suggestedFilename()).toMatch(/\.json$/);
});
test('add MCP server validates URL', async ({ page }) => {
  await fresh(page); await go(page, '/mcp');
  await page.getByTestId('add-mcp-open').click(); await page.getByTestId('mcp-name').fill('Bad'); await page.getByTestId('mcp-url').fill('ftp://x'); await page.getByTestId('mcp-save').click();
  await expect(page.getByTestId('mcp-error')).toBeVisible();
  await page.getByTestId('mcp-url').fill('https://example.com/mcp'); await page.getByTestId('mcp-save').click();
  await expect(page.getByText('https://example.com/mcp')).toBeVisible();
  await expect(page.getByTestId('own-mcp')).toBeVisible();
});
test('create project from template and open demo', async ({ page }) => {
  await fresh(page); const errors = await go(page, '/projects');
  await page.getByTestId('from-template-incident-copilot').click(); await expect(page.getByTestId('problem-callout')).toBeVisible();
  await go(page, '/projects/proj-incident-copilot'); await expect(page.getByTestId('incident-hero')).toBeVisible(); await expect(page.getByTestId('arch-diagram')).toBeVisible();
  noErrors(errors);
});
