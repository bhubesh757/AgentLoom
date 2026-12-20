import { expect, type Page } from '@playwright/test';
export async function go(page: Page, path: string) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(`/#${path}`);
  return errors;
}
export async function fresh(page: Page) { await page.addInitScript(() => { if (!sessionStorage.getItem('al-init')) { localStorage.clear(); sessionStorage.setItem('al-init', '1'); } }); }
export const noErrors = (errors: string[]) => expect(errors, errors.join('\n')).toEqual([]);
