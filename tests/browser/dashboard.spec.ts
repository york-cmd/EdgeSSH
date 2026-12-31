import { test, expect, type Page } from '@playwright/test';

const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'publickey', initialCommand: 'tmux attach', termType: 'xterm-256color',
  encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`, system: null,
  location: { countryCode: 'JP', country: 'Japan', city: 'Tokyo', latitude: 35.68, longitude: 139.69 },
  hasCredential: true, updatedAt: Date.now(),
};

async function dashboardFixture(page: Page, hosts: Array<typeof host & Record<string, unknown>> = [host]) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    }
    if (path === '/api/hosts') return route.fulfill({ json: { hosts } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`地球旋转按钮循环并遵循系统偏好：${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await dashboardFixture(page);
    const button = page.locator('#pause-globe');
    const canvas = page.locator('#host-globe canvas');
    await expect(canvas).toBeVisible();
    await button.scrollIntoViewIfNeeded();
    const snapshot = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());
    const checkMotion = async (moving: boolean) => {
      const before = await snapshot();
      if (moving) {
        await expect.poll(async () => (await snapshot()) !== before).toBe(true);
      } else {
        // 跨多帧比较，防止暂停后调度器又启动旋转。
        await page.waitForTimeout(250);
        expect(await snapshot()).toBe(before);
      }
    };
    await expect(button).toHaveText('暂停旋转');
    await checkMotion(reducedMotion === 'no-preference');
    await button.click();
    await expect(button).toHaveText('继续旋转');
    await checkMotion(false);
    await button.click();
    await expect(button).toHaveText('强制旋转');
    await checkMotion(reducedMotion === 'no-preference');
    await button.click();
    await expect(button).toHaveText('暂停旋转');
    await canvas.hover();
    await checkMotion(true);
    const marker = page.locator('.globe-marker');
    await marker.focus();
    await checkMotion(false);
    await expect(marker).toBeFocused();
    await button.focus();
    await checkMotion(true);
    await button.click();
    await expect(button).toHaveText('继续旋转');
    await checkMotion(false);
  });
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

const DAY = 24 * 60 * 60 * 1000;
const names = (page: Page) => page.locator('#host-list .host-row .host-title strong').allTextContents();

test('快捷视图：收藏、最近、常用按各自的口径筛选并排序', async ({ page }) => {
  const now = Date.now();
  await dashboardFixture(page, [
    { ...host, id: 'a', name: 'Alpha', group: '生产环境', lastConnectedAt: now - 2 * DAY, connectLog: [now - 2 * DAY] },
    { ...host, id: 'b', name: 'Bravo', group: '生产环境', favorite: true, lastConnectedAt: null, connectLog: [] },
    { ...host, id: 'c', name: 'Charlie', group: '边缘节点', favorite: true, lastConnectedAt: now - 40 * DAY, connectLog: [now - 40 * DAY, now - 41 * DAY] },
    { ...host, id: 'd', name: 'Delta', group: '边缘节点', lastConnectedAt: now - 3600_000, connectLog: [now - 3600_000, now - 7200_000, now - 3 * DAY] },
  ]);
  const views = page.getByRole('group', { name: '快捷视图' });
  await expect(views.getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#host-list .host-group-heading')).toHaveCount(2);

  await views.getByRole('button', { name: '收藏', exact: true }).click();
  expect(await names(page)).toEqual(['Bravo', 'Charlie']);
  await expect(page.locator('#host-list .host-group-heading')).toHaveCount(0);
  await expect(views.getByRole('button', { name: '生产环境' })).toHaveCount(0);

  await views.getByRole('button', { name: '最近', exact: true }).click();
  expect(await names(page)).toEqual(['Delta', 'Alpha']);

  await views.getByRole('button', { name: '常用', exact: true }).click();
  expect(await names(page)).toEqual(['Delta']);

  await views.getByRole('button', { name: '全部', exact: true }).click();
  expect((await names(page)).sort()).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);
});

test('快捷视图没有数据时给出对应空状态，搜索不到时提示没有匹配', async ({ page }) => {
  await dashboardFixture(page);
  const views = page.getByRole('group', { name: '快捷视图' });
  await views.getByRole('button', { name: '收藏', exact: true }).click();
  await expect(page.locator('#host-list')).toContainText('还没有收藏的主机');
  await views.getByRole('button', { name: '常用', exact: true }).click();
  await expect(page.locator('#host-list')).toContainText('最近 10 天没有连接 2 次以上的主机');
  await views.getByRole('button', { name: '全部', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索主机' }).fill('no-such-thing');
  await expect(page.locator('#host-list')).toContainText('没有匹配的主机');
});

test('星标切换收藏并保存；备注显示在卡片上且能被搜索', async ({ page }) => {
  let current = { ...host, note: '网关前置，改配置前先备份' };
  const metas: Array<{ favorite?: boolean; note?: string | null }> = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'github' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [current] } });
    if (path === '/api/hosts/alpha/meta') {
      const body = route.request().postDataJSON() as { favorite?: boolean; note?: string | null };
      metas.push(body); current = { ...current, ...body };
      return route.fulfill({ json: { host: current } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  const card = page.locator('#host-list .host-row').first();
  await expect(card.locator('.host-note')).toHaveText('网关前置，改配置前先备份');
  const star = card.getByRole('button', { name: '收藏 Tokyo production' });
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await star.click();
  await expect.poll(() => metas).toEqual([{ favorite: true }]);
  await expect(card.getByRole('button', { name: '取消收藏 Tokyo production' })).toHaveAttribute('aria-pressed', 'true');
  // 点卡片上的「编辑」能改备注，编辑框里回填了现有备注。
  await card.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await expect(page.getByRole('dialog', { name: '编辑主机' }).locator('textarea[name="note"]')).toHaveValue('网关前置，改配置前先备份');
  const search = page.getByRole('searchbox', { name: '搜索主机' });
  await search.fill('备份');
  await expect(page.locator('#host-list .host-row')).toHaveCount(1);
});

test('点击连接时先上报一次连接记录', async ({ page }) => {
  const touches: string[] = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'github' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [host] } });
    if (path.endsWith('/touch')) {
      touches.push(path);
      const now = Date.now();
      return route.fulfill({ json: { host: { ...host, lastConnectedAt: now, connectLog: [now] } } });
    }
    return route.fulfill({ json: {} });
  });
  // 只在测试浏览器内模拟 SSH 通道：连接会失败，但上报发生在连接之前。
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'error', event: 'connection_failed', message: 'test only' })));
  });
  await page.goto('/');
  await page.locator('#host-list .host-row').first().getByRole('button', { name: '连接', exact: true }).click();
  await expect.poll(() => touches).toEqual(['/api/hosts/alpha/touch']);
});

test('未选首页配色时沿用浅色终端偏好，手动选择后独立记忆', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('workers-webssh.theme', 'light'));
  await dashboardFixture(page);
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-dashboard-palette', 'white');
  await page.locator('#dashboard-theme').click();
  await page.getByRole('menuitemradio', { name: '薄荷黑' }).click();
  await page.reload();
  await expect(body).toHaveAttribute('data-dashboard-palette', 'mint');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('首页配色按钮弹出色标菜单，支持手动切换、键盘操作与刷新持久化', async ({ page }) => {
  await dashboardFixture(page);
  const toggle = page.getByRole('button', { name: '切换首页配色' });
  const menu = page.getByRole('menu', { name: '选择首页配色' });
  const canvas = page.locator('#host-globe canvas');
  const terminalTheme = await page.locator('html').getAttribute('data-theme');
  const background = () => page.locator('#dashboard').evaluate(el => getComputedStyle(el).backgroundColor);
  const globe = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());

  await expect(toggle).toHaveText('');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeHidden();
  await expect(canvas).toBeVisible();
  expect(await background()).toBe('rgb(8, 11, 16)');

  // 弹出菜单展示全部 4 套配色与双色圆点标识，且不造成视口横向溢出。
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitemradio')).toHaveCount(4);
  await expect(menu.getByRole('menuitemradio', { name: '薄荷黑' })).toHaveAttribute('aria-checked', 'true');
  const swatches = await menu.locator('.palette-swatch').evaluateAll(nodes =>
    nodes.map(node => getComputedStyle(node).backgroundImage));
  expect(swatches.every(image => image.includes('linear-gradient'))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // 点击菜单外部收起且不改变当前配色。
  await page.locator('#hosts-heading').click();
  await expect(menu).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(await background()).toBe('rgb(8, 11, 16)');

  // 暂停地球后手动切换到炭黑橙，地球颜色同步更新且仍保持暂停。
  await page.locator('#pause-globe').click();
  const before = await globe();
  await toggle.click();
  await menu.getByRole('menuitemradio', { name: '炭黑橙' }).click();
  await expect(menu).toBeHidden();
  expect(await background()).toBe('rgb(16, 16, 17)');
  expect(await globe()).not.toBe(before);
  await expect(page.locator('#pause-globe')).toHaveAttribute('aria-pressed', 'true');

  // 直接跳选深海蓝并刷新，确认选中态与配色持久保留。
  await toggle.click();
  await menu.getByRole('menuitemradio', { name: '深海蓝' }).click();
  await page.reload();
  await expect(toggle).toBeVisible();
  expect(await background()).toBe('rgb(9, 15, 30)');

  // 键盘打开并按方向键切换到浅白橙，再按 Escape 验证关闭回焦。
  await toggle.focus();
  await page.keyboard.press('ArrowDown');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: '深海蓝' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitemradio', { name: '浅白橙' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  expect(await background()).toBe('rgb(250, 251, 253)');

  await toggle.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(toggle).toBeFocused();

  // 直接切回薄荷黑，终端自身明暗主题不受影响。
  await toggle.click();
  await menu.getByRole('menuitemradio', { name: '薄荷黑' }).click();
  expect(await background()).toBe('rgb(8, 11, 16)');
  expect(await page.locator('html').getAttribute('data-theme')).toBe(terminalTheme);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const [palette, background, surface] of [
  ['white', 'rgb(250, 251, 253)', 'rgb(255, 255, 255)'],
  ['mint', 'rgb(8, 11, 16)', 'rgb(17, 24, 32)'],
  ['orange', 'rgb(16, 16, 17)', 'rgb(25, 25, 27)'],
  ['blue', 'rgb(9, 15, 30)', 'rgb(17, 28, 49)'],
]) {
  test(`管理页和弹窗沿用总览配色，终端保持独立：${palette}`, async ({ page }) => {
    const scheme = palette === 'white' ? 'light' : 'dark';
    const terminal = scheme === 'light' ? 'dark' : 'light';
    await page.addInitScript(({ palette, terminal }) => {
      localStorage.setItem('workers-webssh.dashboardPalette', palette);
      localStorage.setItem('workers-webssh.theme', terminal);
    }, { palette, terminal });
    await dashboardFixture(page);
    const dashboard = page.locator('#dashboard');
    const toggle = page.locator('#dashboard-theme');
    await expect(dashboard).toHaveCSS('background-color', background);

    for (const [view, panel, create] of [
      ['files', '.files-browser'],
      ['snippets', '.snippet-page .snippet-search', '.snippet-page [data-new]'],
      ['keychain', '.keychain-toolbar input', '.keychain-page [data-new]'],
      ['forward', '.forward-empty', '[data-new-rule]'],
      ['agent-cli', '.agent-cli-command'],
    ]) {
      await page.locator(`#rail-${view}`).click();
      await expect(page.locator('body')).toHaveAttribute('data-view', view);
      await expect(dashboard).toHaveCSS('background-color', background);
      await expect(toggle).toBeVisible();
      const card = page.locator(panel).first();
      await expect(card).toBeVisible();
      await expect(card).toHaveCSS('background-color', surface);
      await expect(card).toHaveCSS('color-scheme', scheme);
      if (view === 'forward') {
        const track = page.locator('.forward-switch');
        const line = await track.evaluate(el => getComputedStyle(el).borderTopColor);
        await expect(track).toHaveCSS('background-color', line);
      }
      if (create) {
        await page.locator(create).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toHaveCSS('color-scheme', scheme);
        await expect(dialog).toHaveCSS('background-color', view === 'snippets' ? background : surface);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
      }
    }

    await toggle.click();
    await page.getByRole('menuitemradio', { name: palette === 'mint' ? '炭黑橙' : '薄荷黑' }).click();
    await expect(dashboard).not.toHaveCSS('background-color', background);
    await page.locator('#quick-connect').click();
    await expect(page.locator('#connection-panel')).toHaveClass(/\bopen\b/);
    await expect(page.locator('html')).toHaveAttribute('data-theme', terminal);
    await expect(page.locator('#terminal-card')).toHaveCSS('background-color',
      terminal === 'light' ? 'rgb(255, 255, 255)' : 'rgb(8, 13, 18)');
  });
}
