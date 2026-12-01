import type { HostStats } from './cloud-api';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

export type HostStatTone = 'good' | 'fair' | 'poor' | 'error';

export interface HostStatSegment {
  kind: 'latency' | 'cpu' | 'memory' | 'disk' | 'error';
  text: string;
  tone?: HostStatTone;
  title?: string;
  /** 磁盘已用百分比（0–100），供进度条使用。 */
  percent?: number;
}

/** 1024 进制，与 free -h / df -h 以及 VPS 套餐标称的口径一致。 */
export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? String(value) : value.toFixed(value >= 100 ? 0 : digits)} ${UNITS[unit]}`;
}

export function latencyTone(ms: number | null): HostStatTone | undefined {
  if (ms === null) return undefined;
  return ms < 150 ? 'good' : ms < 300 ? 'fair' : 'poor';
}

export function formatCheckedAt(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** 把一份采集结果拆成面板上逐项展示的片段；缺什么就不显示什么。 */
export function describeHostStats(stats: HostStats | null | undefined): HostStatSegment[] {
  if (!stats) return [];
  const segments: HostStatSegment[] = [];
  const checked = formatCheckedAt(stats.checkedAt);
  const suffix = checked ? `（采集于 ${checked}）` : '';
  if (stats.latencyMs !== null) {
    segments.push({
      kind: 'latency', text: `延迟 ${stats.latencyMs} ms`, tone: latencyTone(stats.latencyMs),
      title: [`Cloudflare 边缘到服务器 SSH 端口的 TCP 建连时间`, stats.connectMs !== null ? `SSH 认证完成耗时 ${stats.connectMs} ms` : '', checked].filter(Boolean).join(' · '),
    });
  }
  if (stats.cpuCores !== null) segments.push({ kind: 'cpu', text: `${stats.cpuCores} 核`, title: `CPU 逻辑核心数${suffix}` });
  if (stats.memTotalBytes !== null) segments.push({ kind: 'memory', text: `${formatBytes(stats.memTotalBytes)} 内存`, title: `内存总量${suffix}` });
  if (stats.diskTotalBytes !== null) {
    const free = stats.diskFreeBytes ?? 0;
    const percent = Math.round((1 - free / stats.diskTotalBytes) * 100);
    segments.push({
      kind: 'disk', text: `磁盘可用 ${formatBytes(free)} / ${formatBytes(stats.diskTotalBytes)}`, percent,
      title: `根分区：已用 ${formatBytes(stats.diskTotalBytes - free)}，可用 ${formatBytes(free)}，共 ${formatBytes(stats.diskTotalBytes)}（${percent}% 已用）${suffix}`,
    });
  }
  if (stats.error) segments.push({ kind: 'error', text: stats.error, tone: 'error' });
  return segments;
}
