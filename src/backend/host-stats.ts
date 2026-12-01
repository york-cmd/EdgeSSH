export interface HostStats {
  cpuCores: number | null;
  memTotalBytes: number | null;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  /** Cloudflare 边缘到服务器 SSH 端口的 TCP 建连耗时，不代表浏览器到边缘的那一段。 */
  latencyMs: number | null;
  /** 从发起 TCP 连接到 SSH 认证完成的总耗时。 */
  connectMs: number | null;
  checkedAt: number;
  /** 最近一次采集未能取得完整数据的原因；数据齐全时不存在。 */
  error?: string;
}

export type HostSpecs = Pick<HostStats, 'cpuCores' | 'memTotalBytes' | 'diskTotalBytes' | 'diskFreeBytes'>;

const CORES_MARKER = '__EDGESSH_CORES__=';
const MEM_MARKER = '__EDGESSH_MEM__=';
const DISK_MARKER = '__EDGESSH_DISK__=';
const MAX_BYTES = Number.MAX_SAFE_INTEGER;

// 由远端登录 shell 以 exec 方式执行的一次性只读命令：核数、内存总量、根分区总量与可用量。
// 显式交给 sh 解释，不依赖用户登录 shell 的类型；标记行让解析不受登录脚本输出干扰。
// 磁盘取根分区（df -P 保证单行输出），内存统一换算成字节。
// 刻意不用 awk：旧版 bash（macOS 自带的 3.2）会在命令替换里对 {a,b} 做花括号展开，破坏带逗号的 awk 程序。
export const HOST_STATS_COMMAND = `LC_ALL=C LANG=C sh -c 'printf "__EDGESSH_CORES__=%s\\n" "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null)"; if [ -r /proc/meminfo ]; then m=$(grep "^MemTotal:" /proc/meminfo | tr -s " " | cut -d" " -f2); printf "__EDGESSH_MEM__=%s\\n" "$(( \${m:-0} * 1024 ))"; else m=$(sysctl -n hw.memsize 2>/dev/null || sysctl -n hw.physmem 2>/dev/null || sysctl -n hw.realmem 2>/dev/null); printf "__EDGESSH_MEM__=%s\\n" "$m"; fi; set -- $(df -Pk / 2>/dev/null | tail -n 1 | tr -s " "); printf "__EDGESSH_DISK__=%s %s\\n" "$(( \${2:-0} * 1024 ))" "$(( \${4:-0} * 1024 ))"'`;

function count(value: string | undefined, allowZero = false): number | null {
  const text = (value ?? '').trim();
  if (!/^\d{1,16}$/.test(text)) return null;
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number > MAX_BYTES || (!allowZero && number === 0)) return null;
  return number;
}

export function emptyHostSpecs(): HostSpecs {
  return { cpuCores: null, memTotalBytes: null, diskTotalBytes: null, diskFreeBytes: null };
}

export function hasHostSpecs(specs: HostSpecs): boolean {
  return Object.values(specs).some((value) => value !== null);
}

export function parseHostSpecs(output: string): HostSpecs {
  const specs = emptyHostSpecs();
  for (const line of output.split(/\r?\n/)) {
    const value = line.trim();
    if (value.startsWith(CORES_MARKER)) specs.cpuCores = count(value.slice(CORES_MARKER.length));
    else if (value.startsWith(MEM_MARKER)) specs.memTotalBytes = count(value.slice(MEM_MARKER.length));
    else if (value.startsWith(DISK_MARKER)) {
      const [total, free] = value.slice(DISK_MARKER.length).trim().split(/\s+/);
      specs.diskTotalBytes = count(total);
      specs.diskFreeBytes = count(free, true);
    }
  }
  // 某些文件系统的「可用」会略大于总量（预留块口径不同），展示时按总量封顶。
  if (specs.diskFreeBytes !== null && specs.diskTotalBytes !== null && specs.diskFreeBytes > specs.diskTotalBytes) {
    specs.diskFreeBytes = specs.diskTotalBytes;
  }
  if (specs.diskTotalBytes === null) specs.diskFreeBytes = null;
  return specs;
}
