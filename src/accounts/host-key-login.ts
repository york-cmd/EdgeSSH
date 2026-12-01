import { generatePrivateKey } from './key-generation';
import { SSHAuth } from '../ssh/auth';
import { keychainRoute, readKeychainKey } from './keychain';
import { encryptHost } from './crypto';
import { APIError, readJSON } from './http';
import { readHostExecResult } from './host-exec';
import type { HostExecFailure, HostExecOptions } from '../backend/host-exec';
import type { Env } from '../types';
import type { HostPayload } from './hosts';

const EXEC_TIMEOUT_MS = 20_000;
const KEY_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
// 只接受一行「类型 + Base64」的 OpenSSH 公钥，可选一段注释；公钥要拼进远程命令，不能有换行或控制字符。
const PUBLIC_KEY_PATTERN = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [^\x00-\x1f\x7f]{0,200})?$/;

export type KeyLoginStep = 'create-key' | 'deploy' | 'verify-key' | 'disable-password' | 'reverify-key' | 'verify-password-rejected' | 'cancel-revert' | 'revert' | 'switch';
export interface KeyLoginStepResult { step: KeyLoginStep; ok: boolean; message?: string }
export interface KeyLoginOutcome {
  payload: HostPayload;
  key?: { id: string; name: string; publicKey: string };
  switched: boolean;
  passwordLoginDisabled: boolean;
  steps: KeyLoginStepResult[];
  /** 给用户看的失败原因；switched 为 false 时一定有。 */
  error?: string;
}

/**
 * 把公钥追加到登录用户的 ~/.ssh/authorized_keys（已存在就不重复写），顺手把权限设对。
 * 公钥以 Base64 传过去再解码，避免引号和特殊字符进入命令行。
 */
const DEPLOY_SCRIPT = [
  'set -e',
  'umask 077',
  'mkdir -p "$HOME/.ssh"',
  'chmod 700 "$HOME/.ssh"',
  'f="$HOME/.ssh/authorized_keys"',
  '[ -e "$f" ] || : > "$f"',
  'chmod 600 "$f"',
  'key=$(printf %s __KEY__ | base64 -d 2>/dev/null || printf %s __KEY__ | openssl base64 -d -A 2>/dev/null)',
  '[ -n "$key" ] || { echo KEY_DECODE_FAILED >&2; exit 65; }',
  'grep -qxF "$key" "$f" || printf "%s\\n" "$key" >> "$f"',
  'command -v restorecon >/dev/null 2>&1 && restorecon -RF "$HOME/.ssh" >/dev/null 2>&1',
  'grep -cxF "$key" "$f"',
].join('\n');

/**
 * 关闭 sshd 的密码登录。这段脚本先被写到服务器上的临时文件再执行（见 hardenCommand），所以 $0 是它自己的路径：
 * 提权时用 sudo 重新执行这个文件，后台的延时还原任务和之后单独发起的「取消 / 立即还原」也都指向它。
 *  apply：写入配置 → sshd -t 检查 → 重载 → 核对有效配置 → 安排 3 分钟后自动还原
 *  revert：撤销改动并重载；cancel：取消安排的还原
 * 整段脚本不含单引号。
 */
const HARDEN_SCRIPT = [
  'set -u',
  'action="${1:-apply}"',
  'conf=/etc/ssh/sshd_config',
  'marker="# EdgeSSH: disable password login"',
  'end="# EdgeSSH: end"',
  'pidfile=/run/edgessh-sshd-revert.pid',
  '[ -d /run ] || pidfile=/tmp/edgessh-sshd-revert.pid',
  // 退出前清掉脚本自己的临时文件；apply 成功时保留，后台还原任务还要读它。
  'cleanup() { case "$0" in */edgessh-sshd.*) rm -f -- "$0";; esac; }',
  'if [ "$(id -u)" != 0 ]; then',
  '  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then exec sudo -n sh "$0" "$action"; fi',
  '  echo NEED_ROOT >&2; cleanup; exit 77',
  'fi',
  'block="PasswordAuthentication no',
  'KbdInteractiveAuthentication no',
  'ChallengeResponseAuthentication no"',
  'present() { grep -q "^$marker\\$" "$conf" 2>/dev/null; }',
  // 新内容先写到同目录的临时文件，字节数核对得上（删块后变小、加块后变大）再拷回原文件：原文件的属主与权限不变，也不会中途失败留下半个配置。
  'remove_block() {',
  '  present || return 0',
  '  awk -v m="$marker" -v e="$end" "index(\\$0,m)==1 {s=1; next} s && index(\\$0,e)==1 {s=0; next} !s {print}" "$conf" > "$conf.edgessh-tmp" || return 1',
  '  [ "$(( $(wc -c < "$conf.edgessh-tmp") ))" -lt "$(( $(wc -c < "$conf") ))" ] || return 1',
  '  cat "$conf.edgessh-tmp" > "$conf" && rm -f "$conf.edgessh-tmp"',
  '}',
  'write_block() {',
  '  { printf "%s\\n%s\\n%s\\n" "$marker" "$block" "$end"; cat "$conf"; } > "$conf.edgessh-tmp" || return 1',
  '  [ "$(( $(wc -c < "$conf.edgessh-tmp") ))" -gt "$(( $(wc -c < "$conf") ))" ] || return 1',
  '  cat "$conf.edgessh-tmp" > "$conf" && rm -f "$conf.edgessh-tmp"',
  '}',
  'schedule() {',
  '  nohup sh "$0" revert-later >/dev/null 2>&1 </dev/null &',
  '  if ! echo $! > "$pidfile" 2>/dev/null; then echo PIDFILE_FAILED >&2; remove_block; cleanup; exit 81; fi',
  '}',
  // 取消靠删掉 pid 文件而不是 kill：shell 在等前台 sleep 时会把信号推迟到 sleep 结束，kill 不一定能拦住后面的还原。
  'cancel() { rm -f "$pidfile"; }',
  // 让 sshd 重新读配置。每种发行版的入口依次试，全都失败就如实报告：没重载成功不能声称已关闭。输出一律丢弃，stdout 里只留标记词。
  'reload() {',
  '  reloaded=0',
  '  if command -v systemctl >/dev/null 2>&1 && { systemctl reload sshd >/dev/null 2>&1 || systemctl reload ssh >/dev/null 2>&1; }; then reloaded=1; return 0; fi',
  '  if command -v service >/dev/null 2>&1 && { service ssh reload >/dev/null 2>&1 || service sshd reload >/dev/null 2>&1; }; then reloaded=1; return 0; fi',
  '  if command -v rc-service >/dev/null 2>&1 && rc-service sshd reload >/dev/null 2>&1; then reloaded=1; return 0; fi',
  // 都没有就给 sshd 主进程发 HUP。pid 文件里的号先核对确实是 sshd，防止进程号被复用后误伤别的进程。
  '  p=$(cat /var/run/sshd.pid 2>/dev/null || true)',
  '  case "$p" in ""|*[!0-9]*) p=;; esac',
  '  if [ -z "$p" ] || [ "$(cat "/proc/$p/comm" 2>/dev/null)" != sshd ]; then p=$(pgrep -o -x sshd 2>/dev/null || true); fi',
  '  if [ -n "$p" ]; then kill -HUP "$p" 2>/dev/null && reloaded=1; fi',
  '  return 0',
  '}',
  'undo() { remove_block; reload; cancel; }',
  'case "$action" in',
  '  apply)',
  '    [ -f "$conf" ] || { echo NO_SSHD_CONFIG >&2; cleanup; exit 78; }',
  // sshd_config 里同一项以先出现为准：写到末尾会被原有的 yes 压掉，落进 Match 块里也只对那一块生效，所以这块总是插在文件最前面。
  '    remove_block && write_block || { echo WRITE_FAILED >&2; undo; cleanup; exit 84; }',
  '    schedule',
  '    sshd_bin=$(command -v sshd 2>/dev/null || ls /usr/sbin/sshd 2>/dev/null)',
  '    if [ -n "$sshd_bin" ] && ! "$sshd_bin" -t 2>/dev/null; then echo CONFIG_INVALID >&2; undo; cleanup; exit 79; fi',
  '    reload',
  '    [ "$reloaded" = 1 ] || { echo RELOAD_FAILED >&2; undo; cleanup; exit 83; }',
  '    if [ -n "$sshd_bin" ] && effective=$("$sshd_bin" -T 2>/dev/null); then',
  '      if ! printf "%s\\n" "$effective" | grep -qiE "^passwordauthentication no[[:space:]]*$"; then echo NOT_EFFECTIVE >&2; undo; cleanup; exit 80; fi',
  '      if printf "%s\\n" "$effective" | grep -qiE "^(kbdinteractive|challengeresponse)authentication[[:space:]]+yes"; then echo NOT_EFFECTIVE >&2; undo; cleanup; exit 80; fi',
  '    fi',
  '    echo APPLIED',
  '    ;;',
  '  revert-later) sleep "${REVERT_SECONDS:-180}"; if [ -f "$pidfile" ] && [ "$(cat "$pidfile" 2>/dev/null)" = "$$" ]; then exec sh "$0" revert; fi; cleanup; exit 0 ;;',
  '  revert) remove_block; cancel; reload; cleanup; echo REVERTED ;;',
  '  cancel) cancel; cleanup; echo CANCELLED ;;',
  'esac',
].join('\n');

export function deployCommand(publicKey: string): string {
  if (!PUBLIC_KEY_PATTERN.test(publicKey)) throw new APIError('密钥链里的公钥格式无效，无法部署。');
  return DEPLOY_SCRIPT.replace('__KEY__', btoa(publicKey).replace(/=+$/, ''));
}

/**
 * 把加固脚本以 Base64 写进服务器上的临时文件再执行。用 sh -c '脚本' 的方式启动时 $0 不是脚本本身，
 * 脚本就没法重新调用自己（提权、延时还原都依赖这一点），所以先落一个文件。action 只允许脚本自己定义的三个值。
 */
export function hardenCommand(action: 'apply' | 'revert' | 'cancel'): string {
  if (!['apply', 'revert', 'cancel'].includes(action)) throw new APIError('无效的操作。');
  const encoded = btoa(HARDEN_SCRIPT);
  return `f=$(mktemp "\${TMPDIR:-/tmp}/edgessh-sshd.XXXXXX") || { echo MKTEMP_FAILED >&2; exit 82; }; `
    + `if ! printf %s ${encoded} | base64 -d > "$f" 2>/dev/null || [ ! -s "$f" ]; then printf %s ${encoded} | openssl base64 -d -A > "$f" 2>/dev/null; fi; `
    + `[ -s "$f" ] || { echo KEY_DECODE_FAILED >&2; rm -f "$f"; exit 65; }; sh "$f" ${action}`;
}

const FAILURE_TEXT: Record<HostExecFailure['kind'], string> = {
  resolve: '地址无法解析', credentials: '已保存的连接信息不可用', no_credentials: '没有保存凭据', host_key_unpinned: '尚未记录主机指纹，请先在终端连接一次并确认指纹',
  dial: '无法连接', host_key_changed: '主机指纹与记录不一致，已拒绝连接', timeout: '执行超时', session: '连接或认证失败', closed_early: '连接在命令返回前被关闭',
};

export function describeFailure(failure: { kind: string; message?: string }): string {
  const text = FAILURE_TEXT[failure.kind as HostExecFailure['kind']] ?? '执行失败';
  return failure.message ? `${text}：${failure.message}` : text;
}

// 远端脚本用大写的标记词说明失败原因，这里换成给用户看的话。
const EXIT_REASONS: Record<string, string> = {
  KEY_DECODE_FAILED: '服务器上找不到能用的 base64 解码命令',
  NEED_ROOT: '关闭密码登录需要 root，或该登录用户有免密 sudo',
  NO_SSHD_CONFIG: '服务器上找不到 /etc/ssh/sshd_config',
  CONFIG_INVALID: 'sshd 配置检查（sshd -t）没有通过，改动已撤销',
  NOT_EFFECTIVE: '配置已写入，但 sshd 的有效配置仍然允许密码登录，改动已撤销',
  PIDFILE_FAILED: '无法登记自动还原任务，改动已撤销',
  MKTEMP_FAILED: '服务器上无法创建临时文件',
  RELOAD_FAILED: '配置已写入，但没能让 sshd 重新加载（没有 systemctl / service，也找不到 sshd 进程），改动已撤销',
  WRITE_FAILED: 'sshd_config 写入失败，改动已撤销',
};

function describeExit(stdout: string, stderr: string, exitCode: number | null): string {
  const text = `${stdout}\n${stderr}`;
  const tag = Object.keys(EXIT_REASONS).find((name) => text.includes(name));
  if (tag) return EXIT_REASONS[tag];
  const detail = (stderr.trim() || stdout.trim()).replace(/\s+/g, ' ').slice(0, 160);
  return `远端返回退出码 ${exitCode ?? '无'}${detail ? `：${detail}` : ''}`;
}

type Exec = (command: string, credential?: HostExecOptions['credential']) => Promise<ReturnType<typeof readHostExecResult>>;

async function run(env: Env, accountId: string, hostId: string): Promise<Exec> {
  return async (command, credential) => {
    const stub = env.SSH_SESSIONS.get(env.SSH_SESSIONS.newUniqueId());
    const response = await stub.fetch(new Request('https://session.internal/exec', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
      body: JSON.stringify({ hostId, command, timeoutMs: EXEC_TIMEOUT_MS, ...(credential ? { credential } : {}) }),
    }));
    const result = await response.json<{ result?: unknown }>().catch((): { result?: unknown } => ({}));
    if (!response.ok || !result.result) throw new APIError('连接会话服务失败，请稍后重试。', 502);
    return readHostExecResult(result.result);
  };
}

const ok = (outcome: ReturnType<typeof readHostExecResult>): boolean => outcome.failure === undefined && outcome.exitCode === 0;

/** 一步为什么没过：连接阶段的失败按类别说，命令本身返回非零时带上远端的输出。 */
function why(outcome: ReturnType<typeof readHostExecResult>): string {
  return outcome.failure ? describeFailure(outcome.failure) : describeExit(outcome.stdout, outcome.stderr, outcome.exitCode);
}

/** sshd 刚重载完的一瞬间，新连接可能被直接断开。关闭密码登录之后的几步遇到这类瞬时失败就等一下重试；认证失败不重试。 */
export const KEY_LOGIN_TIMING = { retryDelayMs: 1000, attempts: 3 };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const transient = (outcome: ReturnType<typeof readHostExecResult>): boolean => outcome.failure?.kind === 'dial' || outcome.failure?.kind === 'closed_early';

async function execStable(exec: Exec, command: string, credential?: HostExecOptions['credential']): Promise<ReturnType<Exec>> {
  let outcome = await exec(command, credential);
  for (let attempt = 1; attempt < KEY_LOGIN_TIMING.attempts && transient(outcome); attempt += 1) {
    await wait(KEY_LOGIN_TIMING.retryDelayMs);
    outcome = await exec(command, credential);
  }
  return outcome;
}

/**
 * POST /api/hosts/:id/key-login：把主机切换为密钥登录。
 * 顺序是安全的关键：先用现有凭据部署公钥 → 用新密钥实际登录一次 →（可选）关闭服务器密码登录并再次验证 →
 * 全部通过才改写主机记录并删除保存的密码；任何一步不过，记录保持原样。
 */
export async function switchToKeyLogin(previous: HostPayload, request: Request, env: Env, accountId: string, id: string): Promise<KeyLoginOutcome> {
  const body = await readJSON(request, 8 * 1024);
  if (Object.keys(body).some((key) => key !== 'keychainId' && key !== 'disablePasswordLogin')) throw new APIError('不支持的请求字段。');
  if (body.disablePasswordLogin !== undefined && typeof body.disablePasswordLogin !== 'boolean') throw new APIError('关闭密码登录的选项无效。');
  if (body.keychainId !== undefined && (typeof body.keychainId !== 'string' || !KEY_ID_PATTERN.test(body.keychainId))) throw new APIError('密钥不存在，请重新选择。');
  const disablePasswordLogin = body.disablePasswordLogin === true;
  const exec = await run(env, accountId, id);
  const steps: KeyLoginStepResult[] = [];
  const record = (step: KeyLoginStep, passed: boolean, message?: string) => { steps.push({ step, ok: passed, ...(message ? { message } : {}) }); };
  const hadPassword = previous.authMethod === 'password' && previous.password !== undefined;

  let key: NonNullable<KeyLoginOutcome['key']> | undefined;
  let created = false;
  const fail = async (error: string): Promise<KeyLoginOutcome> => {
    // 本次新生成的钥匙在没切换成功时删掉，不在密钥链里留下用不上的条目。
    if (created && key) await keychainRoute(new Request(`https://example.com/api/keychain/${key.id}`, { method: 'DELETE' }), env, accountId, `/api/keychain/${key.id}`).catch(() => null);
    return { payload: previous, ...(key ? { key } : {}), switched: false, passwordLoginDisabled: false, steps, error };
  };

  // 1. 钥匙：默认新生成一把 Ed25519，也可以指定密钥链里已有的。
  if (typeof body.keychainId === 'string') {
    try {
      const entry = await readKeychainKey(env, accountId, body.keychainId);
      key = { id: body.keychainId, name: entry.name, publicKey: entry.publicKey };
    } catch { record('create-key', false, '密钥不存在'); return fail('选定的密钥已不存在，请重新选择。'); }
  } else {
    try {
      const privateKey = await generatePrivateKey();
      const info = await SSHAuth.publicKeyInfo(privateKey);
      const keyId = crypto.randomUUID();
      const name = previous.name.trim().slice(0, 80) || '主机密钥';
      const encrypted = await encryptHost({ name, publicKey: info.publicKey, fingerprint: info.fingerprint, privateKey }, env.ENCRYPTION_KEY, accountId, `keychain:${keyId}`);
      const inserted = await env.DB.prepare(`INSERT INTO keychain(id, account_id, encrypted_payload, updated_at)
        SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM keychain WHERE account_id = ?) < 100`).bind(keyId, accountId, encrypted, Date.now(), accountId).run();
      if (!inserted.meta.changes) throw new Error('full');
      key = { id: keyId, name, publicKey: info.publicKey };
      created = true;
    } catch { record('create-key', false, '生成失败'); return fail('生成密钥失败：密钥链最多保存 100 把密钥。'); }
  }
  if (!key) { record('create-key', false); return fail('没有可用的密钥。'); }
  record('create-key', true);

  // 2. 用现有凭据部署公钥。
  const deployed = await exec(deployCommand(key.publicKey));
  if (!ok(deployed)) { record('deploy', false, why(deployed)); return fail(`部署公钥失败：${why(deployed)}`); }
  if (!(Number(deployed.stdout.trim()) >= 1)) { record('deploy', false, '写入了但读回来对不上'); return fail('公钥已写入，但在 authorized_keys 里没有找到它，未做任何切换。'); }
  record('deploy', true);

  // 3. 用新密钥实际登录一次。这一步不过，后面的都不做。
  const verified = await exec('true', { keychainId: key.id });
  if (!ok(verified)) { record('verify-key', false, why(verified)); return fail(`公钥已部署，但用新密钥登录失败：${why(verified)}。可能服务器的 AuthorizedKeysFile 不是默认路径，或该用户被禁止用密钥登录。主机记录未改动。`); }
  record('verify-key', true);

  if (disablePasswordLogin) {
    // 4. 关闭服务器密码登录。脚本自带检查与 3 分钟自动还原，每条失败路径都先撤销自己再退出；只有明确报出 APPLIED 才算数。
    const applied = await exec(hardenCommand('apply'));
    if (!ok(applied) || !/^APPLIED\s*$/m.test(applied.stdout)) {
      const reason = ok(applied) ? `关闭密码登录的脚本报出了意料之外的结果：${describeExit(applied.stdout, applied.stderr, applied.exitCode)}` : describeExit(applied.stdout, applied.stderr, applied.exitCode);
      // 退出码为 0 却没有 APPLIED 时说不清服务器改没改，保险起见按已改动处理，先撤销。
      if (ok(applied)) await exec(hardenCommand('revert')).catch(() => undefined);
      record('disable-password', false, reason);
      return fail(`没有关闭服务器的密码登录：${reason}。公钥已部署，主机记录未改动。`);
    }
    record('disable-password', true, applied.stdout.trim());

    // 5. 重载之后新密钥仍然要能登录，否则立刻还原。
    const reverified = await execStable(exec, 'true', { keychainId: key.id });
    if (!ok(reverified)) {
      record('reverify-key', false, why(reverified));
      await exec(hardenCommand('revert'), { keychainId: key.id }).catch(() => undefined);
      record('revert', true);
      return fail(`关闭密码登录后，新密钥无法登录（${why(reverified)}），已还原服务器的密码登录设置。主机记录未改动。`);
    }
    record('reverify-key', true);

    // 6. 之前用密码登录的主机：密码现在必须因为认证被拒而失败，否则说明设置没有真正生效。
    //    连不上之类的其他失败算不上证据，同样按未通过处理。
    if (hadPassword) {
      const attempt = await execStable(exec, 'true', { usePassword: true });
      const rejected = attempt.failure?.kind === 'session' && /authentication failed/i.test(attempt.failure.message ?? '');
      if (!rejected) {
        record('verify-password-rejected', false, attempt.failure ? describeFailure(attempt.failure) : '服务器仍然接受密码登录');
        await exec(hardenCommand('revert'), { keychainId: key.id }).catch(() => undefined);
        record('revert', true);
        return fail(attempt.failure
          ? `关闭密码登录后无法确认密码已被拒绝（${describeFailure(attempt.failure)}），已还原。主机记录未改动。`
          : '关闭密码登录后，服务器仍然接受密码登录，已还原。主机记录未改动。');
      }
      record('verify-password-rejected', true);
    }

    // 7. 全部验证通过，取消自动还原。
    const cancelled = await execStable(exec, hardenCommand('cancel'), { keychainId: key.id });
    if (!ok(cancelled)) {
      record('cancel-revert', false, why(cancelled));
      await exec(hardenCommand('revert'), { keychainId: key.id }).catch(() => undefined);
      record('revert', true);
      return fail(`无法确认自动还原已被取消（${why(cancelled)}），为保险起见已还原服务器的密码登录设置。主机记录未改动。`);
    }
    record('cancel-revert', true);
  }

  // 8. 全部通过：改写主机记录，删掉保存的密码。
  previous.authMethod = 'publickey';
  previous.keychainId = key.id;
  previous.password = undefined;
  previous.privateKey = undefined;
  previous.keyPassphrase = undefined;
  if (disablePasswordLogin) previous.passwordLoginDisabledAt = Date.now();
  const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
  const update = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ?').bind(encrypted, id, accountId).run();
  if (!update.meta.changes) throw new APIError('主机已被删除，请刷新列表。', 404);
  record('switch', true);
  return { payload: previous, key, switched: true, passwordLoginDisabled: disablePasswordLogin, steps };
}
