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

  await dialog.getByRole('button', { name: '打开全局 API 管理 →', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'API Keys', exact: true })).toBeVisible();

  // Create a unified "*" key from the global API Keys center and use it to create an environment via API.
  await page.getByRole('button', { name: '创建 API Key', exact: true }).click();
  const createModal = page.getByRole('dialog', { name: '创建 API Key', exact: true });
  await expect(createModal).toBeVisible();
  await createModal.getByRole('button', { name: '全环境全权限 (*)', exact: true }).click();
  await createModal.getByLabel('名称', { exact: true }).fill('global-admin');
  await createModal.getByRole('button', { name: '创建 API Key', exact: true }).click();

  const globalToken = await page.getByLabel('新建 API Key 明文', { exact: true }).inputValue();
  expect(globalToken).toMatch(/^weft_sk_[a-f0-9]{16}_[a-f0-9]{48}$/);

  // Built-in connectivity check reports OK with the newly created token.
  await page.getByRole('button', { name: '检测 /api/v1/* 连通性', exact: true }).click();
  await expect(page.locator('.apikeys-check-result')).toContainText('连通正常（HTTP 200）');

  // Use the unified "*" key to create a new environment via /api/v1/environments.
  const newEnvId = 'api-env-' + crypto.randomUUID().slice(0, 8);
  const createEnvRes = await request.post('/api/v1/environments', {
    headers: { authorization: `Bearer ${globalToken}` },
    data: { id: newEnvId, name: 'Created By Key' },
  });
  expect(createEnvRes.status()).toBe(201);

  // Rotate the global key and revoke the replaced old key in one click.
  const globalItem = page.locator('.apikeys-item').filter({ hasText: 'global-admin' }).first();
  await globalItem.getByRole('button', { name: '轮换', exact: true }).click();
  await expect(page.getByRole('button', { name: '立即撤销旧密钥', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '立即撤销旧密钥', exact: true }).click();
  const oldKeyRes = await request.get('/api/v1/whoami', {
    headers: { authorization: `Bearer ${globalToken}` },
  });
  expect(oldKeyRes.status()).toBe(401);
});
