import { test, expect, type Page } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

// 终端上传夹具：连接主机并打开终端，之后直接对 #terminal 派发 paste / drop 事件。
async function uploadFixture(page: Page, options: Parameters<typeof fileFixture>[1] = {}) {
  const fixture = await fileFixture(page, options);
  await expect(page.locator('#files-host')).toBeEnabled();
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  await expect.poll(() => fixture.calls.some((call) => call.type === 'connect')).toBe(true);
  await expect(page.locator('#terminal-tools')).toBeVisible();
  return fixture;
}

const inputs = (fixture: Awaited<ReturnType<typeof fileFixture>>) =>
  fixture.calls.filter((call) => call.type === 'input').map((call) => String(call.data));
const uploads = (fixture: Awaited<ReturnType<typeof fileFixture>>) =>
  fixture.calls.filter((call) => call.type === 'sftp_upload_start');

test('粘贴截图：图片经 SFTP 上传到 ~/edgessh-uploads/，光标处插入远端路径', async ({ page }) => {
  const fixture = await uploadFixture(page);
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
  await page.locator('#terminal .xterm').evaluate((node, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'shot.png', { type: 'image/png' }));
    // 非图片的文件项要被忽略，不能影响正常文字粘贴
    data.items.add(new File([new TextEncoder().encode('plain')], 'note.txt', { type: 'text/plain' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, png);
  await expect.poll(() => uploads(fixture).length).toBe(1);
  const upload = uploads(fixture)[0] as { path: string; size: number };
  expect(upload.path).toMatch(/^\/root\/edgessh-uploads\/paste-\d{8}-\d{6}\.png$/);
  expect(upload.size).toBe(png.length);
  await expect.poll(() => inputs(fixture).at(-1)).toBe(`'${upload.path}'`);
  await expect(page.locator('.toast', { hasText: '已上传' })).toBeVisible();
});

test('拖拽多个文件：按顺序上传并逐条插入路径，同名自动加时间后缀', async ({ page }) => {
  const fixture = await uploadFixture(page);
  const first = uploads(fixture).length;
  await page.locator('#terminal .xterm').evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File([new TextEncoder().encode('hello drop')], 'report.txt', { type: 'text/plain' }));
    data.items.add(new File([new Uint8Array([9, 9, 9])], 'report.txt', { type: 'text/plain' }));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => uploads(fixture).length).toBe(first + 2);
  const paths = uploads(fixture).slice(first).map((call) => (call as { path: string }).path);
  expect(paths[0]).toBe('/root/edgessh-uploads/report.txt');
  expect(paths[1]).toMatch(/^\/root\/edgessh-uploads\/report-\d{8}-\d{6}\.txt$/);
  await expect.poll(() => inputs(fixture).slice(-2)).toEqual([`'${paths[0]}'`, `'${paths[1]}'`]);
});

test('落盘目录不存在时自动创建（mkdir 兜底），再继续上传', async ({ page }) => {
  const fixture = await uploadFixture(page, { hideUploadsDir: true });
  await page.locator('#terminal .xterm').evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([1])], 'tiny.txt', { type: 'text/plain' }));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => fixture.calls.some((call) => call.type === 'sftp_mkdir')).toBe(true);
  const mkdir = fixture.calls.find((call) => call.type === 'sftp_mkdir') as { path: string };
  expect(mkdir.path).toBe('/root/edgessh-uploads');
  await expect.poll(() => uploads(fixture).length).toBe(1);
  await expect.poll(() => inputs(fixture).at(-1)).toBe("'/root/edgessh-uploads/tiny.txt'");
});

test('上传失败（权限被拒）时不插入路径，只提示错误', async ({ page }) => {
  const fixture = await uploadFixture(page, { saveError: true });
  await page.locator('#terminal .xterm').evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([1, 2])], 'denied.txt', { type: 'text/plain' }));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  // 请求已发出、被夹具以权限错误拒绝；失败只弹提示，不往终端插路径。
  await expect.poll(() => uploads(fixture).length).toBe(1);
  await expect(page.locator('.toast', { hasText: '上传失败' })).toBeVisible();
  await page.waitForTimeout(300);
  expect(inputs(fixture)).toEqual([]);
});

test('超过 100 MiB 的文件直接跳过，不发起上传', async ({ page }) => {
  const fixture = await uploadFixture(page);
  await page.locator('#terminal .xterm').evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(101 * 1024 * 1024)], 'big.bin', { type: 'application/octet-stream' }));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(300);
  expect(uploads(fixture)).toEqual([]);
  expect(inputs(fixture)).toEqual([]);
  await expect(page.locator('.toast', { hasText: '100 MiB' })).toBeVisible();
});
