import { encryptHost } from './crypto';
import { APIError } from './http';
import type { HostPayload } from './hosts';
import { isHostFingerprint, readHostStats } from '../backend/host-stats-probe';
import type { Env } from '../types';

// 刚采集成功的主机短时间内直接返回缓存，避免连点按钮触发重复的 SSH 登录；失败不缓存，允许立即重试。
const STATS_CACHE_MS = 15_000;

/** 调用会话 Durable Object 做一次服务端探测，并把结果写回主机记录。 */
export async function refreshHostStats(previous: HostPayload, env: Env, accountId: string, id: string): Promise<HostPayload> {
  if (previous.stats && !previous.stats.error && Date.now() - previous.stats.checkedAt < STATS_CACHE_MS) return previous;

  const stub = env.SSH_SESSIONS.get(env.SSH_SESSIONS.newUniqueId());
  const response = await stub.fetch(new Request('https://session.internal/probe', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-account-id': accountId }, body: JSON.stringify({ hostId: id }),
  }));
  const result = await response.json<{ stats?: unknown; fingerprint?: unknown; error?: unknown }>()
    .catch((): { stats?: unknown; fingerprint?: unknown; error?: unknown } => ({}));
  if (!response.ok || !result.stats) {
    throw new APIError(typeof result.error === 'string' && result.error ? result.error : '延迟与配置采集失败，请稍后重试。',
      response.status === 400 || response.status === 404 ? response.status : 502);
  }
  previous.stats = readHostStats(result.stats);
  // 首次探测带回的指纹只在该主机尚未记录时写入；已保存的指纹永远不会被探测结果覆盖。
  if (!previous.fingerprint && isHostFingerprint(result.fingerprint)) previous.fingerprint = result.fingerprint;

  const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
  const update = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ?')
    .bind(encrypted, id, accountId).run();
  if (!update.meta.changes) throw new APIError('主机已被删除，请刷新列表。', 404);
  return previous;
}
