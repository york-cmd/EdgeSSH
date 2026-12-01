// 「关闭密码登录」的远端脚本要在服务器上改 sshd 配置，单测只能用替身，所以这里把它放进 Debian 容器里以 root 身份实跑：
// 默认用伪造的 sshd_config、sshd 桩和一个假扮 sshd 的常驻进程（给重载用）；设了 EDGESSH_CONTAINER_DEBS（npm run fetch:sshd-debs 准备的
// openssh-server 及依赖 .deb 目录）就离线装上真实 OpenSSH，最后用真 sshd 和真实的密码 / 密钥登录再验一遍。
// 不在 CI 里跑：需要 Docker，用 npm run test:hardening:container 手动执行；镜像可用 EDGESSH_CONTAINER_IMAGE 换成别的 Debian 系镜像。
import { build } from 'esbuild';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const image = process.env.EDGESSH_CONTAINER_IMAGE ?? 'python:3.12-slim-bookworm';
const debs = process.env.EDGESSH_CONTAINER_DEBS;
const bundle = await build({ stdin: { contents: "export * from './src/accounts/host-key-login.ts';", resolveDir: root, loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', write: false });
const { hardenCommand, deployCommand } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const directory = await mkdtemp(join(tmpdir(), 'edgessh-hardening-'));
try {
  for (const action of ['apply', 'revert', 'cancel']) await writeFile(join(directory, `${action}.txt`), hardenCommand(action));
  // 真实登录那一节在容器里现场生成密钥，再把部署命令里占位的公钥（Base64）替换掉。
  await writeFile(join(directory, 'deploy.txt'), deployCommand('ssh-ed25519 AAAA'));
  // 夹具复制进临时目录，Docker 只挂载这一个目录（有 .deb 时再挂一个只读的 /debs）。
  await writeFile(join(directory, 'run.sh'), await readFile(join(root, 'tests/fixtures/sshd-hardening.sh')));
  const child = spawn('docker', ['run', '--rm', '--network', 'none', '--user', 'root', '-v', `${directory}:/t`, ...(debs ? ['-v', `${debs}:/debs:ro`] : []), image, 'sh', '/t/run.sh'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on('close', (status, signal) => resolve(status ?? `signal ${signal}`)));
  console.log(output);
  console.log(code === 0 ? `container hardening checks passed${debs ? ' (with real OpenSSH)' : ' (sshd stubbed; set EDGESSH_CONTAINER_DEBS to use real OpenSSH)'}` : `container hardening checks FAILED (exit ${code})`);
  process.exit(code === 0 ? 0 : 1);
} finally {
  await rm(directory, { recursive: true, force: true });
}
