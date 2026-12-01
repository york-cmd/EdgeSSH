import { test, expect, type Page } from '@playwright/test';

const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'publickey', initialCommand: 'tmux attach', termType: 'xterm-256color',
  encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`, location: null, system: null,
  hasCredential: true, updatedAt: Date.now(),
};

async function dashboardFixture(page: Page) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    }
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [host] } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
}

test('侧栏仅保留总览主机入口，切换后仍可搜索和添加主机', async ({ page }) => {
  await dashboardFixture(page);

  const navigation = page.getByRole('navigation', { name: '主导航' });
  const overview = navigation.getByRole('button', { name: '总览', exact: true });
  await expect(overview).toHaveCount(1);
  await expect(navigation.getByRole('button', { name: '主机', exact: true })).toHaveCount(0);
  await expect(page.locator('#rail-hosts')).toHaveCount(0);
  await expect(overview).toHaveAttribute('aria-current', 'page');

  await navigation.getByRole('button', { name: '文件管理', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-view', 'files');
  await overview.click();
  await expect(page.locator('body')).toHaveAttribute('data-view', 'dashboard');
  await expect(overview).toHaveAttribute('aria-current', 'page');
  await expect(navigation.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(page.locator('#host-list')).toContainText(host.name);

  const search = page.getByRole('searchbox', { name: '搜索主机' });
  await search.fill('no-matching-host');
  await expect(page.locator('#host-list')).toContainText('没有匹配的主机');
  await search.fill('Tokyo');
  await expect(page.locator('#host-list')).toContainText(host.name);
  await page.getByRole('button', { name: '＋ 添加主机', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '添加主机' })).toBeVisible();
});

test('主机列表编辑打开正确弹窗并回填资料', async ({ page }) => {
  await dashboardFixture(page);

  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();

  const editor = page.getByRole('dialog', { name: '编辑主机' });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('名称')).toHaveValue(host.name);
  await expect(editor.getByLabel('主机地址')).toHaveValue(host.host);
  await expect(editor.getByLabel('SSH 用户名')).toHaveValue(host.username);
  await expect(editor.getByLabel('端口')).toHaveValue(String(host.port));
  await expect(editor.locator('select[name="authMethod"]')).toHaveValue(host.authMethod);
  await expect(editor.locator('textarea[name="privateKey"]')).toHaveValue('');
  await expect(page.locator('dialog[aria-labelledby="forward-key-heading"]')).not.toHaveAttribute('open', '');

  await editor.getByRole('button', { name: '取消' }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await expect(editor).toBeVisible();
});

const stats = { cpuCores: 4, memTotalBytes: 8269606912, diskTotalBytes: 85899345920, diskFreeBytes: 40802189312, latencyMs: 82, connectMs: 415, checkedAt: Date.now() };

// 只在测试浏览器内模拟 /api/hosts/:id/stats，不访问真实主机。
async function statsFixture(page: Page, options: { hosts?: Array<typeof host & { stats?: typeof stats | null }>; gate?: Promise<void>; onProbe?: (id: string) => Partial<typeof stats> } = {}) {
  let current = options.hosts ?? [{ ...host, stats }];
  const probes: string[] = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'github' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: current } });
    const match = /^\/api\/hosts\/([^/]+)\/stats$/.exec(path);
    if (match) {
      probes.push(match[1]);
      if (options.gate) await options.gate;
      current = current.map((item) => item.id === match[1] ? { ...item, stats: { ...stats, ...options.onProbe?.(match[1]) } } : item);
      return route.fulfill({ json: { host: current.find((item) => item.id === match[1]) } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  return { probes };
}

test('主机卡片展示延迟、核数、内存与根分区用量，刷新后更新', async ({ page }) => {
  const { probes } = await statsFixture(page, { onProbe: () => ({ latencyMs: 260, diskFreeBytes: 10 * 1024 ** 3 }) });
  const card = page.locator('#host-list .host-row').first();
  await expect(card.locator('.host-stat[data-kind="latency"]')).toHaveText('延迟 82 ms');
  await expect(card.locator('.host-stat[data-kind="cpu"]')).toHaveText('4 核');
  await expect(card.locator('.host-stat[data-kind="memory"]')).toHaveText('7.7 GB 内存');
  await expect(card.locator('.host-stat[data-kind="disk"]')).toContainText('磁盘可用 38.0 GB / 80.0 GB');
  await expect(card.locator('.host-disk-meter > span')).toHaveAttribute('style', /width: 53%/);

  await card.getByRole('button', { name: '刷新 Tokyo production 的延迟与配置' }).click();
  await expect(card.locator('.host-stat[data-kind="latency"]')).toHaveText('延迟 260 ms');
  await expect(card.locator('.host-stat[data-kind="disk"]')).toContainText('磁盘可用 10.0 GB / 80.0 GB');
  expect(probes).toEqual(['alpha']);
});

test('尚未采集的主机显示占位文字，探测期间显示进行中并禁用按钮', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { probes } = await statsFixture(page, { hosts: [{ ...host, stats: null }], gate });
  const card = page.locator('#host-list .host-row').first();
  await expect(card.locator('.host-stat.is-empty')).toHaveText('尚未测量延迟与配置');

  await card.getByRole('button', { name: '刷新 Tokyo production 的延迟与配置' }).click();
  await expect(card.locator('.host-stat.is-loading')).toHaveText('正在测量延迟并采集配置…');
  await expect(card.getByRole('button', { name: '刷新 Tokyo production 的延迟与配置' })).toBeDisabled();
  expect(probes).toEqual(['alpha']);

  release();
  await expect(card.locator('.host-stat[data-kind="latency"]')).toHaveText('延迟 82 ms');
});

test('采集失败的原因显示在卡片上，列表底部的按钮会逐台刷新', async ({ page }) => {
  const failed = { ...host, id: 'beta', name: 'Singapore backup', host: '192.0.2.20', stats: { ...stats, latencyMs: null, cpuCores: null, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: null, error: '无法连接：TCP connection timed out' } };
  const { probes } = await statsFixture(page, { hosts: [{ ...host, stats }, failed], onProbe: () => ({ latencyMs: 120 }) });
  const rows = page.locator('#host-list .host-row');
  await expect(rows.nth(1).locator('.host-stat[data-tone="error"]')).toHaveText('无法连接：TCP connection timed out');

  const refreshAll = page.getByRole('button', { name: '刷新延迟与配置 ↻' });
  await refreshAll.click();
  await expect(rows.nth(1).locator('.host-stat[data-kind="latency"]')).toHaveText('延迟 120 ms');
  await expect(rows.nth(1).locator('.host-stat[data-tone="error"]')).toHaveCount(0);
  await expect(refreshAll).toBeEnabled();
  expect(probes.sort()).toEqual(['alpha', 'beta']);
});
