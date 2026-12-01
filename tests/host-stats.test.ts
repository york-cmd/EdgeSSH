import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env, SSHConnectionConfig } from '../src/types.ts';
import type { HostPayload } from '../src/accounts/hosts.ts';
import type { ProbeDial, ProbeExec, ProbeSession } from '../src/backend/host-stats-probe.ts';

// hosts.ts 的内部导入不带扩展名，Node 无法直接加载；与 keychain 测试一样先用 esbuild 打成一个模块。
// instance 检查用的 APIError 也必须来自同一个包，否则会是另一个类。
const bundle = await build({
  stdin: {
    contents: `export * from './src/accounts/hosts.ts'; export * from './src/accounts/http.ts'; export * from './src/accounts/crypto.ts';
      export * from './src/backend/host-stats.ts'; export * from './src/backend/host-stats-probe.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { hostsRoute, APIError, HOST_STATS_COMMAND, hasHostSpecs, parseHostSpecs, buildProbeConfig, isHostFingerprint, readHostStats, runHostStatsProbe, encryptHost, decryptHost } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const KEY = Buffer.alloc(32, 7).toString('base64');
const FINGERPRINT_A = `SHA256:${'A'.repeat(43)}`;
const FINGERPRINT_B = `SHA256:${'B'.repeat(43)}`;
// 注意：192.0.2.0/24 这类文档保留地址会被公网校验拒绝，探测用例要用真实的公网 IP 字面量（不会发起 DNS 或网络请求）。
const BASE_HOST = {
  name: 'Tokyo', group: '默认', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'secret-pw',
  initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '',
};
const LINUX_OUTPUT = 'Welcome to Ubuntu 22.04\n\n__EDGESSH_CORES__=4\n__EDGESSH_MEM__=8122332160\n__EDGESSH_DISK__=42141506688 38662955136\n';
const chunk = (text: string) => ({ type: 'exec_output', stream: 'stdout', data: Buffer.from(text).toString('base64') });

// 与 snippets / keychain 测试相同：真实 SQLite 执行迁移，只把网络与 Durable Object 换成桩。
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts.sql', '0005_keychain.sql']) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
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
  const probes: { accountId: string | null; body: unknown; method: string }[] = [];
  let reply: { status?: number; body: unknown } = { body: {} };
  const env = {
    ENCRYPTION_KEY: KEY, DB: { prepare },
    SSH_SESSIONS: {
      newUniqueId: () => 'probe-object',
      get: () => ({
        async fetch(request: Request): Promise<Response> {
          probes.push({ accountId: request.headers.get('x-account-id'), body: await request.json(), method: request.method });
          return Response.json(reply.body, { status: reply.status ?? 200 });
        },
      }),
    },
  } as unknown as Env;
  const insertHost = async (payload: Partial<HostPayload> & typeof BASE_HOST, owner = 'owner', id = randomUUID()): Promise<string> => {
    const record: HostPayload = {
      location: { ip: '192.0.2.10', city: '东京', country: 'Japan', countryCode: 'JP', latitude: 0, longitude: 0 }, system: null,
      ...payload,
    } as HostPayload;
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, owner, await encryptHost(record, KEY, owner, id), Date.now());
    return id;
  };
  const stored = async (id: string, owner = 'owner'): Promise<HostPayload> =>
    decryptHost<HostPayload>(String(sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(id)!.encrypted_payload), KEY, owner, id);
  const statsAction = (id: string, owner = 'owner') => hostsRoute(new Request(`https://example.com/api/hosts/${id}/stats`, { method: 'POST' }), env, owner, `/api/hosts/${id}/stats`);
  return { sqlite, env, probes, insertHost, stored, statsAction, reply: (value: typeof reply) => { reply = value; } };
}

// 按脚本依次下发报文的假会话，用来驱动探测逻辑，不涉及真实 SSH。
function scriptedExec(steps: Array<Record<string, unknown> | ((session: ProbeSession, emit: (frame: string) => void) => void)>) {
  const calls: { socket: unknown; config: SSHConnectionConfig }[] = [];
  const responses: Array<Record<string, unknown>> = [];
  let closes = 0;
  const exec: ProbeExec = (socket, config, emit) => {
    calls.push({ socket, config });
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const session: ProbeSession = {
      done,
      respond: async (frame) => { responses.push(JSON.parse(frame) as Record<string, unknown>); },
      close: () => { closes += 1; resolveDone(); },
    };
    queueMicrotask(async () => {
      for (const step of steps) {
        if (typeof step === 'function') await step(session, emit);
        else emit(JSON.stringify(step));
      }
    });
    return session;
  };
  return { exec, calls, responses, closes: () => closes };
}

const fakeDial = (latencyMs = 12): ProbeDial & { sockets: { closed: boolean }[] } => {
  const sockets: { closed: boolean }[] = [];
  const dial: ProbeDial = async () => { const socket = { closed: false, close() { socket.closed = true; return Promise.resolve(); } }; sockets.push(socket); return { socket: socket as unknown as Socket, latencyMs }; };
  return Object.assign(dial, { sockets });
};

test('采集命令是单行只读命令，不依赖 awk，并由 sh 解释', () => {
  assert.doesNotMatch(HOST_STATS_COMMAND, /[\r\n\0]/);
  assert.match(HOST_STATS_COMMAND, /^LC_ALL=C LANG=C sh -c '/);
  for (const expected of ['nproc', 'getconf _NPROCESSORS_ONLN', '/proc/cpuinfo', '/proc/meminfo', 'hw.memsize', 'df -Pk /']) assert.match(HOST_STATS_COMMAND, new RegExp(expected.replace(/[./]/g, '\\$&')));
  assert.doesNotMatch(HOST_STATS_COMMAND, /\bawk\b/);
  // {a,b} 会被旧版 bash 在命令替换里做花括号展开，脚本里不能出现这种写法。
  assert.doesNotMatch(HOST_STATS_COMMAND, /\{[^}]*,[^}]*\}/);
});

test('解析 Linux 与 macOS 的输出，缺失或无效的值保持为空', () => {
  assert.deepEqual(parseHostSpecs(LINUX_OUTPUT), { cpuCores: 4, memTotalBytes: 8122332160, diskTotalBytes: 42141506688, diskFreeBytes: 38662955136 });
  assert.deepEqual(parseHostSpecs('__EDGESSH_CORES__=18\r\n__EDGESSH_MEM__=68719476736\r\n__EDGESSH_DISK__=1995165736960 1058656649216\r\n'), {
    cpuCores: 18, memTotalBytes: 68719476736, diskTotalBytes: 1995165736960, diskFreeBytes: 1058656649216,
  });
  assert.deepEqual(parseHostSpecs('__EDGESSH_CORES__=\n__EDGESSH_MEM__=\n__EDGESSH_DISK__=\n'), { cpuCores: null, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: null });
  assert.deepEqual(parseHostSpecs(''), { cpuCores: null, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: null });
  assert.equal(hasHostSpecs(parseHostSpecs('')), false);
  // 负数、非数字、超出安全整数、零核数都不可信。
  assert.deepEqual(parseHostSpecs('__EDGESSH_CORES__=0\n__EDGESSH_MEM__=-1\n__EDGESSH_DISK__=abc 5\n'), { cpuCores: null, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: null });
  assert.equal(parseHostSpecs('__EDGESSH_MEM__=99999999999999999999\n').memTotalBytes, null);
  // 可用量大于总量时按总量封顶。
  assert.deepEqual(parseHostSpecs('__EDGESSH_DISK__=100 150\n'), { cpuCores: null, memTotalBytes: null, diskTotalBytes: 100, diskFreeBytes: 100 });
});

test('探测配置沿用主机记录的凭据与指纹，以 exec 方式执行采集命令', () => {
  const password = buildProbeConfig({ ...BASE_HOST, password: 'pw' } as HostPayload)!;
  assert.equal(password.mode, 'exec');
  assert.equal(password.command, HOST_STATS_COMMAND);
  assert.equal(password.timeoutMs, 25_000);
  assert.equal(password.password, 'pw');
  assert.equal(password.expectedFingerprint, undefined);
  const pinned = buildProbeConfig({ ...BASE_HOST, fingerprint: FINGERPRINT_A } as HostPayload)!;
  assert.equal(pinned.expectedFingerprint, FINGERPRINT_A);
  const keychain = buildProbeConfig({ ...BASE_HOST, authMethod: 'publickey', password: undefined, keychainId: randomUUID(), keyPassphrase: 'pass' } as HostPayload)!;
  assert.equal(keychain.keychainId !== undefined, true);
  assert.equal(keychain.privateKey, undefined);
  assert.equal(keychain.keyPassphrase, 'pass');
  assert.equal(buildProbeConfig({ ...BASE_HOST, password: undefined } as HostPayload), null);
  assert.equal(buildProbeConfig({ ...BASE_HOST, authMethod: 'publickey', password: undefined } as HostPayload), null);
});

test('探测成功时汇总延迟、连接耗时与配置，并关闭会话', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({ ...BASE_HOST, fingerprint: FINGERPRINT_A });
  const dial = fakeDial(12);
  const session = scriptedExec([
    { type: 'status', event: 'authenticating' },
    { type: 'host_key', fingerprint: FINGERPRINT_A, keyType: 'ssh-ed25519', trusted: true },
    { type: 'ready' },
    chunk(LINUX_OUTPUT.slice(0, 40)), { type: 'exec_output', stream: 'stderr', data: Buffer.from('noise').toString('base64') }, chunk(LINUX_OUTPUT.slice(40)),
    { type: 'exec_result', exitCode: 0 },
  ]);
  const result = await runHostStatsProbe(f.env, 'owner', id, { dial, exec: session.exec });
  assert.equal(result.fingerprint, undefined);
  assert.equal(result.stats.error, undefined);
  assert.equal(result.stats.latencyMs, 12);
  assert.equal(typeof result.stats.connectMs, 'number');
  assert.deepEqual([result.stats.cpuCores, result.stats.memTotalBytes, result.stats.diskTotalBytes, result.stats.diskFreeBytes], [4, 8122332160, 42141506688, 38662955136]);
  assert.ok(result.stats.checkedAt > 0);
  assert.deepEqual(session.responses, []);
  assert.equal(session.calls.length, 1);
  assert.equal(session.calls[0].config.password, 'secret-pw');
  assert.equal(session.closes(), 1);
});

test('首次见到的主机指纹被信任并带回保存', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost(BASE_HOST);
  const session = scriptedExec([
    { type: 'host_key', fingerprint: FINGERPRINT_B, keyType: 'ssh-ed25519', trusted: false },
    { type: 'ready' }, chunk(LINUX_OUTPUT), { type: 'exec_result', exitCode: 0 },
  ]);
  const result = await runHostStatsProbe(f.env, 'owner', id, { dial: fakeDial(), exec: session.exec });
  assert.equal(result.fingerprint, FINGERPRINT_B);
  assert.deepEqual(session.responses, [{ type: 'host_key_decision', accept: true, fingerprint: FINGERPRINT_B }]);
});

test('服务器指纹与记录不一致时拒绝继续，不带回新指纹', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({ ...BASE_HOST, fingerprint: FINGERPRINT_A });
  const session = scriptedExec([
    { type: 'host_key', fingerprint: FINGERPRINT_B, keyType: 'ssh-ed25519', trusted: false, expectedFingerprint: FINGERPRINT_A },
    { type: 'error', event: 'read_error', message: 'Host key was not accepted' },
  ]);
  const result = await runHostStatsProbe(f.env, 'owner', id, { dial: fakeDial(), exec: session.exec });
  assert.deepEqual(session.responses, [{ type: 'host_key_decision', accept: false, fingerprint: FINGERPRINT_B }]);
  assert.equal(result.fingerprint, undefined);
  assert.match(result.stats.error!, /指纹与记录不一致/);
  assert.equal(result.stats.cpuCores, null);
});

test('没有保存凭据时只测延迟，不建立 SSH 会话', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({ ...BASE_HOST, password: undefined });
  const dial = fakeDial(33);
  const session = scriptedExec([chunk(LINUX_OUTPUT)]);
  const result = await runHostStatsProbe(f.env, 'owner', id, { dial, exec: session.exec });
  assert.equal(result.stats.latencyMs, 33);
  assert.equal(result.stats.cpuCores, null);
  assert.match(result.stats.error!, /未保存凭据/);
  assert.equal(session.calls.length, 0);
  assert.equal(dial.sockets.length, 1);
  assert.equal(dial.sockets[0].closed, true);
});

test('TCP 连不上、域名解析不了、会话提前关闭都落到 error 字段', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost(BASE_HOST);
  const refused = await runHostStatsProbe(f.env, 'owner', id, {
    dial: async () => { throw new Error('TCP connection timed out'); }, exec: scriptedExec([]).exec,
  });
  assert.equal(refused.stats.latencyMs, null);
  assert.match(refused.stats.error!, /无法连接：TCP connection timed out/);

  const broken = await f.insertHost({ ...BASE_HOST, host: '8.8.4.4' });
  const failingDial: ProbeDial = async () => { throw new Error('boom\nsecond line'); };
  const dialFailed = await runHostStatsProbe(f.env, 'owner', broken, { dial: failingDial, exec: scriptedExec([]).exec });
  assert.match(dialFailed.stats.error!, /^无法连接：boom second line$/);

  // 登录脚本输出里没有标记行时，不能把垃圾当成配置。
  const garbage = scriptedExec([{ type: 'ready' }, chunk('Welcome!\n'), { type: 'exec_result', exitCode: 127 }]);
  const unparsed = await runHostStatsProbe(f.env, 'owner', id, { dial: fakeDial(), exec: garbage.exec });
  assert.match(unparsed.stats.error!, /未返回可识别的配置信息（退出码 127）/);
  assert.equal(unparsed.stats.latencyMs, 12);

  const early = scriptedExec([(session) => session.close()]);
  const closed = await runHostStatsProbe(f.env, 'owner', id, { dial: fakeDial(), exec: early.exec });
  assert.match(closed.stats.error!, /返回结果前被关闭/);

  const authFailure = scriptedExec([{ type: 'error', event: 'read_error', message: 'SSH authentication failed' }]);
  const rejected = await runHostStatsProbe(f.env, 'owner', id, { dial: fakeDial(), exec: authFailure.exec });
  assert.match(rejected.stats.error!, /采集失败：SSH authentication failed/);
});

test('内网地址与不存在的或他人的主机不会被探测', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const privateId = await f.insertHost({ ...BASE_HOST, host: '10.0.0.5' });
  const dial = fakeDial();
  const session = scriptedExec([chunk(LINUX_OUTPUT)]);
  const result = await runHostStatsProbe(f.env, 'owner', privateId, { dial, exec: session.exec });
  assert.match(result.stats.error!, /Private and reserved/);
  assert.equal(dial.sockets.length, 0);
  await assert.rejects(runHostStatsProbe(f.env, 'owner', randomUUID(), { dial, exec: session.exec }), /不存在/);
  await assert.rejects(runHostStatsProbe(f.env, 'intruder', privateId, { dial, exec: session.exec }), /不存在/);
  await assert.rejects(runHostStatsProbe(f.env, 'owner', 'not-a-uuid', { dial, exec: session.exec }), /不存在/);
  assert.equal(dial.sockets.length, 0);
});

test('密钥链引用由 Worker 取回私钥，口令以密钥链保存的为缺省', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const keychainId = randomUUID();
  const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n';
  f.sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
    .run(keychainId, 'owner', await encryptHost({ name: 'deploy', publicKey: 'ssh-ed25519 AAAA', fingerprint: FINGERPRINT_A, privateKey, passphrase: 'stored-pass' }, KEY, 'owner', `keychain:${keychainId}`), Date.now());
  const id = await f.insertHost({ ...BASE_HOST, authMethod: 'publickey', password: undefined, keychainId });
  const session = scriptedExec([{ type: 'ready' }, chunk(LINUX_OUTPUT), { type: 'exec_result', exitCode: 0 }]);
  await runHostStatsProbe(f.env, 'owner', id, { dial: fakeDial(), exec: session.exec });
  assert.equal(session.calls[0].config.privateKey, privateKey);
  assert.equal(session.calls[0].config.keyPassphrase, 'stored-pass');
  // 密钥已被删除时不能带着空凭据去登录。
  f.sqlite.prepare('DELETE FROM keychain WHERE id = ?').run(keychainId);
  const missing = scriptedExec([chunk(LINUX_OUTPUT)]);
  const result = await runHostStatsProbe(f.env, 'owner', id, { dial: fakeDial(), exec: missing.exec });
  assert.match(result.stats.error!, /连接信息不可用/);
  assert.equal(missing.calls.length, 0);
});

test('DO 返回的数据按不可信输入重新校验', () => {
  const stats = readHostStats({ cpuCores: 4, memTotalBytes: '8122332160', diskTotalBytes: -5, diskFreeBytes: 10, latencyMs: 1.5, connectMs: 20, checkedAt: 1, error: ' bad\nvalue ' });
  assert.deepEqual(stats, { cpuCores: 4, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: 10, latencyMs: null, connectMs: 20, checkedAt: 1, error: 'bad value' });
  assert.equal(readHostStats(null).cpuCores, null);
  assert.ok(readHostStats({}).checkedAt > 0);
  assert.equal(isHostFingerprint(FINGERPRINT_A), true);
  assert.equal(isHostFingerprint('SHA256:demo'), false);
});

test('stats 动作把探测结果加密写回主机，响应里不含凭据', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost(BASE_HOST);
  f.reply({ body: { stats: { cpuCores: 4, memTotalBytes: 8122332160, diskTotalBytes: 42141506688, diskFreeBytes: 38662955136, latencyMs: 82, connectMs: 410, checkedAt: 1_700_000_000_000 }, fingerprint: FINGERPRINT_A } });
  const response = await f.statsAction(id);
  assert.equal(response.status, 200);
  const { host } = await response.json() as { host: Record<string, unknown> };
  assert.equal(host.password, undefined);
  assert.equal(host.stats !== null && typeof host.stats === 'object', true);
  const stored = await f.stored(id);
  assert.equal(stored.password, 'secret-pw');
  assert.equal(stored.fingerprint, FINGERPRINT_A);
  assert.deepEqual(stored.stats, { cpuCores: 4, memTotalBytes: 8122332160, diskTotalBytes: 42141506688, diskFreeBytes: 38662955136, latencyMs: 82, connectMs: 410, checkedAt: 1_700_000_000_000 });
  assert.equal(String(f.sqlite.prepare('SELECT encrypted_payload FROM hosts WHERE id = ?').get(id)!.encrypted_payload).includes('secret-pw'), false);
  assert.deepEqual(f.probes, [{ accountId: 'owner', body: { hostId: id }, method: 'POST' }]);
});

test('刚采集成功的主机短时间内直接返回缓存，失败不缓存', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({ ...BASE_HOST, host: '9.9.9.9' });
  // 认证失败这类问题重试就可能成功，所以失败结果不缓存，每次点击都重新探测。
  f.reply({ body: { stats: { cpuCores: null, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: null, latencyMs: null, connectMs: null, checkedAt: 1, error: '采集失败：SSH authentication failed' } } });
  await f.statsAction(id); await f.statsAction(id);
  assert.equal(f.probes.length, 2);
  assert.match((await f.stored(id)).stats!.error!, /authentication failed/);
  // 成功结果 15 秒内直接返回，避免连点按钮触发重复的 SSH 登录。
  const good = { cpuCores: 2, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: null, latencyMs: 5, connectMs: null, checkedAt: Date.now() };
  f.reply({ body: { stats: good } });
  await f.statsAction(id); await f.statsAction(id);
  assert.equal(f.probes.length, 3);
  assert.deepEqual((await f.stored(id)).stats, good);
});

test('探测带回的指纹只在主机尚未记录时写入', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const fresh = await f.insertHost({ ...BASE_HOST, host: '8.8.4.4' });
  f.reply({ body: { stats: { latencyMs: 1 }, fingerprint: 'not-a-fingerprint' } });
  await f.statsAction(fresh);
  assert.equal((await f.stored(fresh)).fingerprint, '');
  f.reply({ body: { stats: { latencyMs: 1 }, fingerprint: FINGERPRINT_B } });
  await f.statsAction(fresh);
  assert.equal((await f.stored(fresh)).fingerprint, '');
  // fresh 刚成功采集过，15 秒内会命中缓存，所以换一台主机验证合法指纹的写入。
  const other = await f.insertHost({ ...BASE_HOST, host: '1.0.0.1' });
  await f.statsAction(other);
  assert.equal((await f.stored(other)).fingerprint, FINGERPRINT_B);
  const pinned = await f.insertHost({ ...BASE_HOST, host: '1.1.1.1', fingerprint: FINGERPRINT_A });
  f.reply({ body: { stats: { latencyMs: 2, error: 'x' }, fingerprint: FINGERPRINT_B } });
  await f.statsAction(pinned);
  assert.equal((await f.stored(pinned)).fingerprint, FINGERPRINT_A);
});

test('探测失败、主机不存在或不属于当前账户时返回明确错误', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost(BASE_HOST);
  f.reply({ status: 400, body: { error: '不支持端口 25。' } });
  await assert.rejects(f.statsAction(id), (error: unknown) => error instanceof APIError && error.status === 400 && /端口 25/.test(error.message));
  f.reply({ status: 500, body: {} });
  await assert.rejects(f.statsAction(id), (error: unknown) => error instanceof APIError && error.status === 502 && /采集失败/.test(error.message));
  f.reply({ status: 200, body: { error: 'missing stats' } });
  await assert.rejects(f.statsAction(id), (error: unknown) => error instanceof APIError && error.status === 502 && /missing stats/.test(error.message));
  f.reply({ status: 200, body: { stats: { latencyMs: 9 } } });
  await assert.rejects(f.statsAction(id, 'intruder'), /不存在/);
  await assert.rejects(f.statsAction(randomUUID()), /不存在/);
  assert.equal(f.probes.length, 3);
});

test('改地址会清掉旧的采集结果，只改显示名或凭据时保留', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const stats = { cpuCores: 4, memTotalBytes: 8122332160, diskTotalBytes: 42141506688, diskFreeBytes: 38662955136, latencyMs: 82, connectMs: 410, checkedAt: 1_700_000_000_000 };
  const id = await f.insertHost({ ...BASE_HOST, stats });
  const save = async (body: Record<string, unknown>) => {
    const path = `/api/hosts/${id}`;
    return hostsRoute(new Request(`https://example.com${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), f.env, 'owner', path);
  };
  const form = { name: 'Tokyo', group: '默认', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: '' };
  assert.equal((await save({ ...form, name: 'Tokyo renamed' })).status, 200);
  assert.deepEqual((await f.stored(id)).stats, stats);
  assert.equal((await f.stored(id)).password, 'secret-pw');
  // 浏览器提交的 stats 一律忽略，不能借此伪造面板数据。
  assert.equal((await save({ ...form, stats: { cpuCores: 99 } })).status, 200);
  assert.deepEqual((await f.stored(id)).stats, stats);
  // 内网地址不触发公网定位查询，让这条测试保持离线可跑。
  assert.equal((await save({ ...form, host: '10.0.0.5', password: 'new-pw' })).status, 200);
  assert.equal((await f.stored(id)).stats, null);
  assert.equal((await f.stored(id)).password, 'new-pw');
  assert.equal(f.probes.length, 0);
});
