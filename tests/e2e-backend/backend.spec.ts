import { test, expect, type Page } from '@playwright/test';

// Runs the web app against the real stack (api + worker + toolgate + postgres + redis [+ ingress]).
// Each test uses its own tenant so runs never see each other's data.
const API = process.env.API_URL || 'http://localhost:18080';
const tenant = (name: string) => `e2e-${name}-${Date.now().toString(36)}`;

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  return errors;
}

async function signIn(page: Page, t: string, role = 'owner') {
  await page.goto('/#/');
  await expect(page.getByTestId('sign-in')).toBeVisible();
  await page.getByTestId('si-tenant').fill(t);
  await page.getByTestId('si-email').fill(`dev@${t}.test`);
  await page.getByTestId('si-role').selectOption(role);
  await page.getByTestId('si-submit').click();
  await expect(page.getByTestId('user-menu')).toContainText(`dev@${t}.test`);
  await expect(page.getByTestId('mode-badge').first()).toHaveAttribute('data-mode', 'connected');
}

/** A flow built in the editor: trigger -> Restart service (high-risk tool) -> output. Returns its server id. */
async function buildRiskyFlow(page: Page, name: string): Promise<string> {
  await page.goto('/#/flows');
  await page.getByTestId('new-flow').click();
  // the temp id is swapped for the server UUID once POST /v1/flows returns
  await expect(page).toHaveURL(/#\/flows\/[0-9a-f]{8}-[0-9a-f]{4}-/, { timeout: 15_000 });
  await expect(page.getByTestId('flow-canvas')).toBeVisible();
  await page.getByTestId('flow-name').fill(name);
  // drop the default trigger->output edge by deleting the output node, then add tool + output
  await page.locator('.react-flow__node-output').click();
  await page.getByTestId('delete-node').click();
  await page.getByTestId('palette-tool').click();
  await page.getByTestId('tool-search').fill('restart');
  await page.getByTestId('pick-tool-devops-restart-service').click();
  await page.getByTestId('palette-output').click();
  // spread the nodes so the handles do not overlap
  await drag(page, '.react-flow__node-tool', 380, 160);
  await drag(page, '.react-flow__node-output', 700, 160);
  await connect(page, '.react-flow__node-trigger', '.react-flow__node-tool');
  await connect(page, '.react-flow__node-tool', '.react-flow__node-output');
  await expect(page.locator('.react-flow__edge')).toHaveCount(2);
  await page.getByTestId('save-flow').click();
  await expect(page.getByTestId('save-state')).toHaveText('All changes saved');
  return page.url().split('/flows/')[1];
}

async function drag(page: Page, sel: string, x: number, y: number) {
  const box = (await page.locator(sel).first().boundingBox())!;
  const canvas = (await page.getByTestId('flow-canvas').boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(canvas.x + x, canvas.y + y, { steps: 8 });
  await page.mouse.up();
}

async function connect(page: Page, from: string, to: string) {
  const s = (await page.locator(`${from} .react-flow__handle.source`).first().boundingBox())!;
  const t = (await page.locator(`${to} .react-flow__handle.target`).first().boundingBox())!;
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.down();
  await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2, { steps: 10 });
  await page.mouse.up();
}

async function startRun(page: Page, input: string) {
  await page.getByTestId('run-flow').click();
  await expect(page.getByTestId('run-panel')).toContainText('runs on the server');
  await page.getByTestId('run-input').fill(input);
  await page.getByTestId('start-run').click();
}

test('dev sign-in, agent CRUD persists on the server', async ({ page }) => {
  const errors = watchErrors(page);
  const t = tenant('agents');
  await signIn(page, t);
  await page.goto('/#/agents');
  await page.getByTestId('new-agent').click();
  await expect(page).toHaveURL(/#\/agents\/[0-9a-f]{8}-[0-9a-f]{4}-/, { timeout: 15_000 });
  await page.getByTestId('agent-name').fill('Log triage bot');
  await page.getByTestId('save-agent').click();
  const id = page.url().split('/agents/')[1];
  // the server has it (read with the same session token)
  await expect.poll(async () => page.evaluate(async ([api, agentId]) => {
    const s = JSON.parse(sessionStorage.getItem('agentloom-session') || '{}');
    const r = await fetch(`${api}/v1/agents/${agentId}`, { headers: { Authorization: `Bearer ${s.token}` } });
    return r.ok ? (await r.json()).name : `HTTP ${r.status}`;
  }, [API, id] as const)).toBe('Log triage bot');
  // a reload loads agents from the API, not from localStorage
  await page.reload();
  await expect(page.getByTestId('agent-name')).toHaveValue('Log triage bot');
  // delete
  await page.getByTestId('delete-agent').click();
  await page.getByTestId('confirm-delete-agent').click();
  await expect(page).toHaveURL(/#\/agents$/);
  await page.reload();
  await expect(page.locator(`[data-testid="agent-card-${id}"]`)).toHaveCount(0);
  expect(errors, errors.join('\n')).toEqual([]);
});

test('chat creates an agent through POST /v1/agents/generate', async ({ page }) => {
  await signIn(page, tenant('chat'));
  await page.goto('/#/chat');
  await page.getByTestId('chat-input').fill('/create agent that summarises incident tickets');
  await page.getByTestId('chat-send').click();
  await expect(page.getByTestId('chat-msg-assistant').last()).toContainText(/AgentLoom server|offline generator/, { timeout: 20_000 });
  await expect(page.getByTestId('created-agent-card')).toBeVisible();
  await page.goto('/#/agents');
  await expect(page.locator('[data-testid^="agent-card-"]')).toHaveCount(1);
});

test('flow with a high-risk tool: publish, run, live steps, approve, succeeds', async ({ page }) => {
  const errors = watchErrors(page);
  await signIn(page, tenant('approve'));
  await buildRiskyFlow(page, 'Restart with approval');
  await startRun(page, '{"service":"checkout-api"}');
  // live over SSE: the trigger step shows while the run waits for the approval
  await expect(page.locator('[data-testid^="run-step-"]').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('approval-card')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('approval-detail')).toContainText('devops-restart-service');
  await expect(page.getByTestId('run-result')).toHaveCount(0);
  await page.getByTestId('approve').click();
  await expect(page.getByTestId('run-result')).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  await expect(page.getByTestId('run-result')).toContainText('restarted');
  await expect(page.locator('[data-testid^="run-step-"][data-status="ok"]')).toHaveCount(3);
  expect(errors, errors.join('\n')).toEqual([]);
});

test('rejecting the approval blocks the run', async ({ page }) => {
  await signIn(page, tenant('reject'));
  await buildRiskyFlow(page, 'Restart rejected');
  await startRun(page, 'restart please');
  await page.getByTestId('reject').click({ timeout: 20_000 });
  await expect(page.getByTestId('run-result')).toHaveAttribute('data-status', 'blocked', { timeout: 30_000 });
  await expect(page.locator('[data-testid^="run-step-"][data-status="blocked"]')).toHaveCount(1);
});

test('a viewer cannot approve: friendly 403 message', async ({ page, browser }) => {
  // owner builds and starts the run
  const t = tenant('viewer');
  await signIn(page, t);
  await buildRiskyFlow(page, 'Needs approver');
  await startRun(page, 'x');
  await expect(page.getByTestId('approval-card')).toBeVisible({ timeout: 20_000 });
  // a viewer in the same tenant sees the pending approval but may not decide it
  const ctx = await browser.newContext();
  const viewer = await ctx.newPage();
  const status = await viewer.evaluate(async ([api, tn]) => {
    const tok = await (await fetch(`${api}/v1/auth/dev-token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant_name: tn, email: `viewer@${tn}.test`, role: 'viewer' }) })).json();
    const h = { Authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' };
    const list = await (await fetch(`${api}/v1/approvals`, { headers: h })).json();
    const r = await fetch(`${api}/v1/approvals/${list.items[0].id}/decision`, { method: 'POST', headers: h, body: JSON.stringify({ decision: 'approve' }) });
    return r.status;
  }, [API, t] as const);
  expect(status).toBe(403);
  await ctx.close();
  await page.getByTestId('reject').click();
  await expect(page.getByTestId('run-result')).toHaveAttribute('data-status', 'blocked', { timeout: 30_000 });
});

test('tools come from toolgate and the MCP page creates an API key', async ({ page }) => {
  await signIn(page, tenant('mcp'));
  await page.goto('/#/tools');
  await expect(page.getByTestId('server-tool-devops-restart-service')).toBeVisible({ timeout: 15_000 });
  await page.goto('/#/mcp');
  await expect(page.getByTestId('mcp-endpoint')).toContainText('/mcp');
  await page.getByTestId('api-key-name').fill('e2e key');
  await page.getByTestId('api-key-create').click();
  await expect(page.getByTestId('api-key-created')).toContainText('al_');
  await expect(page.getByTestId('api-key-list')).toContainText('e2e key');
});

test('sign out returns to the sign-in screen and the token is gone', async ({ page }) => {
  await signIn(page, tenant('signout'));
  await page.getByTestId('sign-out').click();
  await expect(page.getByTestId('sign-in')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('agentloom-session'))).toBeNull();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => /session|token/i.test(k)))).toEqual([]);
});

test('offline demo mode still works with the same build', async ({ page }) => {
  const errors = watchErrors(page);
  await page.addInitScript(() => localStorage.setItem('agentloom-connection', JSON.stringify({ apiUrl: '', ingressUrl: '' })));
  await page.goto('/#/flows');
  await expect(page.getByTestId('mode-badge').first()).toHaveAttribute('data-mode', 'demo');
  await expect(page.getByTestId('sign-in')).toHaveCount(0);
  await page.locator('[data-testid^="flow-card-"]').first().click();
  await page.getByTestId('run-flow').click();
  await expect(page.getByTestId('run-panel')).toContainText('runs in your browser');
  await page.getByTestId('start-run').click();
  for (let i = 0; i < 8; i++) {
    const a = page.getByTestId('approve');
    if (await a.isVisible().catch(() => false)) await a.click();
    if (await page.getByTestId('run-result').isVisible().catch(() => false)) break;
    await page.waitForTimeout(400);
  }
  await expect(page.getByTestId('run-result')).toBeVisible({ timeout: 15_000 });
  expect(errors, errors.join('\n')).toEqual([]);
});
