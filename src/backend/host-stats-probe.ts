import type { Env } from '../types';
import type { HostPayload } from '../accounts/hosts';
import { HOST_STATS_COMMAND, emptyHostSpecs, hasHostSpecs, parseHostSpecs, type HostStats } from './host-stats';
import {
  buildHostExecConfig, runHostExec,
  type HostExecFailure, type ProbeDependencies, type ProbeDial, type ProbeDialResult, type ProbeExec, type ProbeSession,
} from './host-exec';

// 拨号与会话的抽象定义在通用的执行底座里；这里原样转出，调用方与测试不必关心拆分。
export type { ProbeDependencies, ProbeDial, ProbeDialResult, ProbeExec, ProbeSession };

const PROBE_SESSION_TIMEOUT_MS = 25_000;
const PROBE_MAX_OUTPUT_BYTES = 16 * 1024;
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

export interface HostProbeResult { stats: HostStats; fingerprint?: string }

/** 探测配置沿用主机记录的凭据与指纹，以 exec 方式执行采集命令。 */
export function buildProbeConfig(payload: HostPayload) {
  return buildHostExecConfig(payload, HOST_STATS_COMMAND, PROBE_SESSION_TIMEOUT_MS);
}

const FAILURE_TEXT: Record<HostExecFailure['kind'], string> = {
  resolve: '无法解析主机地址',
  credentials: '已保存的连接信息不可用',
  no_credentials: '未保存凭据',
  host_key_unpinned: '尚未记录主机指纹，无法采集',
  dial: '无法连接',
  host_key_changed: '主机指纹与记录不一致，已拒绝采集',
  timeout: '采集超时，请稍后重试',
  session: '采集失败',
  closed_early: '连接在返回结果前被关闭',
};

function describe(failure: HostExecFailure): string {
  const text = FAILURE_TEXT[failure.kind];
  return 'message' in failure && failure.message ? `${text}：${failure.message}` : text;
}

/**
 * 面板用的服务端探测：在 Worker 侧连一次服务器，执行只读命令取得核数、内存和根分区用量后立即断开，
 * 只留下一次 exec 登录记录。凭据始终留在 Worker 内，不回传给浏览器。
 * 首次见到的主机指纹按「测试连接」的既有行为信任并带回保存。
 */
export async function runHostStatsProbe(env: Env, accountId: string, hostId: string, deps: ProbeDependencies): Promise<HostProbeResult> {
  const outcome = await runHostExec(env, accountId, hostId, {
    command: HOST_STATS_COMMAND, timeoutMs: PROBE_SESSION_TIMEOUT_MS,
    requirePinnedHostKey: false, allowLatencyOnly: true, maxOutputBytes: PROBE_MAX_OUTPUT_BYTES,
  }, deps);
  const fingerprint = outcome.fingerprint;
  const fingerprintField = fingerprint ? { fingerprint } : {};
  if (outcome.failure || outcome.latencyOnly) {
    const error = outcome.latencyOnly ? '未保存凭据，只测得延迟' : describe(outcome.failure!);
    return {
      stats: { ...emptyHostSpecs(), latencyMs: outcome.latencyMs, connectMs: outcome.connectMs, checkedAt: Date.now(), error },
      ...fingerprintField,
    };
  }
  const specs = parseHostSpecs(outcome.stdout);
  return {
    stats: {
      ...specs, latencyMs: outcome.latencyMs, connectMs: outcome.connectMs, checkedAt: Date.now(),
      ...(hasHostSpecs(specs) ? {} : { error: `服务器未返回可识别的配置信息${outcome.exitCode === null ? '' : `（退出码 ${outcome.exitCode}）`}` }),
    },
    ...fingerprintField,
  };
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
