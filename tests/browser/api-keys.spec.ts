import { test, expect } from '@playwright/test';

test('console API Keys dialog creates, verifies against /api/v1/whoami and revokes keys', async ({ page, request }) => {
  const { tenantId } = await (await request.get('/v1/me')).json() as { tenantId: string };
  const id = 'apikeys-ui-' + crypto.randomUUID().slice(0, 8);
  const envBase = `/v1/tenants/${tenantId}/environments`;
  expect((await request.post(envBase, { data: { id, name: id } })).status()).toBe(201);

  await page.goto('/');
  const card = page.locator('.home-card-frame').filter({ hasText: id });
  await card.getByRole('button', { name: 'API Keys', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: `API Keys · ${id}`, exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('当前环境尚未创建任何 API Key');

  await dialog.getByRole('button', { name: '仅 Sandbox', exact: true }).click();
  await dialog.getByLabel('名称', { exact: true }).fill('ci-worker');
  await dialog.getByRole('button', { name: '创建 API Key', exact: true }).click();

  const tokenInput = dialog.getByLabel('新建 API Key 明文', { exact: true });
  await expect(tokenInput).toBeVisible();
  const token = await tokenInput.inputValue();
  expect(token).toMatch(/^weft_sk_[a-f0-9]{16}_[a-f0-9]{48}$/);

  // Verify the newly minted key works directly against /api/v1/whoami.
  const whoamiRes = await request.get('/api/v1/whoami', {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(whoamiRes.status()).toBe(200);
  const whoami = await whoamiRes.json() as { environmentId: string; scopes: string[] };
  expect(whoami.environmentId).toBe(id);
  expect(whoami.scopes).toEqual(['sandboxes:read', 'sandboxes:write', 'sandboxes:exec', 'sandboxes:snapshot']);

  // Verify the key appears as active and can be revoked immediately.
  const item = dialog.locator('.apikeys-item').filter({ hasText: 'ci-worker' });
  await expect(item).toContainText('有效');
  await item.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(item).toContainText('已撤销');

  const afterRevoke = await request.get('/api/v1/whoami', {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(afterRevoke.status()).toBe(401);
});
