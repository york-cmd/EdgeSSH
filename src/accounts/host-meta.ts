import { encryptHost } from './crypto';
import { APIError, readJSON } from './http';
import type { HostPayload } from './hosts';
import type { Env } from '../types';

const NOTE_MAX_LENGTH = 1000;
// 只保留最近一个月的连接时间戳，足够算出「最近」和「常用」，记录体积也有上限。
const CONNECT_LOG_SPAN_MS = 30 * 24 * 60 * 60 * 1000;
const CONNECT_LOG_MAX = 40;
export const RECENT_DAYS = 30;
export const FREQUENT_DAYS = 10;
export const FREQUENT_MIN_CONNECTS = 2;

/** 备注只允许普通文本：去掉换行制表符以外的控制字符，超长直接拒绝。 */
export function cleanNote(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') throw new APIError('备注格式无效。');
  const note = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  if (note.length > NOTE_MAX_LENGTH) throw new APIError(`备注不能超过 ${NOTE_MAX_LENGTH} 个字符。`);
  return note;
}

export function recentConnectCount(payload: HostPayload, now = Date.now(), days = FREQUENT_DAYS): number {
  return (payload.connectLog ?? []).filter((timestamp) => timestamp > now - days * 24 * 60 * 60 * 1000).length;
}

async function persist(previous: HostPayload, env: Env, accountId: string, id: string): Promise<void> {
  const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
  const result = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ?')
    .bind(encrypted, id, accountId).run();
  if (!result.meta.changes) throw new APIError('主机已被删除，请刷新列表。', 404);
}

/** 卡片上的星标与备注走这里，不必提交整份主机资料。就地修改并返回同一对象。 */
export async function updateHostMeta(previous: HostPayload, request: Request, env: Env, accountId: string, id: string): Promise<HostPayload> {
  const body = await readJSON(request, 8 * 1024);
  if (Object.keys(body).some((key) => key !== 'favorite' && key !== 'note')) throw new APIError('不支持的请求字段。');
  if (body.favorite === undefined && body.note === undefined) throw new APIError('没有要修改的内容。');
  if (body.favorite !== undefined && typeof body.favorite !== 'boolean') throw new APIError('收藏状态无效。');
  if (body.favorite !== undefined) previous.favorite = body.favorite;
  const note = cleanNote(body.note);
  if (note !== undefined) previous.note = note;
  await persist(previous, env, accountId, id);
  return previous;
}

/** 连接前由浏览器报告一次，用来生成「最近」和「常用」视图。 */
export async function touchHost(previous: HostPayload, env: Env, accountId: string, id: string): Promise<HostPayload> {
  const now = Date.now();
  previous.lastConnectedAt = now;
  previous.connectLog = [...(previous.connectLog ?? []).filter((timestamp) => timestamp > now - CONNECT_LOG_SPAN_MS), now].slice(-CONNECT_LOG_MAX);
  await persist(previous, env, accountId, id);
  return previous;
}
