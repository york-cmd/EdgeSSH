import { APIError, json, readJSON } from './http';
import { EXEC_MAX_OUTPUT_BYTES } from '../backend/host-exec';
import { MAX_EXEC_COMMAND_BYTES } from '../ssh/channel';
import type { Env } from '../types';

const COMMAND_MAX_LENGTH = MAX_EXEC_COMMAND_BYTES;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 120_000;
const FAILURE_KINDS = new Set(['resolve', 'credentials', 'no_credentials', 'host_key_unpinned', 'dial', 'host_key_changed', 'timeout', 'session', 'closed_early']);

export interface HostExecView {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  latencyMs: number | null;
  connectMs: number | null;
  failure?: { kind: string; message?: string };
}

export function parseExecRequest(body: Record<string, unknown>): { command: string; timeoutMs: number } {
  if (Object.keys(body).some((key) => key !== 'command' && key !== 'timeoutMs')) throw new APIError('不支持的请求字段。');
  if (typeof body.command !== 'string') throw new APIError('请提供要执行的命令。');
  const command = body.command.replace(/\r\n/g, '\n');
  if (!command.trim() || command.length > COMMAND_MAX_LENGTH || command.includes('\0')) throw new APIError('命令为空、过长或包含无效字符。');
  const timeoutMs = body.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : body.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new APIError(`超时时间需在 ${MIN_TIMEOUT_MS / 1000} 到 ${MAX_TIMEOUT_MS / 1000} 秒之间。`);
  }
  return { command, timeoutMs };
}

const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);
const flag = (value: unknown): boolean => value === true;
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');
/** 截断发生在传输块的边界上，末尾可能剩半行；去掉它，免得把半截内容当成完整的一行。 */
const clipped = (value: unknown, truncated: boolean): { text: string; truncated: boolean } => {
  const limit = EXEC_MAX_OUTPUT_BYTES;
  let output = text(value, limit + 4);
  const cut = truncated || output.length > limit;
  if (output.length > limit) output = output.slice(0, limit);
  if (cut && !output.endsWith('\n')) output = output.slice(0, output.lastIndexOf('\n') + 1);
  return { text: output, truncated: cut };
};

/** DO 返回的结果按不可信输入重新校验；输出超出约定的上限时截断并打上标记。 */
export function readHostExecResult(value: unknown): HostExecView {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const failureRaw = (raw.failure && typeof raw.failure === 'object' ? raw.failure : null) as Record<string, unknown> | null;
  const kind = typeof failureRaw?.kind === 'string' && FAILURE_KINDS.has(failureRaw.kind) ? failureRaw.kind : null;
  const stdout = clipped(raw.stdout, flag(raw.stdoutTruncated));
  const stderr = clipped(raw.stderr, flag(raw.stderrTruncated));
  return {
    exitCode: count(raw.exitCode), signal: text(raw.signal, 32) || null,
    stdout: stdout.text, stderr: stderr.text,
    stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated,
    durationMs: count(raw.durationMs) ?? 0, latencyMs: count(raw.latencyMs), connectMs: count(raw.connectMs),
    ...(kind ? { failure: { kind, ...(typeof failureRaw?.message === 'string' && failureRaw.message ? { message: failureRaw.message.replace(/[\r\n]+/g, ' ').slice(0, 200) } : {}) } } : {}),
  };
}

/**
 * POST /api/hosts/:id/exec：让 Worker 用主机已保存的凭据，以非交互的 exec 方式执行一条命令。
 * 主机必须已记录指纹（先在终端里人工确认过），否则拒绝；连不上、认证失败等按主机放进 failure 返回。
 */
export async function execHost(request: Request, env: Env, accountId: string, id: string): Promise<Response> {
  const { command, timeoutMs } = parseExecRequest(await readJSON(request, 64 * 1024));
  const stub = env.SSH_SESSIONS.get(env.SSH_SESSIONS.newUniqueId());
  const response = await stub.fetch(new Request('https://session.internal/exec', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-account-id': accountId }, body: JSON.stringify({ hostId: id, command, timeoutMs }),
  }));
  const result = await response.json<{ result?: unknown; error?: unknown }>().catch((): { result?: unknown; error?: unknown } => ({}));
  if (!response.ok || !result.result) {
    throw new APIError(typeof result.error === 'string' && result.error ? result.error : '批量执行失败，请稍后重试。',
      response.status === 400 || response.status === 404 ? response.status : 502);
  }
  return json({ result: readHostExecResult(result.result) });
}
