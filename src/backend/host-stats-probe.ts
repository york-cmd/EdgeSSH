import { parseConnectMessage, type Env, type SSHConnectionConfig } from '../types';
import { decryptHost } from '../accounts/crypto';
import { readKeychainKey } from '../accounts/keychain';
import { APIError } from '../accounts/http';
import type { HostPayload } from '../accounts/hosts';
import { assertPublicTarget } from './security';
import { HOST_STATS_COMMAND, emptyHostSpecs, hasHostSpecs, parseHostSpecs, type HostStats } from './host-stats';

/** 一次探测的整体上限；会话自身还有更短的 lifetimeTimer。 */
const PROBE_WALL_TIMEOUT_MS = 45_000;
const PROBE_SESSION_TIMEOUT_MS = 25_000;
const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

export interface ProbeDialResult { socket: Socket; latencyMs: number }
export type ProbeDial = (addresses: string[], port: number) => Promise<ProbeDialResult>;

export interface ProbeSession {
  /** 会话结束（任何原因）后 resolve；建立失败时 reject。 */
  done: Promise<void>;
  /** 向会话发送控制报文，目前只有主机指纹决定。 */
  respond(frame: string): Promise<void>;
  /** 立即关闭底层连接并清理定时器，可重复调用。 */
  close(): void;
}
export type ProbeExec = (socket: Socket, config: SSHConnectionConfig, onMessage: (frame: string) => void) => ProbeSession;

export interface ProbeDependencies { dial: ProbeDial; exec: ProbeExec }
export interface HostProbeResult { stats: HostStats; fingerprint?: string }

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').slice(0, 200);
}

/**
 * 用主机已保存的连接信息拼出 exec 探测配置；没有可用凭据时返回 null（只测延迟）。
 * 指纹沿用主机记录：已记录时只接受同一把钥匙，未记录时由调用方决定是否首次信任。
 */
export function buildProbeConfig(payload: HostPayload): SSHConnectionConfig | null {
  const credential = payload.authMethod === 'password'
    ? (payload.password === undefined ? null : { password: payload.password })
    : payload.keychainId ? { keychainId: payload.keychainId }
      : payload.privateKey ? { privateKey: payload.privateKey } : null;
  if (!credential) return null;
  return parseConnectMessage({
    type: 'connect', host: payload.host, port: payload.port, username: payload.username, authMethod: payload.authMethod,
    ...credential, ...(payload.keyPassphrase ? { keyPassphrase: payload.keyPassphrase } : {}),
    expectedFingerprint: payload.fingerprint || undefined,
    mode: 'exec', command: HOST_STATS_COMMAND, timeoutMs: PROBE_SESSION_TIMEOUT_MS,
  });
}

function decode(chunks: string[]): string {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + atob(chunk).length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    const binary = atob(chunk);
    for (let index = 0; index < binary.length; index += 1) bytes[offset + index] = binary.charCodeAt(index);
    offset += binary.length;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * 面板用的服务端探测：不经过浏览器 WebSocket，直接在 Worker 侧连一次服务器，
 * 执行只读命令取得核数、内存和根分区用量后立即断开，只留下一次 exec 登录记录。
 * 凭据始终留在 Worker 内，不回传给浏览器。
 */
export async function runHostStatsProbe(env: Env, accountId: string, hostId: string, deps: ProbeDependencies): Promise<HostProbeResult> {
  if (!HOST_ID_PATTERN.test(hostId)) throw new APIError('主机不存在。', 404);
  const row = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
    .bind(hostId, accountId).first<{ encrypted_payload: string }>();
  if (!row) throw new APIError('主机不存在。', 404);
  const payload = await decryptHost<HostPayload>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, hostId);
  if (payload.port === 25) throw new APIError('不支持端口 25。');

  const failed = (error: string, latencyMs: number | null = null, connectMs: number | null = null, fingerprint?: string): HostProbeResult => ({
    stats: { ...emptyHostSpecs(), latencyMs, connectMs, checkedAt: Date.now(), error },
    ...(fingerprint ? { fingerprint } : {}),
  });

  let addresses: string[];
  try { addresses = await assertPublicTarget(payload.host); }
  catch (error) {
    if (error instanceof APIError) throw error;
    return failed(`无法解析主机地址：${message(error)}`);
  }
  let config: SSHConnectionConfig | null;
  try {
    config = buildProbeConfig(payload);
    if (config?.keychainId) {
      // 与浏览器连接一致：密钥由 Worker 按引用取回，口令以密钥链里保存的为缺省值。
      const entry = await readKeychainKey(env, accountId, config.keychainId);
      config.privateKey = entry.privateKey;
      if (!config.keyPassphrase && entry.passphrase) config.keyPassphrase = entry.passphrase;
    }
  } catch (error) {
    return failed(`已保存的连接信息不可用：${message(error)}`);
  }

  const started = Date.now();
  let socket: Socket;
  let latencyMs: number;
  try { ({ socket, latencyMs } = await deps.dial(addresses, payload.port)); }
  catch (error) { return failed(`无法连接：${message(error)}`); }
  if (!config) {
    try { void socket.close().catch(() => undefined); } catch { /* already closed */ }
    return failed('未保存凭据，只测得延迟', latencyMs);
  }
  const active = config;

  return await new Promise<HostProbeResult>((resolve) => {
    const chunks: string[] = [];
    let fingerprint: string | undefined;
    let hostKeyChanged = false;
    let readyAt: number | null = null;
    let settled = false;
    const connectMs = () => (readyAt === null ? null : readyAt - started);
    const finish = (result: HostProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { probe.close(); } catch { /* already closed */ }
      resolve(result);
    };
    // 引用在 finish 之后才赋值，但 finish 只会在事件回调里被调用。
    let probe: ProbeSession;
    const timer = setTimeout(() => finish(failed('采集超时，请稍后重试', latencyMs, connectMs(), fingerprint)), PROBE_WALL_TIMEOUT_MS);

    probe = deps.exec(socket, active, (frame) => {
      let value: Record<string, unknown>;
      try { value = JSON.parse(frame) as Record<string, unknown>; } catch { return; }
      if (value.type === 'host_key') {
        if (typeof value.fingerprint !== 'string') return;
        // 首次见到且主机尚未记录指纹：信任并带回保存，与「测试连接」的行为一致。
        // 已记录指纹而服务器换了钥匙：拒绝继续，凭据不会发给身份存疑的服务器。
        const firstSeen = value.trusted !== true && value.expectedFingerprint === undefined;
        if (firstSeen) fingerprint = value.fingerprint;
        if (value.trusted !== true) hostKeyChanged = !firstSeen;
        if (value.trusted !== true) {
          void probe.respond(JSON.stringify({ type: 'host_key_decision', accept: firstSeen, fingerprint: value.fingerprint })).catch(() => undefined);
        }
        return;
      }
      if (value.type === 'ready') readyAt = Date.now();
      else if (value.type === 'exec_output' && value.stream === 'stdout' && typeof value.data === 'string') chunks.push(value.data);
      else if (value.type === 'error') {
        finish(failed(hostKeyChanged ? '主机指纹与记录不一致，已拒绝采集' : `采集失败：${String(value.message ?? '未知错误').slice(0, 200)}`, latencyMs, connectMs(), hostKeyChanged ? undefined : fingerprint));
      } else if (value.type === 'exec_result') {
        const specs = parseHostSpecs(decode(chunks));
        const exitCode = typeof value.exitCode === 'number' ? value.exitCode : null;
        finish({
          stats: {
            ...specs, latencyMs, connectMs: connectMs(), checkedAt: Date.now(),
            ...(hasHostSpecs(specs) ? {} : { error: `服务器未返回可识别的配置信息${exitCode === null ? '' : `（退出码 ${exitCode}）`}` }),
          },
          ...(fingerprint ? { fingerprint } : {}),
        });
      }
    });
    // 会话先于结果关闭（例如服务器直接断开）也要收尾，不能挂到整体超时。
    void probe.done.then(
      () => finish(failed(hostKeyChanged ? '主机指纹与记录不一致，已拒绝采集' : '连接在返回结果前被关闭', latencyMs, connectMs(), fingerprint)),
      (error) => finish(failed(`采集失败：${message(error)}`, latencyMs, connectMs(), fingerprint)),
    );
  });
}

/** 只接受 DO 返回的合法形状，数值一律当作不可信输入重新校验。 */
export function readHostStats(value: unknown): HostStats {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const count = (input: unknown): number | null => (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 && input <= Number.MAX_SAFE_INTEGER ? input : null);
  const error = typeof raw.error === 'string' ? raw.error.replace(/[\r\n]+/g, ' ').trim().slice(0, 300) : '';
  return {
    cpuCores: count(raw.cpuCores), memTotalBytes: count(raw.memTotalBytes), diskTotalBytes: count(raw.diskTotalBytes), diskFreeBytes: count(raw.diskFreeBytes),
    latencyMs: count(raw.latencyMs), connectMs: count(raw.connectMs), checkedAt: count(raw.checkedAt) ?? Date.now(),
    ...(error ? { error } : {}),
  };
}

export function isHostFingerprint(value: unknown): value is string {
  return typeof value === 'string' && FINGERPRINT_PATTERN.test(value);
}
