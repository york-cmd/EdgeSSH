// 批量执行页的纯逻辑：不依赖 DOM，便于单测；只用可擦除的 TypeScript 语法，Node 可直接加载。

export interface BatchHost {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  hasCredential: boolean;
  fingerprint: string;
  note?: string;
}

export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  latencyMs: number | null;
  connectMs: number | null;
  /** 连接或认证阶段的失败；有它时输出为空。 */
  failure?: { kind: string; message?: string };
}

export type ExecStatus = 'pending' | 'running' | 'success' | 'failed' | 'error' | 'skipped';

export type HostEligibility = { ok: true } | { ok: false; reason: string };

/** 没保存凭据，或者还没在终端里确认过主机指纹的主机，不参与批量执行。 */
export function eligibility(host: Pick<BatchHost, 'hasCredential' | 'fingerprint'>): HostEligibility {
  if (!host.hasCredential) return { ok: false, reason: '未保存凭据' };
  if (!host.fingerprint) return { ok: false, reason: '未记录主机指纹，先在终端连接一次' };
  return { ok: true };
}

const FAILURE_TEXT: Record<string, string> = {
  resolve: '地址无法解析',
  credentials: '已保存的连接信息不可用',
  no_credentials: '未保存凭据',
  host_key_unpinned: '尚未记录主机指纹，请先在终端连接一次并确认指纹',
  dial: '无法连接',
  host_key_changed: '主机指纹与记录不一致，已拒绝执行',
  timeout: '执行超时',
  session: '连接失败',
  closed_early: '连接在命令返回前被关闭',
  request: '请求被拒绝',
};

export function describeFailure(failure: NonNullable<ExecResult['failure']>): string {
  const text = FAILURE_TEXT[failure.kind] ?? '执行失败';
  return failure.message ? `${text}：${failure.message}` : text;
}

/** 进行中或等待中的行在拿到结果后由此归类；已跳过的行没有归类。 */
export function statusOf(status: ExecStatus, result?: ExecResult): 'success' | 'failed' | 'error' | null {
  if (status === 'success' || status === 'failed' || status === 'error') return status;
  if (!result) return null;
  if (result.failure) return 'error';
  return result.exitCode === 0 ? 'success' : 'failed';
}

export const STATUS_LABEL: Record<ExecStatus, string> = {
  pending: '等待', running: '执行中', success: '成功', failed: '退出码非 0', error: '出错', skipped: '已跳过',
};

/** 常见的高风险写法，只在确认框里做提醒，不阻止执行。 */
const RISKY: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\brm\s+(?:-[a-z]*[rf][a-z]*\s+)+(?:\/(?![\w.-])|\/\*|~(?![\w.-])|~\/?\*|\*(?![\w.-])|\.(?:\/\*)?\s*$)/i, label: '递归删除根目录、家目录或通配符' },
  { pattern: /\bmkfs(\.[a-z0-9]+)?\b/i, label: '格式化文件系统' },
  { pattern: /\bdd\s+if=/i, label: 'dd 底层写盘' },
  { pattern: /\b(shutdown|reboot|poweroff|halt)\b|\binit\s+[06]\b/i, label: '关机或重启' },
  { pattern: /\bchmod\s+(-[a-z]*R[a-z]*\s+)?0?777\b/i, label: '放开全部权限' },
  { pattern: /\b(chown|chmod)\s+-[a-z]*r/i, label: '递归修改属主或权限' },
  { pattern: /\b(curl|wget)\b[^|\n]*\|\s*(ba|z|da)?sh\b/i, label: '下载脚本后直接执行' },
  { pattern: /\b(userdel|usermod|groupdel|passwd)\b/i, label: '修改账号' },
  { pattern: /\bsystemctl\s+(stop|disable|mask|isolate)\b|\bservice\s+\S+\s+stop\b/i, label: '停止或禁用服务' },
  { pattern: /\b(killall|pkill)\b|\bkill\s+-9\b|\bkill\s+-KILL\b/i, label: '批量或强制结束进程' },
  { pattern: /\bdocker\s+(rm|rmi|system\s+prune|compose\s+down)\b/i, label: '删除容器或清理 Docker' },
  { pattern: /\bDROP\s+(TABLE|DATABASE|SCHEMA)\b|\bTRUNCATE\b|\bDELETE\s+FROM\b(?![^\n;]*\bWHERE\b)/i, label: '删除数据表或数据' },
  { pattern: /\bcrontab\s+-r\b/i, label: '清空计划任务' },
  { pattern: /\b(iptables\s+-F|ufw\s+disable|firewall-cmd\s+--permanent\s+--remove)|\bsed -i .*\/etc\/(passwd|shadow|sudoers|fstab)\b/i, label: '关闭防火墙或改系统文件' },
];

export function riskyReasons(command: string): string[] {
  return RISKY.filter((item) => item.pattern.test(command)).map((item) => item.label);
}

/** 最多同时跑 limit 台；shouldCancel() 为真后不再启动新的主机，剩余的标记为 skipped。 */
export async function runWithConcurrency<T, R>(
  items: T[], limit: number, worker: (item: T) => Promise<R>, shouldCancel: () => boolean,
): Promise<Array<{ item: T; result?: R; skipped: boolean }>> {
  const queue = items.map((item, index) => ({ item, index }));
  const slots: Array<{ item: T; result?: R; skipped: boolean }> = new Array(items.length);
  const runner = async (): Promise<void> => {
    while (queue.length) {
      const next = queue.shift()!;
      if (shouldCancel()) { slots[next.index] = { item: next.item, skipped: true }; continue; }
      const result = await worker(next.item);
      slots[next.index] = { item: next.item, result, skipped: false };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => runner()));
  return slots;
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

/** 导出用的文本报告：先汇总，再逐台列出元信息与输出。 */
export function formatBatchReport(command: string, timeoutMs: number, startedAt: number, rows: Array<{ host: BatchHost; status: ExecStatus; result?: ExecResult }>): string {
  const lines: string[] = [];
  const time = new Date(startedAt).toLocaleString('zh-CN', { hour12: false });
  const counts = { success: 0, failed: 0, error: 0, skipped: 0 };
  for (const row of rows) { const status = statusOf(row.status, row.result); if (status) counts[status] += 1; else if (row.status === 'skipped') counts.skipped += 1; }
  lines.push(`# 批量执行报告`, '', `- 时间：${time}`, `- 主机：${rows.length} 台（成功 ${counts.success}，退出码非 0 ${counts.failed}，出错 ${counts.error}，跳过 ${counts.skipped}）`,
    `- 超时：${timeoutMs / 1000} 秒`, '', '## 命令', '', '```sh', command, '```', '');
  for (const row of rows) {
    const { host, result } = row;
    const status = statusOf(row.status, row.result);
    lines.push(`## ${host.name} (${host.username}@${host.host}:${host.port})`, '');
    if (row.status === 'skipped') { lines.push('已跳过', ''); continue; }
    if (!result) { lines.push('没有结果', ''); continue; }
    lines.push(`- 状态：${status ? STATUS_LABEL[status] : STATUS_LABEL[row.status]}${result.failure ? `，${describeFailure(result.failure)}` : ''}`);
    lines.push(`- 退出码：${result.exitCode === null ? '无' : result.exitCode}${result.signal ? `，信号 ${result.signal}` : ''}　耗时：${formatDuration(result.durationMs)}`);
    if (result.stdoutTruncated || result.stderrTruncated) lines.push('- 输出过长，已截断');
    lines.push('');
    // 输出末尾的换行去掉，否则代码块里会多出一个空行。
    if (result.stdout) lines.push('标准输出：', '```', result.stdout.replace(/\n+$/, ''), '```', '');
    if (result.stderr) lines.push('标准错误：', '```', result.stderr.replace(/\n+$/, ''), '```', '');
  }
  return lines.join('\n');
}
