import { expect, test } from '@playwright/test';

test('the catalogue links to developer guides and back to key management', async ({page, context}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.getByRole('link', {name: 'AG-UI 客户端'}).click();
  await expect(page).toHaveURL(/\/docs#ag-ui$/);
  await expect(page.getByRole('heading', {name: 'AG-UI 客户端'})).toBeInViewport();

  await page.getByRole('link', {name: '准备与鉴权'}).click();
  const example = page.locator('#auth pre');
  await expect(example).toContainText(new URL(page.url()).origin);
  await page.getByRole('button', {name: '复制Shell · 验证身份'}).click();
  await expect(page.getByRole('button', {name: '复制Shell · 验证身份'})).toHaveText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await example.innerText());

  await page.getByRole('link', {name: 'API Keys', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'API Keys', exact: true})).toBeVisible();
  await page.getByRole('link', {name: '鉴权指南'}).click();
  await expect(page.getByRole('heading', {name: '准备与鉴权'})).toBeInViewport();
});

test('mobile deep links keep code scrolling inside the example', async ({page}) => {
  await page.setViewportSize({width: 360, height: 740});
  await page.emulateMedia({colorScheme: 'dark'});
  await page.goto('/docs/#sdk');
  await expect(page.getByRole('heading', {name: 'TypeScript SDK'})).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.getByRole('link', {name: '返回控制台'}).click();
  await expect(page.getByRole('heading', {name: '我的环境'})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});
