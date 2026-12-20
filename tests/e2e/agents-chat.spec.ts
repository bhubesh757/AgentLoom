import { test, expect } from '@playwright/test';
import { go, fresh, noErrors } from './helpers';
test('create agent from chat command and open it @mobile', async ({ page }) => {
  await fresh(page); const errors = await go(page, '/chat');
  await page.getByTestId('chat-input').fill('/create agent that parses server logs and finds errors'); await page.getByTestId('chat-send').click();
  await expect(page.getByTestId('created-agent-card')).toBeVisible({ timeout: 10000 });
  await page.getByTestId('open-in-editor').first().click(); await expect(page.getByTestId('page-agenteditor')).toBeVisible();
  noErrors(errors);
});
test('natural language create super agent creates sub agents', async ({ page }) => {
  await fresh(page); await go(page, '/chat');
  await page.getByTestId('chat-input').fill('create a super agent that coordinates customer refunds'); await page.keyboard.press('Enter');
  await expect(page.getByTestId('created-agent-card')).toBeVisible({ timeout: 10000 });
  await go(page, '/agents'); await page.getByTestId('tab-super').click();
  await expect(page.locator('[data-testid^="agent-card-"]').filter({ hasText: /refund/i }).first()).toBeVisible();
});
for (const cmd of ['/help', '/agents', '/tools log', 'What can you do?']) {
  test(`chat answers "${cmd}"`, async ({ page }) => {
    await fresh(page); const errors = await go(page, '/chat');
    await page.getByTestId('chat-input').fill(cmd); await page.getByTestId('chat-send').click();
    await expect(page.getByTestId('chat-msg-assistant').last()).toBeVisible({ timeout: 10000 }); noErrors(errors);
  });
}
test('chat /run flow with approval', async ({ page }) => {
  await fresh(page); await go(page, '/chat');
  await page.getByTestId('chat-input').fill('/run Incident Copilot'); await page.getByTestId('chat-send').click();
  const ap = page.getByTestId('chat-approve'); await ap.first().click({ timeout: 15000 });
  await expect(page.getByTestId('chat-msg-assistant').last()).toContainText(/step|ok|run/i, { timeout: 15000 });
});
test('new agent, edit, save, test run, delete', async ({ page }) => {
  await fresh(page); const errors = await go(page, '/agents');
  await page.getByTestId('new-agent').click(); await expect(page.getByTestId('page-agenteditor')).toBeVisible();
  await page.getByTestId('agent-name').fill('QA Bot'); await page.getByTestId('save-agent').click();
  await page.getByTestId('side-tab-test').click(); await page.getByTestId('agent-test-input').fill('Check: count words in this sentence please');
  await page.getByTestId('agent-test-run').click(); await expect(page.getByTestId('agent-test-result')).toBeVisible({ timeout: 10000 });
  await page.getByTestId('side-tab-json').click(); await page.getByTestId('side-tab-context').click(); await expect(page.getByTestId('context-tokens')).toBeVisible();
  await page.getByTestId('delete-agent').click(); await page.getByTestId('confirm-delete-agent').click();
  await expect(page.getByTestId('page-agents')).toBeVisible(); await expect(page.getByText('QA Bot')).toHaveCount(0);
  noErrors(errors);
});
test('agents tabs, search and hierarchy', async ({ page }) => {
  await fresh(page); await go(page, '/agents');
  for (const t of ['super', 'sub', 'solo', 'all']) await page.getByTestId(`tab-${t}`).click();
  await page.getByTestId('agent-search').fill('triage'); await expect(page.locator('[data-testid^="agent-card-"]').first()).toBeVisible();
  await expect(page.getByTestId('hierarchy')).toBeVisible();
});
test('import agent JSON', async ({ page }) => {
  await fresh(page); await go(page, '/agents');
  await page.getByTestId('import-agent').click(); await page.getByTestId('import-agent-text').fill(JSON.stringify({ name: 'Imported Helper', description: 'summarise text', tools: ['text-summarize'] }));
  await page.getByTestId('import-agent-submit').click(); await expect(page.getByText('Imported Helper').first()).toBeVisible();
});
