import { test, expect, type Page } from '@playwright/test';

const fingerprint = `SHA256:${'A'.repeat(43)}`;
const host = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, host: '192.0.2.10', port: 22, username: 'deploy', group: '生产环境', authMethod: 'password', initialCommand: '',
  termType: 'xterm-256color', encoding: 'utf-8', fingerprint, location: null, system: null, hasCredential: true, updatedAt: 1,
  ...extra,
});
const keys = [
  { id: 'k1', name: 'Deploy key', publicKey: 'ssh-ed25519 AAAA', fingerprint, updatedAt: 1 },
];

// 只在测试浏览器内模拟 /api/hosts/:id/key-login，不访问真实主机。
async function fixture(page: Page, options: { hosts?: ReturnType<typeof host>[]; reply?: 'switched' | 'switched-no-password' | 'failed' } = {}) {
  let hosts = options.hosts ?? [host('alpha', 'Tokyo production')];
  const calls: Array<{ path: string; body: unknown }> = [];
  const keychainLoads: string[] = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'github' } });
    if (path === '/api/keychain' && method === 'GET') { keychainLoads.push(path); return route.fulfill({ json: { keys } }); }
    if (path === '/api/hosts' && method === 'GET') return route.fulfill({ json: { hosts } });
    const match = /^\/api\/hosts\/([^/]+)\/key-login$/.exec(path);
    if (match) {
      const body = route.request().postDataJSON() as { keychainId?: string; disablePasswordLogin: boolean };
      calls.push({ path, body });
      const current = hosts.find((item) => item.id === match[1])!;
      if (options.reply === 'failed') {
        return route.fulfill({ json: { switched: false, passwordLoginDisabled: false, host: current, steps: [{ step: 'create-key', ok: true }, { step: 'deploy', ok: true }, { step: 'verify-key', ok: false }], error: '公钥已部署，但用新密钥登录失败：连接或认证失败：SSH authentication failed。主机记录未改动。' } });
      }
      const disable = body.disablePasswordLogin === true;
      const updated = { ...current, authMethod: 'publickey', keychainId: body.keychainId ?? 'k-new', ...(disable ? { passwordLoginDisabledAt: Date.now() } : {}) };
      hosts = hosts.map((item) => item.id === current.id ? updated : item);
      return route.fulfill({ json: { switched: true, passwordLoginDisabled: disable, host: updated, key: { id: body.keychainId ?? 'k-new', name: 'Tokyo production', publicKey: 'ssh-ed25519 AAAA' }, steps: [{ step: 'create-key', ok: true }, { step: 'deploy', ok: true }, { step: 'verify-key', ok: true }, { step: 'switch', ok: true }] } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  return { calls, keychainLoads };
}

const editor = (page: Page) => page.getByRole('dialog', { name: '编辑主机', exact: true });
const keyDialog = (page: Page) => page.getByRole('dialog', { name: '切换为密钥登录' });

test('编辑保存了密码的主机时有「切换为密钥登录」入口；已用密钥链或没有凭据的主机没有', async ({ page }) => {
  await fixture(page, { hosts: [host('alpha', 'Alpha'), host('beta', 'Beta', { authMethod: 'publickey', keychainId: 'k1' }), host('gamma', 'Gamma', { hasCredential: false, authMethod: 'publickey' })] });
  for (const [name, visible] of [['Alpha', true], ['Beta', false], ['Gamma', false]] as const) {
    await page.getByRole('button', { name: `编辑 ${name}` }).click();
    await expect(editor(page)).toBeVisible();
    await expect(editor(page).getByRole('button', { name: '切换为密钥登录…' })).toBeVisible({ visible });
    if (name !== 'Gamma') await editor(page).getByRole('button', { name: '取消' }).click();
  }
});

test('确认框里的开关默认关闭；切换成功后编辑框关闭、主机改为密钥登录', async ({ page }) => {
  const { calls, keychainLoads } = await fixture(page);
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await editor(page).getByRole('button', { name: '切换为密钥登录…' }).click();
  const dialog = keyDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-key-host]')).toHaveText('主机「Tokyo production」（deploy@192.0.2.10:22）');
  await expect(dialog.getByRole('checkbox', { name: /同时关闭这台服务器的密码登录/ })).not.toBeChecked();
  await expect(dialog.locator('[data-key-existing]')).toBeHidden();

  await dialog.getByRole('button', { name: '开始切换' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0].body).toEqual({ disablePasswordLogin: false });
  await expect(dialog.locator('[data-key-result]')).toHaveText('已切换为密钥登录（密钥「Tokyo production」），保存的密码已删除。这台服务器仍允许密码登录。');
  // 服务器上的记录已变：还拿着旧资料的编辑框被关掉，列表和密钥链重新拉取。
  await expect(editor(page)).toBeHidden();
  expect(keychainLoads.length).toBeGreaterThan(1);
  await expect(page.locator('#host-list .host-row .host-badge')).toHaveCount(0);

  await dialog.getByRole('button', { name: '完成' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await expect(editor(page).locator('select[name="authMethod"]')).toHaveValue('keychain');
  await expect(editor(page).getByRole('button', { name: '切换为密钥登录…' })).toBeHidden();
});

test('勾选关闭密码登录后请求带上开关，成功后卡片显示标记', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await editor(page).getByRole('button', { name: '切换为密钥登录…' }).click();
  const dialog = keyDialog(page);
  await dialog.getByRole('checkbox', { name: /同时关闭这台服务器的密码登录/ }).check();
  await dialog.getByRole('button', { name: '开始切换' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0].body).toEqual({ disablePasswordLogin: true });
  await expect(dialog.locator('[data-key-result]')).toContainText('这台服务器的密码登录已关闭。');
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('#host-list .host-row .host-badge')).toHaveText('密码登录已关');
});

test('选择已有密钥时带上密钥 ID；没选密钥时先提示，不发请求', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await editor(page).getByRole('button', { name: '切换为密钥登录…' }).click();
  const dialog = keyDialog(page);
  await dialog.getByRole('combobox', { name: '使用哪把密钥' }).selectOption('existing');
  await expect(dialog.locator('[data-key-existing]')).toBeVisible();
  await expect(dialog.locator('[data-key-existing-key] option')).toHaveText(['选择密钥', 'Deploy key · ssh-ed25519']);
  await dialog.getByRole('button', { name: '开始切换' }).click();
  await expect(dialog.locator('[data-key-result]')).toHaveText('请选择一把已有的密钥。');
  expect(calls).toEqual([]);
  await dialog.locator('[data-key-existing-key]').selectOption('k1');
  await dialog.getByRole('button', { name: '开始切换' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0].body).toEqual({ keychainId: 'k1', disablePasswordLogin: false });
});

test('切换失败时显示原因，编辑框保持打开，主机不变', async ({ page }) => {
  const { calls } = await fixture(page, { reply: 'failed' });
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await editor(page).getByRole('button', { name: '切换为密钥登录…' }).click();
  const dialog = keyDialog(page);
  await dialog.getByRole('button', { name: '开始切换' }).click();
  await expect.poll(() => calls.length).toBe(1);
  await expect(dialog.locator('[data-key-result]')).toContainText('公钥已部署，但用新密钥登录失败');
  await expect(editor(page)).toBeVisible();
  await expect(dialog.getByRole('button', { name: '重试' })).toBeEnabled();
  await expect(page.locator('#host-list .host-row .host-badge')).toHaveCount(0);
});
