// 「切换为密钥登录」对真实 SSH 服务的集成验证：用独立的 ssh2 测试服务，HOME 指向临时目录，不碰本机的 ~/.ssh。
// 不在 CI 里跑：需要 ssh-keygen 与 cli/ 目录的开发依赖（npm --prefix cli ci），用 npm run test:key-login:ssh 手动执行。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm, stat, mkdir } from 'node:fs/promises';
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
  stdin: {
    contents: "export * from './src/backend/host-exec.ts'; export * from './src/backend/host-stats-session.ts'; export * from './src/accounts/crypto.ts'; export * from './src/accounts/host-key-login.ts';",
    resolveDir: root, loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { runHostExec, execWithSession, encryptHost, deployCommand, EXEC_MAX_OUTPUT_BYTES } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const keygen = async (directory, name) => {
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', join(directory, name), '-q', '-C', `edgessh-test-${name}`], { stdio: 'ignore' });
  return { privateKey: await readFile(join(directory, name), 'utf8'), publicKey: (await readFile(`${join(directory, name)}.pub`, 'utf8')).replace(/\s+$/, '') };
};

test('deploying a public key over a real SSH connection: authorized_keys, permissions, idempotency and key login', { skip: process.platform === 'win32', timeout: 90_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-keylogin-'));
  // 测试服务的 exec 用本进程的环境变量起 sh，所以把 HOME 指到临时目录，部署脚本写不到真实的 ~/.ssh。
  const home = join(directory, 'home');
  await mkdir(home, { recursive: true });
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  const hostKey = join(directory, 'host-key');
  execFileSync('ssh-keygen', ['-t', 'ecdsa', '-b', '256', '-N', '', '-f', hostKey], { stdio: 'ignore' });
  const sshServer = await sshFixture(await readFile(hostKey), directory);
  const sshPort = sshServer.port;

  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(await readFile(join(root, 'migrations/0001_accounts.sql'), 'utf8'));
  sqlite.exec(await readFile(join(root, 'migrations/0005_keychain.sql'), 'utf8'));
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
  const encryptionKey = Buffer.alloc(32, 61).toString('base64');
  const env = { ENCRYPTION_KEY: encryptionKey, DB: { prepare } };
  const existing = await keygen(directory, 'existing');
  const added = await keygen(directory, 'added');
  const base = { name: 'fixture', group: 'test', host: '8.8.8.8', port: sshPort, username: 'root', authMethod: 'publickey', privateKey: existing.privateKey, initialCommand: '', termType: 'xterm', encoding: 'utf-8', fingerprint: '' };
  const insertHost = async (payload, id = randomUUID()) => {
    sqlite.prepare('INSERT INTO hosts(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)').run(id, 'owner', await encryptHost({ ...base, ...payload }, encryptionKey, 'owner', id), Date.now());
    return id;
  };

  const tcp = new Set();
  const dial = async () => {
    const connection = createConnection(sshPort, '127.0.0.1'); tcp.add(connection); connection.on('close', () => tcp.delete(connection));
    await once(connection, 'connect');
    return { socket: { readable: Readable.toWeb(connection), writable: Writable.toWeb(connection), close() { connection.destroy(); } }, latencyMs: 1 };
  };
  const deps = { dial, exec: execWithSession };
  const strict = (command, timeoutMs = 30_000) => ({ command, timeoutMs, requirePinnedHostKey: true, allowLatencyOnly: false, maxOutputBytes: EXEC_MAX_OUTPUT_BYTES });
  const mode = async path => ((await stat(path)).mode & 0o777).toString(8);

  try {
    let fingerprint;
    await t.test('learn the server host key with the lenient policy', async () => {
      const learned = await runHostExec(env, 'owner', await insertHost({}), { ...strict('true'), requirePinnedHostKey: false }, deps);
      assert.equal(learned.failure, undefined); assert.match(learned.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
      fingerprint = learned.fingerprint;
    });
    const pinned = await insertHost({ fingerprint });
    const authorizedKeys = join(home, '.ssh', 'authorized_keys');

    await t.test('deploy creates ~/.ssh/authorized_keys with the right permissions and exactly one line', async () => {
      const publicKey = added.publicKey;
      const outcome = await runHostExec(env, 'owner', pinned, strict(deployCommand(publicKey)), deps);
      assert.equal(outcome.failure, undefined); assert.equal(outcome.exitCode, 0); assert.equal(outcome.stdout, '1\n');
      assert.equal(await readFile(authorizedKeys, 'utf8'), `${publicKey}\n`);
      assert.equal(await mode(join(home, '.ssh')), '700');
      assert.equal(await mode(authorizedKeys), '600');
    });
    await t.test('deploying the same key again does not duplicate the line', async () => {
      const outcome = await runHostExec(env, 'owner', pinned, strict(deployCommand(added.publicKey)), deps);
      assert.equal(outcome.exitCode, 0); assert.equal(outcome.stdout, '1\n');
      assert.equal(await readFile(authorizedKeys, 'utf8'), `${added.publicKey}\n`);
    });
    await t.test('deploying a second key appends it and keeps the first', async () => {
      const third = await keygen(directory, 'third');
      await runHostExec(env, 'owner', pinned, strict(deployCommand(third.publicKey)), deps);
      assert.equal(await readFile(authorizedKeys, 'utf8'), `${added.publicKey}\n${third.publicKey}\n`);
    });
    await t.test('the deployed key can log in through the credential override', async () => {
      const keychainId = randomUUID();
      sqlite.prepare('INSERT INTO keychain(id, account_id, encrypted_payload, updated_at) VALUES (?, ?, ?, ?)')
        .run(keychainId, 'owner', await encryptHost({ name: 'added', privateKey: added.privateKey, publicKey: added.publicKey, fingerprint: 'x' }, encryptionKey, 'owner', `keychain:${keychainId}`), Date.now());
      const outcome = await runHostExec(env, 'owner', pinned, { ...strict('echo hello-from-new-key'), credential: { keychainId } }, deps);
      assert.equal(outcome.failure, undefined); assert.equal(outcome.stdout, 'hello-from-new-key\n');
    });
    await t.test('a host without a recorded fingerprint is refused before any deployment', async () => {
      const outcome = await runHostExec(env, 'owner', await insertHost({ fingerprint: '' }), strict(deployCommand(added.publicKey)), deps);
      assert.deepEqual(outcome.failure, { kind: 'host_key_unpinned' });
    });
    await t.test('malformed public keys never reach the server', () => {
      for (const bad of ['', 'ssh-ed25519 abc\n', 'ssh-ed25519 AAAA; rm -rf /', 'ssh-rsa AAAA\nwhoami']) assert.throws(() => deployCommand(bad), /公钥格式无效/, JSON.stringify(bad));
    });
    await t.test('no SSH socket leaks', async () => {
      for (let i = 0; tcp.size && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(tcp.size, 0);
    });
  } finally {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    for (const socket of tcp) socket.destroy();
    sqlite.close(); await sshServer.close(); await rm(directory, { recursive: true, force: true });
  }
});
