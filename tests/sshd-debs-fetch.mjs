// 给 tests/sshd-hardening.container.mjs 准备真实 OpenSSH：容器里没有网络，装不了包，所以在宿主机上把 openssh-server 及依赖的 .deb 下载下来，
// 测试时挂进容器离线安装。清单对应 python:3.12-slim-bookworm（Debian 12）里缺的那些包。
// 用法：npm run fetch:sshd-debs [-- amd64|arm64]（默认按 Docker 的架构），文件放在 .wrangler/sshd-debs/；
// 然后 EDGESSH_CONTAINER_DEBS=.wrangler/sshd-debs npm run test:hardening:container。镜像站可用 EDGESSH_DEBIAN_MIRROR 更换。下载用 curl。
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const arch = process.argv[2] ?? (execFileSync('docker', ['info', '--format', '{{.Architecture}}'], { encoding: 'utf8' }).trim() === 'aarch64' ? 'arm64' : 'amd64');
const mirror = process.env.EDGESSH_DEBIAN_MIRROR ?? 'https://deb.debian.org/debian';
const output = join(root, '.wrangler', 'sshd-debs');
const packages = ['openssh-server', 'openssh-client', 'openssh-sftp-server', 'libwrap0', 'libnsl2', 'libtirpc3', 'procps', 'libproc2-0', 'libtinfo6', 'ucf', 'sensible-utils',
  'runit-helper', 'libpam-modules', 'libdb5.3', 'libaudit1', 'libcap-ng0', 'libedit2', 'libbsd0', 'libmd0', 'libfido2-1', 'libcbor0.8'];

const download = (url) => execFileSync('curl', ['-fsSL', '--retry', '3', '--retry-all-errors', '-m', '120', url], { maxBuffer: 64 * 1024 * 1024 });
const filenames = new Map();
for (const paragraph of gunzipSync(download(`${mirror}/dists/bookworm/main/binary-${arch}/Packages.gz`)).toString('utf8').split('\n\n')) {
  const field = (name) => paragraph.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1];
  if (field('Package') && packages.includes(field('Package')) && field('Filename')) filenames.set(field('Package'), field('Filename'));
}
const missing = packages.filter((name) => !filenames.has(name));
if (missing.length) throw new Error(`索引里找不到这些包：${missing.join(', ')}`);

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const name of packages) {
  const url = `${mirror}/${filenames.get(name)}`;
  const file = url.slice(url.lastIndexOf('/') + 1);
  await writeFile(join(output, file), download(url));
  console.log(`${name}  ${file}`);
}
console.log(`已下载 ${packages.length} 个包到 ${output}\nEDGESSH_CONTAINER_DEBS=${output} npm run test:hardening:container`);
