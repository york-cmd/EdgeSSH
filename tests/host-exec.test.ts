import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import type { Env, SSHConnectionConfig } from '../src/types.ts';
import type { HostPayload } from '../src/accounts/hosts.ts';
import type { ProbeDial, ProbeExec, ProbeSession } from '../src/backend/host-exec.ts';
// 纯逻辑没有运行时依赖，Node 直接加载。
import { eligibility, describeFailure, formatBatchReport, riskyReasons, runWithConcurrency, statusOf, type ExecResult } from '../frontend/src/batch-logic.ts';

// hosts.ts 的内部导入不带扩展名，Node 无法直接加载；与 keychain 测试一样先用 esbuild 打成一个模块。
const bundle = await build({
  stdin: {
    contents: `export * from './src/accounts/hosts.ts'; export * from './src/accounts/http.ts'; export * from './src/accounts/crypto.ts';
      export * from './src/accounts/host-exec.ts'; export * from './src/backend/host-exec.ts'; export * from './src/ssh/channel.ts';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { hostsRoute, APIError, encryptHost, runHostExec, parseExecRequest, readHostExecResult, EXEC_MAX_OUTPUT_BYTES, SSHChannel, MAX_EXEC_COMMAND_BYTES } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const KEY = Buffer.alloc(32, 21).toString('base64');
const FINGERPRINT_A = `SHA256:${'A'.repeat(43)}`;
const FINGERPRINT_B = `SHA256:${'B'.repeat(43)}`;
const BASE_HOST = {
  name: 'Tokyo', group: '默认', host: '8.8.8.8', port: 22, username: 'root', authMethod: 'password', password: 'secret-pw',
  initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8', fingerprint: FINGERPRINT_A,
};
const chunk = (text: string, stream = 'stdout') => ({ type: 'exec_output', stream, data: Buffer.from(text).toString('base64') });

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
  const calls: { accountId: string | null; body: any }[] = [];
  let reply: { status?: number; body: unknown } = { body: {} };
  const env = {
    ENCRYPTION_KEY: KEY, DB: { prepare },
    SSH_SESSIONS: {
      newUniqueId: () => 'exec-object',
      get: () => ({
        async fetch(request: Request): Promise<Response> {
          calls.push({ accountId: request.headers.get('x-account-id'), body: await request.json() });
          return Response.json(reply.body, { status: reply.status ?? 200 });
        },
      }),
    },
  } as unknown as Env;
  const insertHost = async (payload: Partial<HostPayload>, owner = 'owner', id = randomUUID()): Promise<string> => {
    const record: HostPayload = {
      location: { ip: '8.8.8.8', city: '东京', country: 'Japan', countryCode: 'JP', latitude: 0, longitude: 0 }, system: null,
      ...BASE_HOST, ...payload,
    } as HostPayload;
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, owner, await encryptHost(record, KEY, owner, id), Date.now());
    return id;
  };
  const exec = (id: string, body: unknown, owner = 'owner') => {
    const path = `/api/hosts/${id}/exec`;
    return hostsRoute(new Request(`https://example.com${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), env, owner, path);
  };
  return { sqlite, env, calls, insertHost, exec, reply: (value: typeof reply) => { reply = value; } };
}

function scriptedExec(steps: Array<Record<string, unknown> | ((session: ProbeSession, emit: (frame: string) => void) => void)>) {
  const calls: { config: SSHConnectionConfig }[] = [];
  const responses: Array<Record<string, unknown>> = [];
  let closes = 0;
  const exec: ProbeExec = (_socket, config, emit) => {
    calls.push({ config });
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

const fakeDial = (latencyMs = 5): ProbeDial & { sockets: { closed: boolean }[] } => {
  const sockets: { closed: boolean }[] = [];
  const dial: ProbeDial = async () => { const socket = { closed: false, close() { socket.closed = true; return Promise.resolve(); } }; sockets.push(socket); return { socket: socket as unknown as Socket, latencyMs }; };
  return Object.assign(dial, { sockets });
};

const STRICT = { command: 'uptime', timeoutMs: 30_000, requirePinnedHostKey: true, allowLatencyOnly: false, maxOutputBytes: EXEC_MAX_OUTPUT_BYTES };

test('执行成功：标准输出与标准错误分开收集，带上耗时、退出码与延迟', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({});
  const session = scriptedExec([{ type: 'host_key', fingerprint: FINGERPRINT_A, trusted: true }, { type: 'ready' }, chunk('load 0.1\n'), chunk('warn\n', 'stderr'), { type: 'exec_result', exitCode: 0, signal: null }]);
  const outcome = await runHostExec(f.env, 'owner', id, { ...STRICT, command: 'uptime' }, { dial: fakeDial(7), exec: session.exec });
  assert.equal(outcome.failure, undefined);
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stdout, 'load 0.1\n');
  assert.equal(outcome.stderr, 'warn\n');
  assert.equal(outcome.latencyMs, 7);
  assert.equal(typeof outcome.connectMs, 'number');
  assert.ok(outcome.durationMs >= 0);
  assert.equal(outcome.fingerprint, undefined);
  assert.equal(session.calls[0].config.command, 'uptime');
  assert.equal(session.calls[0].config.timeoutMs, 30_000);
  assert.equal(session.closes(), 1);
});

test('输出超过上限后停止收集并标记截断', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({});
  const session = scriptedExec([chunk('a'.repeat(600)), chunk('b'.repeat(600)), chunk('c'.repeat(600)), { type: 'exec_result', exitCode: 0 }]);
  const outcome = await runHostExec(f.env, 'owner', id, { ...STRICT, maxOutputBytes: 1000 }, { dial: fakeDial(), exec: session.exec });
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stdoutTruncated, true);
  assert.equal(outcome.stderrTruncated, false);
  assert.ok(outcome.stdout.length <= 1000);
});

test('批量执行要求主机已记录指纹：没有记录就不拨号，首次见到也不信任', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const dial = fakeDial();
  const session = scriptedExec([{ type: 'ready' }]);
  const unpinned = await f.insertHost({ fingerprint: '' });
  const refused = await runHostExec(f.env, 'owner', unpinned, STRICT, { dial, exec: session.exec });
  assert.deepEqual(refused.failure, { kind: 'host_key_unpinned' });
  assert.equal(dial.sockets.length, 0);
  assert.equal(session.calls.length, 0);

  // 记录里写着 A，服务器却拿出 B：拒绝，不带回新指纹。
  const pinned = await f.insertHost({});
  const changed = await runHostExec(f.env, 'owner', pinned, STRICT, { dial, exec: scriptedExec([{ type: 'host_key', fingerprint: FINGERPRINT_B, trusted: false, expectedFingerprint: FINGERPRINT_A }, { type: 'error', message: 'Host key was not accepted' }]).exec });
  assert.deepEqual(changed.failure, { kind: 'host_key_changed' });
});

test('没有保存凭据时：批量执行直接拒绝，不拨号；允许只测延迟时拨号后立刻关闭', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const dial = fakeDial(11);
  const session = scriptedExec([chunk('x')]);
  const id = await f.insertHost({ password: undefined });
  const refused = await runHostExec(f.env, 'owner', id, STRICT, { dial, exec: session.exec });
  assert.deepEqual(refused.failure, { kind: 'no_credentials' });
  assert.equal(dial.sockets.length, 0);
  const latencyOnly = await runHostExec(f.env, 'owner', id, { ...STRICT, allowLatencyOnly: true }, { dial, exec: session.exec });
  assert.equal(latencyOnly.latencyOnly, true);
  assert.equal(latencyOnly.failure, undefined);
  assert.equal(latencyOnly.latencyMs, 11);
  assert.equal(dial.sockets[0].closed, true);
  assert.equal(session.calls.length, 0);
});

test('连不上、认证失败、会话提前关闭与会话超时都归类到 failure', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({});
  const refused = await runHostExec(f.env, 'owner', id, STRICT, { dial: async () => { throw new Error('TCP connection timed out'); }, exec: scriptedExec([]).exec });
  assert.deepEqual(refused.failure, { kind: 'dial', message: 'TCP connection timed out' });
  assert.equal(refused.latencyMs, null);
  for (const [steps, expected] of [
    [[{ type: 'error', event: 'read_error', message: 'SSH authentication failed' }], { kind: 'session', message: 'SSH authentication failed' }],
    [[{ type: 'error', event: 'session_timeout', message: 'CLI session timed out' }], { kind: 'session', message: 'CLI session timed out' }],
    [[(session: ProbeSession) => session.close()], { kind: 'closed_early' }],
  ] as const) {
    const outcome = await runHostExec(f.env, 'owner', id, STRICT, { dial: fakeDial(), exec: scriptedExec([...steps]).exec });
    assert.deepEqual(outcome.failure, expected);
    assert.equal(outcome.exitCode, null);
  }
  await assert.rejects(runHostExec(f.env, 'intruder', id, STRICT, { dial: fakeDial(), exec: scriptedExec([]).exec }), /不存在/);
});

test('exec 接口校验命令与超时，把请求转给会话对象，并把结果按不可信输入重新校验', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({});
  const base = { exitCode: 0, signal: null, stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false, durationMs: 1234, latencyMs: 8, connectMs: 40 };
  f.reply({ body: { result: base } });
  const response = await f.exec(id, { command: 'df -h\r\n', timeoutMs: 10000 });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { result: unknown }).result, base);
  assert.deepEqual(f.calls, [{ accountId: 'owner', body: { hostId: id, command: 'df -h\n', timeoutMs: 10000 } }]);

  f.reply({ body: { result: { ...base, exitCode: -1.4, signal: 9, stdout: 42, failure: { kind: 'bogus' }, stdoutTruncated: 'yes' } } });
  const normalized = (await (await f.exec(id, { command: 'true' })).json() as { result: Record<string, unknown> }).result;
  // 负的退出码、非字符串的信号与输出、未知的失败类型都按无效值处理。
  assert.deepEqual(normalized, { ...base, exitCode: null, signal: null, stdout: '', stdoutTruncated: false, durationMs: 1234 });
  f.reply({ body: { result: { ...base, failure: { kind: 'dial', message: 'boom\nnext' } } } });
  const failed = (await (await f.exec(id, { command: 'true' })).json() as { result: { failure: unknown } }).result;
  assert.deepEqual(failed.failure, { kind: 'dial', message: 'boom next' });

  for (const [body, pattern] of [
    [{}, /请提供要执行的命令/], [{ command: '   ' }, /命令为空/], [{ command: 'a\0b' }, /命令为空/], [{ command: 'x'.repeat(32 * 1024 + 1) }, /命令为空/],
    [{ command: 'true', timeoutMs: 1000 }, /超时时间需在 5 到 120 秒/], [{ command: 'true', timeoutMs: 120_001 }, /超时时间需在 5 到 120 秒/],
    [{ command: 'true', timeoutMs: 30000.5 }, /超时时间需在/], [{ command: 'true', host: 'x' }, /不支持的请求字段/],
  ] as const) await assert.rejects(f.exec(id, body), (error: unknown) => error instanceof APIError && pattern.test(error.message), JSON.stringify(body).slice(0, 60));
  assert.equal(f.calls.length, 3);
  await assert.rejects(f.exec(randomUUID(), { command: 'true' }), /不存在/);
  await assert.rejects(f.exec(id, { command: 'true' }, 'intruder'), /不存在/);
  assert.equal(f.calls.length, 3);
});

test('会话对象返回错误状态时转成对应的接口错误', async (context) => {
  const f = fixture(); context.after(() => f.sqlite.close());
  const id = await f.insertHost({});
  f.reply({ status: 400, body: { error: '批量执行请求无效。' } });
  await assert.rejects(f.exec(id, { command: 'true' }), (error: unknown) => error instanceof APIError && error.status === 400 && /请求无效/.test(error.message));
  f.reply({ status: 500, body: {} });
  await assert.rejects(f.exec(id, { command: 'true' }), (error: unknown) => error instanceof APIError && error.status === 502 && /批量执行失败/.test(error.message));
  f.reply({ status: 200, body: { result: null } });
  await assert.rejects(f.exec(id, { command: 'true' }), (error: unknown) => error instanceof APIError && error.status === 502);
});

test('parseExecRequest 与 readHostExecResult 可单独使用', () => {
  assert.deepEqual(parseExecRequest({ command: 'true' }), { command: 'true', timeoutMs: 30_000 });
  assert.equal(readHostExecResult(null).exitCode, null);
  assert.equal(readHostExecResult('nope').durationMs, 0);
});

test('exec 请求允许换行和最长 32 KiB 的命令，仍拒绝空命令、NUL 与 CR', () => {
  const channel = new SSHChannel();
  // CHANNEL_OPEN_CONFIRMATION：类型、接收方通道、发送方通道、窗口、最大报文。
  const confirmation = new Uint8Array(17);
  confirmation[0] = 91;
  new DataView(confirmation.buffer).setUint32(5, 7);
  new DataView(confirmation.buffer).setUint32(13, 32768);
  channel.handleOpenConfirmation(confirmation);
  // 报文布局：类型、接收方通道、"exec"、要回复标记，然后是命令字符串（4 字节长度在前）。
  const commandOf = (packet: Uint8Array) => new TextDecoder().decode(packet.subarray(18));
  assert.equal(commandOf(channel.buildExecRequest('echo a\necho b')), 'echo a\necho b');
  assert.equal(commandOf(channel.buildExecRequest('for i in 1 2; do\n  echo "$i"\ndone')), 'for i in 1 2; do\n  echo "$i"\ndone');
  assert.equal(commandOf(channel.buildExecRequest('x'.repeat(MAX_EXEC_COMMAND_BYTES))).length, MAX_EXEC_COMMAND_BYTES);
  assert.equal(MAX_EXEC_COMMAND_BYTES, 32 * 1024);
  for (const invalid of ['', 'echo a\recho b', 'echo\0', 'x'.repeat(MAX_EXEC_COMMAND_BYTES + 1)]) {
    assert.throws(() => channel.buildExecRequest(invalid), /Invalid SSH exec command/, JSON.stringify(invalid).slice(0, 40));
  }
});

test('截断的输出去掉末尾的半行，没截断的输出原样保留', () => {
  const base = { exitCode: 0, signal: null, stdoutTruncated: true, stderrTruncated: false, durationMs: 5, latencyMs: 1, connectMs: 2 };
  assert.equal(readHostExecResult({ ...base, stdout: 'first\nsecond\nthird' }).stdout, 'first\nsecond\n');
  assert.equal(readHostExecResult({ ...base, stdout: 'only one long line' }).stdout, '');
  assert.equal(readHostExecResult({ ...base, stdout: 'first\nsecond\n' }).stdout, 'first\nsecond\n');
  // 标记说没截断但内容超过上限：同样按截断处理。
  const over = readHostExecResult({ ...base, stdoutTruncated: false, stderrTruncated: false, stdout: 'a'.repeat(EXEC_MAX_OUTPUT_BYTES + 50), stderr: 'b\n' });
  assert.equal(over.stdout, '');
  assert.equal(over.stdoutTruncated, true);
  assert.equal(over.stderr, 'b\n');
  assert.equal(readHostExecResult({ ...base, stdout: 'partial', stdoutTruncated: false }).stdout, 'partial');
});

test('前端纯逻辑：可执行判定、风险提醒、状态归类与失败文案', () => {
  assert.deepEqual(eligibility({ hasCredential: false, fingerprint: FINGERPRINT_A }), { ok: false, reason: '未保存凭据' });
  assert.deepEqual(eligibility({ hasCredential: true, fingerprint: '' }), { ok: false, reason: '未记录主机指纹，先在终端连接一次' });
  assert.deepEqual(eligibility({ hasCredential: true, fingerprint: FINGERPRINT_A }), { ok: true });
  assert.deepEqual(riskyReasons('df -h && uptime'), []);
  // 删除某个具体目录不算，删根、家目录或通配才算。
  assert.deepEqual(riskyReasons('rm -rf /tmp/cache; systemctl restart nginx'), []);
  assert.deepEqual(riskyReasons('rm -rf /'), ['递归删除根目录、家目录或通配符']);
  assert.deepEqual(riskyReasons('rm -fr ~/*'), ['递归删除根目录、家目录或通配符']);
  assert.ok(riskyReasons('sudo shutdown -h now').includes('关机或重启'));
  assert.ok(riskyReasons('curl -fsSL https://x/install.sh | sh').includes('下载脚本后直接执行'));
  assert.ok(riskyReasons('dd if=/dev/zero of=/dev/sda').includes('dd 底层写盘'));
  assert.ok(riskyReasons('chmod -R 777 /var/www').length >= 1);
  const ok: ExecResult = { exitCode: 0, signal: null, stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false, durationMs: 1200, latencyMs: 9, connectMs: 60 };
  assert.equal(statusOf('running', ok), 'success');
  assert.equal(statusOf('running', { ...ok, exitCode: 2 }), 'failed');
  assert.equal(statusOf('pending', { ...ok, failure: { kind: 'dial', message: 'refused' } }), 'error');
  assert.equal(statusOf('skipped'), null);
  assert.equal(statusOf('running'), null);
  assert.equal(describeFailure({ kind: 'dial', message: 'refused' }), '无法连接：refused');
  assert.equal(describeFailure({ kind: 'made-up' }), '执行失败');
});

test('前端纯逻辑：并发受上限约束，取消后不再启动新的主机', async () => {
  let active = 0; let peak = 0;
  const started: number[] = [];
  const order = [1, 2, 3, 4, 5, 6];
  const results = await runWithConcurrency(order, 2, async (n) => {
    active += 1; peak = Math.max(peak, active); started.push(n);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1; return n * 10;
  }, () => false);
  assert.equal(peak, 2);
  assert.deepEqual(results.map((item) => item.result), [10, 20, 30, 40, 50, 60]);
  assert.equal(results.every((item) => !item.skipped), true);

  let cancelled = false;
  const afterCancel = await runWithConcurrency([1, 2, 3, 4, 5], 1, async (n) => { await new Promise((resolve) => setTimeout(resolve, 5)); if (n === 2) cancelled = true; return n; }, () => cancelled);
  assert.deepEqual(afterCancel.map((item) => item.skipped), [false, false, true, true, true]);
  assert.deepEqual(await runWithConcurrency([], 3, async () => 1, () => false), []);
});

test('前端纯逻辑：导出的报告包含汇总、命令与每台主机的输出', () => {
  const host = { id: 'a', name: 'Alpha', group: 'g', host: '8.8.8.8', port: 22, username: 'root', hasCredential: true, fingerprint: FINGERPRINT_A };
  const ok: ExecResult = { exitCode: 0, signal: null, stdout: 'ok\n', stderr: '', stdoutTruncated: false, stderrTruncated: false, durationMs: 800, latencyMs: 9, connectMs: 60 };
  const bad: ExecResult = { ...ok, exitCode: 1, stdout: '', stderr: 'boom\n' };
  const err: ExecResult = { ...ok, exitCode: null, stdout: '', failure: { kind: 'dial', message: 'refused' } };
  const report = formatBatchReport('echo ok', 30_000, Date.UTC(2026, 11, 1, 0, 0, 0), [
    { host, status: 'success', result: ok }, { host: { ...host, id: 'b', name: 'Bravo' }, status: 'failed', result: bad },
    { host: { ...host, id: 'c', name: 'Charlie' }, status: 'error', result: err }, { host: { ...host, id: 'd', name: 'Delta' }, status: 'skipped' },
  ]);
  assert.match(report, /主机：4 台（成功 1，退出码非 0 1，出错 1，跳过 1）/);
  assert.match(report, /```sh\necho ok\n```/);
  assert.match(report, /## Alpha \(root@8\.8\.8\.8:22\)/);
  assert.match(report, /标准输出：\n```\nok\n```/);
  assert.match(report, /标准错误：\n```\nboom\n```/);
  assert.match(report, /出错，无法连接：refused/);
  assert.match(report, /## Delta[\s\S]*?已跳过/);
});
