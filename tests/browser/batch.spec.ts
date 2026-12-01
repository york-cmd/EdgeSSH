import { test, expect, type Page } from '@playwright/test';

const fingerprint = `SHA256:${'A'.repeat(43)}`;
const host = (id: string, name: string, group: string, address: string, extra: Record<string, unknown> = {}) => ({
  id, name, group, host: address, port: 22, username: 'root', authMethod: 'password', initialCommand: '',
  termType: 'xterm-256color', encoding: 'utf-8', fingerprint, location: null, system: null, hasCredential: true, updatedAt: 1,
  ...extra,
});
const hosts = [
  host('alpha', 'Alpha gateway', '生产环境', '192.0.2.10', { note: '入口网关' }),
  host('delta', 'Delta worker', '生产环境', '192.0.2.11'),
  host('beta', 'Beta nocreds', '边缘节点', '192.0.2.12', { hasCredential: false }),
  host('gamma', 'Gamma nokey', '边缘节点', '192.0.2.13', { fingerprint: '' }),
];

interface ExecReply { exitCode: number | null; stdout: string; stderr: string; failure?: { kind: string; message?: string } }

// 只在测试浏览器内模拟 /api/hosts/:id/exec，不访问真实主机。
async function batchFixture(page: Page, options: { replies?: Record<string, ExecReply> } = {}) {
  const calls: Array<{ id: string; body: { command: string; timeoutMs: number } }> = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'github' } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts } });
    const match = /^\/api\/hosts\/([^/]+)\/exec$/.exec(path);
    if (match) {
      const body = route.request().postDataJSON() as { command: string; timeoutMs: number };
      calls.push({ id: match[1], body });
      await new Promise((resolve) => setTimeout(resolve, 40));
      const reply = options.replies?.[match[1]] ?? { exitCode: 0, stdout: 'ok\n', stderr: '' };
      return route.fulfill({ json: { result: { exitCode: reply.exitCode, signal: null, stdout: reply.stdout, stderr: reply.stderr, stdoutTruncated: false, stderrTruncated: false, durationMs: 812, latencyMs: 9, connectMs: 40, ...(reply.failure ? { failure: reply.failure } : {}) } } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '批量执行' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-view', 'batch');
  return { calls };
}

test('批量执行页列出主机，标出不可执行的原因，全选只选可执行的', async ({ page }) => {
  await batchFixture(page);
  const list = page.getByRole('group', { name: '主机列表' });
  await expect(list.locator('.batch-host')).toHaveCount(4);
  await expect(list.getByRole('checkbox', { name: '选择 Alpha gateway' })).toBeEnabled();
  await expect(list.getByRole('checkbox', { name: '选择 Beta nocreds' })).toBeDisabled();
  await expect(list.locator('.batch-host', { hasText: 'Beta nocreds' })).toContainText('未保存凭据');
  await expect(list.getByRole('checkbox', { name: '选择 Gamma nokey' })).toBeDisabled();
  await expect(list.locator('.batch-host', { hasText: 'Gamma nokey' })).toContainText('未记录主机指纹，先在终端连接一次');
  await expect(page.locator('[data-run]')).toBeDisabled();

  await page.getByRole('button', { name: '全选可执行的主机' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已选' })).toHaveText('已选 2 台');
  await expect(page.getByRole('button', { name: '在 2 台主机上执行' })).toBeEnabled();

  // 筛选框按名称、分组和备注过滤，已选的主机保持选中。
  await page.getByRole('searchbox', { name: '筛选主机' }).fill('入口');
  await expect(list.locator('.batch-host')).toHaveCount(1);
  await expect(list.locator('.batch-host', { hasText: 'Alpha gateway' })).toContainText('入口网关');
  await page.getByRole('searchbox', { name: '筛选主机' }).fill('边缘');
  await expect(list.locator('.batch-host')).toHaveCount(2);
  await page.getByRole('button', { name: '清空' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已选' })).toHaveText('已选 0 台');
});

test('确认后并行执行，逐台列出结果，不可执行的主机不会被调用', async ({ page }) => {
  const { calls } = await batchFixture(page, { replies: { delta: { exitCode: 2, stdout: '', stderr: 'boom\n' } } });
  await page.getByRole('button', { name: '全选可执行的主机' }).click();
  await page.getByRole('textbox', { name: '要执行的命令' }).fill('df -h');
  await page.getByRole('button', { name: '在 2 台主机上执行' }).click();

  const dialog = page.getByRole('dialog', { name: '确认批量执行' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.batch-confirm-command')).toHaveText('df -h');
  await expect(dialog.locator('.batch-confirm-host')).toHaveText(['Alpha gateway（root@192.0.2.10:22）', 'Delta worker（root@192.0.2.11:22）']);
  expect(calls).toEqual([]);

  await dialog.getByRole('button', { name: '确认执行' }).click();
  const rows = page.locator('.batch-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('data-status', 'success');
  await expect(rows.nth(0)).toContainText('退出码 0 · 812 毫秒');
  await expect(rows.nth(1)).toHaveAttribute('data-status', 'failed');
  // 失败的行默认展开输出，成功的行收起。
  await expect(rows.nth(1).locator('.batch-output')).toHaveText('[stderr]\nboom');
  await expect(rows.nth(0).locator('.batch-output')).toHaveCount(0);
  await expect(page.locator('[data-progress]')).toHaveText('2 / 2 台已返回');
  await expect(page.locator('[data-summary]')).toHaveText('成功 1 · 退出码非 0 1 · 出错 0 · 跳过 0');
  expect(calls.map((call) => call.id).sort()).toEqual(['alpha', 'delta']);
  expect(calls.every((call) => call.body.command === 'df -h' && call.body.timeoutMs === 30000)).toBe(true);

  await rows.nth(0).getByRole('button', { name: '展开 Alpha gateway 的输出' }).click();
  await expect(rows.nth(0).locator('.batch-output')).toHaveText('ok');
  // 执行过的命令进入历史，点一下回填。
  await expect(page.locator('.batch-history-item')).toHaveCount(1);
  await page.getByRole('button', { name: '全部收起' }).click();
  await expect(page.locator('.batch-output')).toHaveCount(0);
});

test('高风险命令要勾选确认才能执行；连接阶段的失败显示原因', async ({ page }) => {
  const { calls } = await batchFixture(page, { replies: { alpha: { exitCode: null, stdout: '', stderr: '', failure: { kind: 'host_key_changed' } }, delta: { exitCode: null, stdout: '', stderr: '', failure: { kind: 'dial', message: 'connection refused' } } } });
  await page.getByRole('button', { name: '全选可执行的主机' }).click();
  await page.getByRole('textbox', { name: '要执行的命令' }).fill('rm -rf /');
  await expect(page.locator('[data-warning]')).toContainText('包含高风险操作');

  await page.getByRole('button', { name: '在 2 台主机上执行' }).click();
  const dialog = page.getByRole('dialog', { name: '确认批量执行' });
  await expect(dialog.locator('[data-risk]')).toBeVisible();
  await expect(dialog.locator('[data-risk-list] li')).toHaveText(['递归删除根目录、家目录或通配符']);
  // 没勾选确认时表单不会提交。
  await dialog.getByRole('button', { name: '确认执行' }).click();
  await expect(dialog).toBeVisible();
  expect(calls).toEqual([]);

  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: '确认执行' }).click();
  const rows = page.locator('.batch-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('data-status', 'error');
  await expect(rows.nth(0).locator('.batch-row-error')).toHaveText('主机指纹与记录不一致，已拒绝执行');
  await expect(rows.nth(1).locator('.batch-row-error')).toHaveText('无法连接：connection refused');
  await expect(page.locator('[data-summary]')).toHaveText('成功 0 · 退出码非 0 0 · 出错 2 · 跳过 0');
  expect(calls.length).toBe(2);
});

test('导出的报告包含命令、汇总与每台主机的输出', async ({ page }) => {
  await batchFixture(page, { replies: { delta: { exitCode: 2, stdout: '', stderr: 'boom\n' } } });
  await page.getByRole('button', { name: '全选可执行的主机' }).click();
  await page.getByRole('textbox', { name: '要执行的命令' }).fill('uptime');
  await page.getByRole('button', { name: '在 2 台主机上执行' }).click();
  await page.getByRole('dialog', { name: '确认批量执行' }).getByRole('button', { name: '确认执行' }).click();
  await expect(page.locator('[data-progress]')).toHaveText('2 / 2 台已返回');

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 Markdown' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^edgessh-batch-.*\.md$/);
  const stream = await file.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(chunk as Buffer);
  const report = Buffer.concat(chunks).toString('utf8');
  expect(report).toContain('主机：2 台（成功 1，退出码非 0 1，出错 0，跳过 0）');
  expect(report).toContain('```sh\nuptime\n```');
  expect(report).toContain('## Alpha gateway (root@192.0.2.10:22)');
  expect(report).toContain('标准错误：\n```\nboom\n```');
});
