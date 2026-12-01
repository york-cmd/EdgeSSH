import { parseConnectMessage, type Env, type SSHConnectionConfig } from '../types';
import { decryptHost } from '../accounts/crypto';
import { readKeychainKey } from '../accounts/keychain';
import { APIError } from '../accounts/http';
import type { HostPayload } from '../accounts/hosts';
import { assertPublicTarget } from './security';

const HOST_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
/** 批量执行时 stdout、stderr 各自的上限；超限只保留开头并标记 truncated。 */
export const EXEC_MAX_OUTPUT_BYTES = 64 * 1024;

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

export interface HostExecOptions {
  /** 要执行的命令；null 表示只建立 TCP 连接测延迟，不登录。 */
  command: string | null;
  /** 会话的最长寿命，从发起到命令返回。 */
  timeoutMs: number;
  /** true：主机尚未记录指纹就拒绝执行；false：首次见到的指纹信任并带回。指纹变化一律拒绝。 */
  requirePinnedHostKey: boolean;
  /** 没有保存凭据时是否仍然拨号测延迟。 */
  allowLatencyOnly: boolean;
  /** stdout、stderr 各自保留的上限（字节），超出部分丢弃并标记 truncated。 */
  maxOutputBytes: number;
  /**
   * 不用主机保存的凭据，临时换一套登录：keychainId 指向密钥链里的一把钥匙，usePassword 用主机保存的密码。
   * 用于「用新密钥验证能登录」和「确认密码登录已经被拒绝」这类检查。
   */
  credential?: { keychainId: string } | { usePassword: true };
}

/** 把凭据覆盖应用到主机记录上，得到一份只用于本次连接的副本。 */
function withCredential(payload: HostPayload, credential: HostExecOptions['credential']): HostPayload {
  if (!credential) return payload;
  return 'keychainId' in credential
    ? { ...payload, authMethod: 'publickey', keychainId: credential.keychainId, password: undefined, privateKey: undefined, keyPassphrase: undefined }
    : { ...payload, authMethod: 'password', password: payload.password, privateKey: undefined, keychainId: undefined, keyPassphrase: undefined };
}

/** 连接或认证阶段的失败分类；调用方按场景换成给用户看的文字。 */
export type HostExecFailure =
  | { kind: 'resolve'; message: string }
  | { kind: 'credentials'; message: string }
  | { kind: 'no_credentials' }
  | { kind: 'host_key_unpinned' }
  | { kind: 'dial'; message: string }
  | { kind: 'host_key_changed' }
  | { kind: 'timeout' }
  | { kind: 'session'; message: string }
  | { kind: 'closed_early' };

export interface HostExecOutcome {
  latencyMs: number | null;
  connectMs: number | null;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** 首次见到并被信任的主机指纹，调用方决定是否写回主机记录。 */
  fingerprint?: string;
  /** 只测了延迟、没有登录执行命令。 */
  latencyOnly?: boolean;
  failure?: HostExecFailure;
}

export function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').slice(0, 200);
}

/**
 * 用主机已保存的连接信息拼出 exec 配置；没有可用凭据时返回 null。
 * 指纹沿用主机记录：已记录时只接受同一把钥匙，未记录时由调用方决定是否首次信任。
 */
export function buildHostExecConfig(payload: HostPayload, command: string, timeoutMs: number): SSHConnectionConfig | null {
  const credential = payload.authMethod === 'password'
    ? (payload.password === undefined ? null : { password: payload.password })
    : payload.keychainId ? { keychainId: payload.keychainId }
      : payload.privateKey ? { privateKey: payload.privateKey } : null;
  if (!credential) return null;
  return parseConnectMessage({
    type: 'connect', host: payload.host, port: payload.port, username: payload.username, authMethod: payload.authMethod,
    ...credential, ...(payload.keyPassphrase ? { keyPassphrase: payload.keyPassphrase } : {}),
    expectedFingerprint: payload.fingerprint || undefined,
    mode: 'exec', command, timeoutMs,
  });
}

export function decodeBase64Chunks(chunks: string[]): string {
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
 * 服务端代为执行：不经过浏览器 WebSocket，直接在 Worker 侧连一次服务器，用已保存凭据登录，
 * 以 exec 方式跑完一条命令立即断开。凭据始终留在 Worker 内，不回传给浏览器。
 * 这是面板采集与批量执行共用的底座；失败统一放进 failure，不抛异常（只有请求本身无效才抛 APIError）。
 */
export async function runHostExec(env: Env, accountId: string, hostId: string, options: HostExecOptions, deps: ProbeDependencies): Promise<HostExecOutcome> {
  if (!HOST_ID_PATTERN.test(hostId)) throw new APIError('主机不存在。', 404);
  const row = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
    .bind(hostId, accountId).first<{ encrypted_payload: string }>();
  if (!row) throw new APIError('主机不存在。', 404);
  const payload = await decryptHost<HostPayload>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, hostId);
  if (payload.port === 25) throw new APIError('不支持端口 25。');

  const failed = (failure: HostExecFailure, latencyMs: number | null = null): HostExecOutcome => ({
    latencyMs, connectMs: null, durationMs: 0, exitCode: null, signal: null, stdout: '', stderr: '',
    stdoutTruncated: false, stderrTruncated: false, failure,
  });

  let addresses: string[];
  try { addresses = await assertPublicTarget(payload.host); }
  catch (error) {
    if (error instanceof APIError) throw error;
    return failed({ kind: 'resolve', message: errorMessage(error) });
  }
  let config: SSHConnectionConfig | null;
  try {
    config = buildHostExecConfig(withCredential(payload, options.credential), options.command ?? 'true', options.timeoutMs);
    if (config?.keychainId) {
      // 与浏览器连接一致：密钥由 Worker 按引用取回，口令以密钥链里保存的为缺省值。
      const entry = await readKeychainKey(env, accountId, config.keychainId);
      config.privateKey = entry.privateKey;
      if (!config.keyPassphrase && entry.passphrase) config.keyPassphrase = entry.passphrase;
    }
  } catch (error) {
    return failed({ kind: 'credentials', message: errorMessage(error) });
  }
  // 没人盯着屏幕的非交互执行不信任首次见到的钥匙：先在终端里人工确认过一次，凭据才会发出去。
  if (config && options.command !== null && options.requirePinnedHostKey && !payload.fingerprint) return failed({ kind: 'host_key_unpinned' });
  if (!config && options.command !== null && !options.allowLatencyOnly) return failed({ kind: 'no_credentials' });

  const started = Date.now();
  let socket: Socket;
  let latencyMs: number;
  try { ({ socket, latencyMs } = await deps.dial(addresses, payload.port)); }
  catch (error) { return failed({ kind: 'dial', message: errorMessage(error) }); }
  if (!config || options.command === null) {
    try { void socket.close().catch(() => undefined); } catch { /* already closed */ }
    return { ...failed({ kind: 'no_credentials' }, latencyMs), failure: undefined, latencyOnly: true, durationMs: Date.now() - started };
  }
  const active = config;

  return await new Promise<HostExecOutcome>((resolve) => {
    const out: string[] = [];
    const err: string[] = [];
    // 输出按流分别计入字节预算；超限后只记标记不再收集，避免一条刷屏命令撑爆内存。
    const budget = { out: 0, err: 0, outTruncated: false, errTruncated: false };
    const collect = (target: 'out' | 'err', data: string): void => {
      if (target === 'out') {
        if (budget.outTruncated) return;
        budget.out += atob(data).length;
        if (budget.out > options.maxOutputBytes) { budget.outTruncated = true; return; }
        out.push(data);
      } else {
        if (budget.errTruncated) return;
        budget.err += atob(data).length;
        if (budget.err > options.maxOutputBytes) { budget.errTruncated = true; return; }
        err.push(data);
      }
    };
    let fingerprint: string | undefined;
    let hostKeyChanged = false;
    let hostKeyUnpinned = false;
    let readyAt: number | null = null;
    let settled = false;
    const connectMs = () => (readyAt === null ? null : readyAt - started);
    const finish = (outcome: HostExecOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { probe.close(); } catch { /* already closed */ }
      resolve(outcome);
    };
    const failureOutcome = (failure: HostExecFailure): HostExecOutcome => ({
      latencyMs, connectMs: connectMs(), durationMs: Date.now() - started, exitCode: null, signal: null,
      stdout: decodeBase64Chunks(out), stderr: decodeBase64Chunks(err), stdoutTruncated: budget.outTruncated, stderrTruncated: budget.errTruncated,
      ...(hostKeyChanged ? {} : fingerprint ? { fingerprint } : {}), failure,
    });
    // 引用在 finish 之后才赋值，但 finish 只会在事件回调里被调用。
    let probe: ProbeSession;
    const timer = setTimeout(() => finish(failureOutcome({ kind: 'timeout' })), options.timeoutMs + 20_000);

    probe = deps.exec(socket, active, (frame) => {
      let value: Record<string, unknown>;
      try { value = JSON.parse(frame) as Record<string, unknown>; } catch { return; }
      if (value.type === 'host_key') {
        if (typeof value.fingerprint !== 'string') return;
        const trusted = value.trusted === true;
        const firstSeen = !trusted && value.expectedFingerprint === undefined;
        // 首次见到：按调用方的策略决定信任与否。已记录指纹而服务器换了钥匙：一律拒绝。
        const accept = trusted || (firstSeen && !options.requirePinnedHostKey);
        if (!trusted) {
          hostKeyChanged = !firstSeen;
          hostKeyUnpinned = firstSeen && options.requirePinnedHostKey;
          if (accept) fingerprint = value.fingerprint;
          void probe.respond(JSON.stringify({ type: 'host_key_decision', accept, fingerprint: value.fingerprint })).catch(() => undefined);
        }
        return;
      }
      if (value.type === 'ready') readyAt = Date.now();
      else if (value.type === 'exec_output' && typeof value.data === 'string') {
        if (value.stream === 'stdout') collect('out', value.data);
        else if (value.stream === 'stderr') collect('err', value.data);
      } else if (value.type === 'error') {
        finish(failureOutcome(hostKeyChanged ? { kind: 'host_key_changed' } : hostKeyUnpinned ? { kind: 'host_key_unpinned' } : { kind: 'session', message: errorMessage(String(value.message ?? '未知错误')) }));
      } else if (value.type === 'exec_result') {
        finish({
          latencyMs, connectMs: connectMs(), durationMs: Date.now() - started,
          exitCode: typeof value.exitCode === 'number' ? value.exitCode : null,
          signal: typeof value.signal === 'string' ? value.signal : null,
          stdout: decodeBase64Chunks(out), stderr: decodeBase64Chunks(err), stdoutTruncated: budget.outTruncated, stderrTruncated: budget.errTruncated,
          ...(fingerprint ? { fingerprint } : {}),
        });
      }
    });
    // 会话先于结果关闭（例如服务器直接断开）也要收尾，不能挂到整体超时。
    void probe.done.then(
      () => finish(failureOutcome(hostKeyChanged ? { kind: 'host_key_changed' } : hostKeyUnpinned ? { kind: 'host_key_unpinned' } : { kind: 'closed_early' })),
      (error) => finish(failureOutcome({ kind: 'session', message: errorMessage(error) })),
    );
  });
}
