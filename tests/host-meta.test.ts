import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env } from '../src/types.ts';
import type { HostPayload } from '../src/accounts/hosts.ts';

// hosts.ts 的内部导入不带扩展名，Node 无法直接加载；与 keychain 测试一样先用 esbuild 打成一个模块。
const bundle = await build({
  stdin: {
    contents: `export * from './src/accounts/hosts.ts'; export * from './src/accounts/http.ts'; export * from './src/accounts/crypto.ts';
      export * from './src/accounts/host-meta.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { hostsRoute, APIError, encryptHost, decryptHost, cleanNote, recentConnectCount } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const KEY = Buffer.alloc(32, 11).toString('base64');
const DAY = 24 * 60 * 60 * 1000;
const BASE_HOST = {
  name: 'Tokyo', group: '默认', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'secret-pw',
  initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
};

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_accounts.sql', import.meta.url), 'utf8'));
  const prepare = (sql: string) => {
    let params: (string | number)[] = [];
    const query = sqlite.prepare(sql);
    const statement = {
      bind(...values: (string | number)[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = { ENCRYPTION_KEY: KEY, DB: { prepare } } as unknown as Env;
  const insertHost = async (payload: Partial<HostPayload>, owner = 'owner', id = randomUUID()): Promise<string> => {
    const record: HostPayload = {
      location: { ip: '8.8.8.8', city: '东京', country: 'Japan', countryCode: 'JP', latitude: 0, longitude: 0 }, system: null,
      ...BASE_HOST, ...payload,
    } as HostPayload;
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, owner, await encryptHost(record, KEY, owner, id), 1_700_000_000_000);
    return id;
  };
  const stored = (id: string, owner = 'owner'): HostPayload =>
    decryptHost<HostPayload>(String(sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(id)!.encrypted_payload), KEY, owner, id);
  const call = (id: string, action: string, body?: unknown, owner = 'owner') => {
    const path = `/api/hosts/${id}${action ? `/${action}` : ''}`;
    return hostsRoute(new Request(`https://example.com${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
    }), env, owner, path);
  };
  const updatedAt = (id: string) => Number(sqlite.prepare('SELECT updated_at FROM hosts WHERE id = ?').get(id)!.updated_at);
  return { sqlite, env, insertHost, stored, call, updatedAt };
}

test('备注只接受普通文本：裁掉首尾空白与控制字符，超长或类型不对直接拒绝', () => {
  assert.equal(cleanNote(undefined), undefined);
  assert.equal(cleanNote(null), '');
  assert.equal(cleanNote('  生产机\x07\b '), '生产机');
  assert.equal(cleanNote('第一行\n第二行\t缩进'), '第一行\n第二行\t缩进');
  assert.throws(() => cleanNote('x'.repeat(1001)), /不能超过 1000/);
  assert.throws(() => cleanNote(42), /格式无效/);
});

test('星标与备注通过 meta 接口修改，加密保存且不改变资料的最后编辑时间', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({ ...BASE_HOST, note: '旧备注' });
  const before = f.updatedAt(id);

  const starred = await f.call(id, 'meta', { favorite: true });
  assert.equal(starred.status, 200);
  const { host } = await starred.json() as { host: Record<string, unknown> };
  assert.equal(host.favorite, true);
  assert.equal(host.password, undefined);
  assert.equal((await f.stored(id)).favorite, true);
  assert.equal((await f.stored(id)).note, '旧备注');

  await f.call(id, 'meta', { note: ' 新备注\x1b[31m ' });
  assert.equal((await f.stored(id)).note, '新备注[31m');
  assert.equal((await f.stored(id)).favorite, true);
  await f.call(id, 'meta', { note: null });
  assert.equal((await f.stored(id)).note, '');
  await f.call(id, 'meta', { favorite: false });
  assert.equal((await f.stored(id)).favorite, false);
  assert.equal(f.updatedAt(id), before);
  assert.equal(String(f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(id)!.encrypted_payload).includes('secret-pw'), false);
});

test('meta 接口拒绝未知字段、空请求、错误的类型和不属于自己的主机', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({});
  for (const [body, pattern] of [
    [{}, /没有要修改的内容/], [{ favorite: 'yes' }, /收藏状态无效/], [{ note: 1 }, /格式无效/], [{ note: 'x'.repeat(1001) }, /不能超过 1000/],
    [{ host: '1.2.3.4' }, /不支持的请求字段/], [{ favorite: true, password: 'x' }, /不支持的请求字段/],
  ] as const) {
    await assert.rejects(f.call(id, 'meta', body), (error: unknown) => error instanceof APIError && pattern.test(error.message), JSON.stringify(body));
  }
  assert.equal((await f.stored(id)).favorite, undefined);
  await assert.rejects(f.call(randomUUID(), 'meta', { favorite: true }), /不存在/);
  await assert.rejects(f.call(id, 'meta', { favorite: true }, 'intruder'), /不存在/);
});

test('touch 记录连接时间并只保留最近 30 天、最多 40 条，响应里不含凭据', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const now = Date.now();
  // 连接记录按时间升序追加，这里模拟 45 个小时内每小时连一次的极端情况。
  const hourly = Array.from({ length: 45 }, (_, i) => now - (44 - i) * 3600_000);
  const id = await f.insertHost({ lastConnectedAt: now - 40 * DAY, connectLog: [now - 40 * DAY, now - 29 * DAY, ...hourly] });
  const response = await f.call(id, 'touch');
  assert.equal(response.status, 200);
  const { host } = await response.json() as { host: HostPayload };
  assert.equal(host.password, undefined);
  assert.equal(host.connectLog!.length, 40);
  assert.equal(host.connectLog!.at(-1), host.lastConnectedAt);
  assert.ok(Math.abs(host.lastConnectedAt! - Date.now()) < 5000);
  assert.equal(host.connectLog!.includes(now - 40 * DAY), false);
  assert.equal(host.connectLog!.includes(now - 29 * DAY), false);
  assert.equal((await f.stored(id)).connectLog!.length, 40);
  assert.equal(f.updatedAt(id), 1_700_000_000_000);
  // 留下的 40 条都在这两天内，10 天窗口内全部计入。
  // 留下的 40 条都在 39 个小时以内，10 天窗口内全部计入；从 9 天后看，只剩 24 小时内的 25 条。
  assert.equal(recentConnectCount(host, Date.now()), 40);
  assert.equal(recentConnectCount(host, Date.now() + 9 * DAY), 25);
  await assert.rejects(f.call(id, 'touch', undefined, 'intruder'), /不存在/);
});

test('整份资料保存时：未提交备注则沿用旧值，换地址会清掉连接记录', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const now = Date.now();
  const id = await f.insertHost({ note: '保留我', favorite: true, lastConnectedAt: now - DAY, connectLog: [now - DAY] });
  const form = { ...BASE_HOST, password: undefined };
  const put = async (body: Record<string, unknown>) => {
    const path = `/api/hosts/${id}`;
    const response = await hostsRoute(new Request(`https://example.com${path}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...form, ...body }),
    }), f.env, 'owner', path);
    assert.equal(response.status, 200);
  };
  // 内网地址不触发公网定位查询，让这条测试保持离线可跑。
  await put({ name: 'Tokyo renamed' });
  let stored = await f.stored(id);
  assert.equal(stored.note, '保留我');
  assert.equal(stored.favorite, true);
  assert.equal(stored.connectLog!.length, 1);
  await put({ note: '' });
  assert.equal((await f.stored(id)).note, '');
  await put({ note: 'x'.repeat(1001) }).catch((error: unknown) => assert.ok(error instanceof APIError && /不能超过 1000/.test(error.message)));
  await put({ host: '10.0.0.5' });
  stored = await f.stored(id);
  assert.equal(stored.lastConnectedAt, null);
  assert.equal(stored.connectLog, undefined);
  assert.equal(stored.favorite, true);
});
