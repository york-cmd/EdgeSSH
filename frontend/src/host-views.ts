import type { CloudHost } from './cloud-api';

export type HostView = 'all' | 'favorite' | 'recent' | 'frequent';

export const HOST_VIEWS: ReadonlyArray<{ id: HostView; label: string; hint: string; empty: string }> = [
  { id: 'all', label: '全部', hint: '按分组浏览全部主机', empty: '没有主机' },
  { id: 'favorite', label: '收藏', hint: '手动加星标的主机', empty: '还没有收藏的主机' },
  { id: 'recent', label: '最近', hint: '30 天内连接过的主机，最近连接的排在前面', empty: '最近 30 天没有连接记录' },
  { id: 'frequent', label: '常用', hint: '10 天内连接 2 次以上的主机，连接多的排在前面', empty: '最近 10 天没有连接 2 次以上的主机' },
];

const RECENT_DAYS = 30;
const FREQUENT_DAYS = 10;
const FREQUENT_MIN_CONNECTS = 2;

export function recentConnectCount(host: CloudHost, now = Date.now(), days = FREQUENT_DAYS): number {
  return (host.connectLog ?? []).filter((timestamp) => timestamp > now - days * 24 * 60 * 60 * 1000).length;
}

export function matchesHostView(host: CloudHost, view: HostView, now = Date.now()): boolean {
  switch (view) {
    case 'favorite': return host.favorite === true;
    case 'recent': return host.lastConnectedAt !== null && host.lastConnectedAt !== undefined && host.lastConnectedAt > now - RECENT_DAYS * 24 * 60 * 60 * 1000;
    case 'frequent': return recentConnectCount(host, now) >= FREQUENT_MIN_CONNECTS;
    default: return true;
  }
}

/** 快捷视图不按分组排列，直接按该视图的口径排序；「全部」保持原有顺序。 */
export function sortForHostView(hosts: CloudHost[], view: HostView, now = Date.now()): CloudHost[] {
  if (view === 'recent') return [...hosts].sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0));
  if (view === 'frequent') return [...hosts].sort((a, b) => recentConnectCount(b, now) - recentConnectCount(a, now) || (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0));
  return hosts;
}
