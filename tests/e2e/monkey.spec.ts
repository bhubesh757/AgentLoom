import { test, expect } from '@playwright/test';
import { go, fresh, noErrors } from './helpers';
// Random-interaction ("monkey") tests: click safe controls at random and fail on any uncaught error.
const PAGES = ['/', '/agents', '/flows', '/projects', '/tools', '/mcp', '/guardrails', '/learn', '/chat'];
for (const path of PAGES) for (const seed of [1, 2, 3]) {
  test(`monkey ${path} seed ${seed}`, async ({ page }) => {
    test.setTimeout(90_000);
    await fresh(page); const errors = await go(page, path); await page.waitForTimeout(300);
    let s = seed * 9301;
    const rnd = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
    for (let i = 0; i < 18; i++) {
      if (!page.url().includes(`#${path}`) && path !== '/') await page.goto(`/#${path}`);
      const els = page.locator('main button:visible, main a[href^="#"]:visible, main [role="tab"]:visible');
      const n = await els.count(); if (!n) break;
      const el = els.nth(Math.floor(rnd() * n));
      const txt = ((await el.textContent({ timeout: 1000 }).catch(() => '')) ?? '').toLowerCase();
      if (/delete|reset|remove|clear|export|copy|download|test/.test(txt)) continue;
      await el.click({ timeout: 1000, trial: false }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(60);
    }
    noErrors(errors); await expect(page.locator('body')).toBeVisible();
  });
}
