import { demoApiResult } from './demo-hosts';
import type { ExecResult } from './batch-logic';

export interface HostLocation {
  ip?: string; city: string; region?: string; country: string; countryCode: string; latitude: number; longitude: number;
}

export interface HostSystemInfo {
  family: 'linux' | 'darwin' | 'freebsd' | 'windows' | 'unknown';
  distribution: string;
  name: string;
  version: string;
  architecture: string;
}

/** 面板展示用的采集快照，由 Worker 侧探测后写入，浏览器只读。 */
export interface HostStats {
  cpuCores: number | null;
  memTotalBytes: number | null;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  latencyMs: number | null;
  connectMs: number | null;
  checkedAt: number;
  error?: string;
}

export interface CloudHost {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  keychainId?: string;
  jumpHostId?: string;
  initialCommand: string;
  termType: string;
  encoding: string;
  fingerprint: string;
  location: HostLocation | null;
  system: HostSystemInfo | null;
  stats?: HostStats | null;
  favorite?: boolean;
  note?: string;
  /** 最近一次连接与近期连接时间戳，由浏览器在连接前上报（touch）。 */
  lastConnectedAt?: number | null;
  connectLog?: number[];
  /** 「切换为密钥登录」时顺带关闭了服务器密码登录的时间。 */
  passwordLoginDisabledAt?: number | null;
  hasCredential: boolean;
  updatedAt: number;
}

export interface Credentials { password?: string; privateKey?: string; keychainId?: string; keyPassphrase?: string }
export type HostInput = Omit<CloudHost, 'id' | 'location' | 'system' | 'stats' | 'favorite' | 'lastConnectedAt' | 'connectLog' | 'passwordLoginDisabledAt' | 'hasCredential' | 'updatedAt'> & Credentials;

export class APIError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has('demo')) {
    const result = demoApiResult(path, method);
    if (result !== undefined) return result as T;
  }
  const response = await fetch(path, {
    method, credentials: 'same-origin', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.headers.get('Content-Type')?.includes('application/json')) {
    window.dispatchEvent(new Event('auth-required'));
    throw new APIError('登录已过期，请重新登录。', 401);
  }
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('auth-required'));
    throw new APIError(typeof data.error === 'string' ? data.error : '请求失败，请重试。', response.status);
  }
  return data as T;
}

export const listHosts = async (): Promise<CloudHost[]> => (await api<{ hosts: CloudHost[] }>('/api/hosts')).hosts;
export const hostCredentials = (id: string, jumpHostId?: string): Promise<Credentials> =>
  api(`/api/hosts/${id}/credentials`, 'POST', jumpHostId ? { jumpHostId } : undefined);
export const refreshHostLocation = async (id: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/location`, 'POST')).host;
export const updateHostSystem = async (id: string, system: HostSystemInfo): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/system`, 'POST', system)).host;
/** 让 Worker 用已保存凭据探测一次延迟、核数、内存与根分区用量，返回更新后的主机。 */
export const probeHostStats = async (id: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/stats`, 'POST')).host;
/** 改星标或备注；只提交变化的字段。 */
export const setHostMeta = async (id: string, patch: { favorite?: boolean; note?: string | null }): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/meta`, 'POST', patch)).host;
/** 连接前上报一次，用于「最近」「常用」视图。 */
export const touchHost = async (id: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(`/api/hosts/${id}/touch`, 'POST')).host;
/** 让 Worker 用已保存凭据以非交互方式执行一条命令；连不上、认证失败等放在结果的 failure 里。 */
export const execHost = async (id: string, command: string, timeoutMs: number): Promise<ExecResult> =>
  (await api<{ result: ExecResult }>(`/api/hosts/${id}/exec`, 'POST', { command, timeoutMs })).result;
/** 「切换为密钥登录」的报告。失败时 switched 为 false、host 未改动，error 说明卡在哪一步。 */
export interface KeyLoginReport {
  switched: boolean;
  passwordLoginDisabled: boolean;
  steps: Array<{ step: string; ok: boolean; message?: string }>;
  error?: string;
  host: CloudHost;
  key?: { id: string; name: string; publicKey: string };
}
export const switchToKeyLogin = async (id: string, options: { keychainId?: string; disablePasswordLogin: boolean }): Promise<KeyLoginReport> =>
  api<KeyLoginReport>(`/api/hosts/${id}/key-login`, 'POST', options);
export const saveHost = async (input: HostInput, id?: string): Promise<CloudHost> =>
  (await api<{ host: CloudHost }>(id ? `/api/hosts/${id}` : '/api/hosts', id ? 'PUT' : 'POST', input)).host;
export const removeHost = (id: string): Promise<{ ok: boolean }> => api(`/api/hosts/${id}`, 'DELETE');

export interface KeychainKey { id: string; name: string; publicKey: string; fingerprint: string; updatedAt: number }
export interface KeychainInput { name: string; privateKey?: string; publicKey?: string; generate?: boolean; passphrase?: string }
export const listKeychain = async (): Promise<KeychainKey[]> => (await api<{ keys: KeychainKey[] }>('/api/keychain')).keys;
export const saveKeychainKey = async (input: KeychainInput, id?: string): Promise<KeychainKey> =>
  (await api<{ key: KeychainKey }>(id ? `/api/keychain/${id}` : '/api/keychain', id ? 'PUT' : 'POST', input)).key;
export const removeKeychainKey = (id: string): Promise<{ ok: boolean }> => api(`/api/keychain/${id}`, 'DELETE');
/** 导出私钥：加密私钥会附带口令，否则下载的文件无法使用。 */
export const exportKeychainKey = (id: string): Promise<{ privateKey: string; passphrase?: string }> => api(`/api/keychain/${id}/private-key`, 'POST');
export const generateKeychainKey = (): Promise<{ privateKey: string; publicKey: string }> => api('/api/keychain/generate', 'POST', {});
