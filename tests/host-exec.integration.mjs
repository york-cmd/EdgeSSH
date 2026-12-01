// 服务端代为执行（面板采集与批量执行共用的底座）对真实 SSH 服务的集成验证，使用独立的 ssh2 测试服务。
// 不在 CI 里跑：需要 ssh-keygen 与 cli/ 目录的开发依赖（npm --prefix cli ci），用 npm run test:exec:ssh 手动执行。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { sshFixture } from './fixtures/cli-ssh-server.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({
  stdin: { contents: "export * from './src/backend/host-exec.ts'; export * from './src/backend/host-stats-session.ts'; export * from './src/accounts/crypto.ts';", resolveDir: root, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { runHostExec, execWithSession, encryptHost, EXEC_MAX_OUTPUT_BYTES } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('server-side exec against a real SSH server: output streams, multi-line commands, limits and host-key policy', { skip: process.platform === 'win32', timeout: 90_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-exec-'));
  const key = join(directory, 'user-key'), hostKey = join(directory, 'host-key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key], { stdio: 'ignore' });
  execFileSync('ssh-keygen', ['-t', 'ecdsa', '-b', '256', '-N', '', '-f', hostKey], { stdio: 'ignore' });
  const sshServer = await sshFixture(await readFile(hostKey), directory);
  const sshPort = sshServer.port;
  const privateKey = await readFile(key, 'utf8');

  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(await readFile(join(root, 'migrations/0001_accounts.sql'), 'utf8'));
  const prepare = sql => {
    let params = []; const query = sqlite.prepare(sql);
    const statement = {
      bind(...values) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const encryptionKey = Buffer.alloc(32, 41).toString('base64');
  const env = { ENCRYPTION_KEY: encryptionKey, DB: { prepare } };
  const base = { name: 'fixture', group: 'test', host: '8.8.8.8', port: sshPort, username: 'root', authMethod: 'publickey', privateKey, initialCommand: '', termType: 'xterm', encoding: 'utf-8', fingerprint: '' };
  const insertHost = async (payload, id = randomUUID()) => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)').run(id, 'owner', await encryptHost({ ...base, ...payload }, encryptionKey, 'owner', id), Date.now());
    return id;
  };

  // 地址校验只认公网 IP 字面量，拨号这里一律连到本地测试服务。
  const tcp = new Set();
  let dials = 0;
  const dial = async () => {
    dials += 1;
    const started = Date.now();
    const connection = createConnection(sshPort, '127.0.0.1'); tcp.add(connection); connection.on('close', () => tcp.delete(connection));
    await once(connection, 'connect');
    return { socket: { readable: Readable.toWeb(connection), writable: Writable.toWeb(connection), close() { connection.destroy(); } }, latencyMs: Date.now() - started };
  };
  const deps = { dial, exec: execWithSession };
  const strict = (command, timeoutMs = 30_000) => ({ command, timeoutMs, requirePinnedHostKey: true, allowLatencyOnly: false, maxOutputBytes: EXEC_MAX_OUTPUT_BYTES });
  const settled = async () => { for (let i = 0; tcp.size && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20)); return tcp.size === 0; };

  try {
    await t.test('a first-seen host key is learned with the lenient policy and the socket is released', async () => {
      const learned = await runHostExec(env, 'owner', await insertHost({}), { ...strict('true'), requirePinnedHostKey: false }, deps);
      assert.equal(learned.failure, undefined); assert.equal(learned.exitCode, 0);
      assert.match(learned.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
      await writeFile(join(directory, 'fingerprint'), learned.fingerprint);
      assert.ok(await settled());
    });
    const fingerprint = (await readFile(join(directory, 'fingerprint'), 'utf8')).trim();
    const pinned = await insertHost({ fingerprint });

    await t.test('stdout, stderr and the exit code come back separately', async () => {
      const outcome = await runHostExec(env, 'owner', pinned, strict("printf 'out\\n'; printf 'err\\n' >&2; exit 3"), deps);
      assert.equal(outcome.failure, undefined); assert.equal(outcome.fingerprint, undefined);
      assert.deepEqual([outcome.exitCode, outcome.signal, outcome.stdout, outcome.stderr], [3, null, 'out\n', 'err\n']);
      assert.equal(typeof outcome.connectMs, 'number'); assert.equal(typeof outcome.latencyMs, 'number');
    });
    await t.test('multi-line commands and commands near the size limit run as one script', async () => {
      const script = await runHostExec(env, 'owner', pinned, strict('for i in 1 2 3; do\n  echo "line $i"\ndone\nuname -s'), deps);
      assert.equal(script.failure, undefined); assert.equal(script.exitCode, 0);
      assert.equal(script.stdout, `line 1\nline 2\nline 3\n${process.platform === 'darwin' ? 'Darwin' : 'Linux'}\n`);
      const big = await runHostExec(env, 'owner', pinned, strict(`: '${'x'.repeat(20_000)}'\necho big-ok`), deps);
      assert.equal(big.failure, undefined); assert.equal(big.stdout, 'big-ok\n');
    });
    await t.test('output over the cap keeps the head and is flagged as truncated', async () => {
      const outcome = await runHostExec(env, 'owner', pinned, strict('seq 1 200000'), deps);
      assert.equal(outcome.exitCode, 0); assert.equal(outcome.stdoutTruncated, true);
      assert.ok(outcome.stdout.length <= EXEC_MAX_OUTPUT_BYTES + 4096);
      assert.equal(outcome.stderrTruncated, false);
    });
    await t.test('a command that overruns the timeout is cut off and reported', async () => {
      const outcome = await runHostExec(env, 'owner', pinned, strict('sleep 6', 1000), deps);
      assert.deepEqual(outcome.failure, { kind: 'session', message: 'CLI session timed out' });
      assert.equal(outcome.exitCode, null); assert.ok(outcome.durationMs < 4000);
    });
    await t.test('a missing or changed host key is refused before any connection is made', async () => {
      const before = dials;
      assert.deepEqual((await runHostExec(env, 'owner', await insertHost({ fingerprint: '' }), strict('true'), deps)).failure, { kind: 'host_key_unpinned' });
      assert.equal(dials, before);
      const changed = await runHostExec(env, 'owner', await insertHost({ fingerprint: `SHA256:${'A'.repeat(43)}` }), strict('echo should-not-run > sentinel'), deps);
      assert.deepEqual(changed.failure, { kind: 'host_key_changed' }); assert.equal(changed.stdout, '');
      await assert.rejects(readFile(join(directory, 'sentinel')), { code: 'ENOENT' });
    });
    await t.test('no SSH socket leaks', async () => assert.ok(await settled()));
  } finally {
    for (const socket of tcp) socket.destroy();
    sqlite.close(); await sshServer.close(); await rm(directory, { recursive: true, force: true });
  }
});
