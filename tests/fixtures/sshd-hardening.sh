#!/bin/sh
# 在 Debian 容器里以 root 身份实测「关闭密码登录」的完整命令（Worker 实际下发的那条）。
# 默认用伪造的 sshd_config、sshd 桩，外加一个名字叫 sshd、忽略 HUP 的常驻进程（给重载兜底那一步用）；
# 挂了 /debs（openssh-server 及依赖的 .deb）就离线装上真实 OpenSSH，最后用真 sshd 和真实的密码 / 密钥登录再验一遍。
# 由 tests/sshd-hardening.container.mjs 调用：apply.txt / revert.txt / cancel.txt / deploy.txt 是从当前代码生成的命令。

set -u
cd /t || exit 1
mkdir -p /etc/ssh
pass=0; fail=0
ok() { pass=$((pass + 1)); echo "  ✔ $1"; }
bad() { fail=$((fail + 1)); echo "  ✖ $1: $2"; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$3], got [$2]"; fi; }
# 自动还原的等待时间用环境变量缩短到 2 秒；生产环境不设这个变量，默认 180 秒。
runf() { REVERT_SECONDS=2 sh -c "$(cat "$1")" 2>&1; echo "exit=$?"; }
apply() { runf /t/apply.txt; }
pidfile=/run/edgessh-sshd-revert.pid
block_head="# EdgeSSH: disable password login
PasswordAuthentication no
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
# EdgeSSH: end"

real=0
if ls /debs/*.deb >/dev/null 2>&1; then
  # 容器里没有网络，所以离线安装；policy-rc.d 挡住安装脚本去启动服务。
  printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d; chmod +x /usr/sbin/policy-rc.d
  dpkg -i /debs/*.deb > /t/dpkg.log 2>&1 && real=1
  # 真实 sshd -t 需要 /run/sshd 和主机密钥；镜像里都没人替它准备。
  mkdir -p /run/sshd; ssh-keygen -A >/dev/null 2>&1
  echo "(已离线安装：$(/usr/sbin/sshd -V 2>&1 | head -n 1))"
fi

# 重载兜底那一步是「给 pid 文件里的 sshd 进程发 HUP」：放一个名字叫 sshd、忽略 HUP 的常驻进程顶上。真实 OpenSSH 装上后走 service，用不到它。
fake_start() {
  mkdir -p /opt; cp /bin/sleep /opt/sshd
  trap '' HUP; /opt/sshd 3600 & fakepid=$!
  echo "$fakepid" > /var/run/sshd.pid
}
fake_stop() { [ "${fakepid:-}" ] && kill "$fakepid" 2>/dev/null; fakepid=; rm -f /var/run/sshd.pid; }
# 桩模式下从第一节起就要有这个进程，否则每条「应当成功」的路径都会因为重载不了而撤销。
[ "$real" = 1 ] || fake_start

reset() {
  rm -f "$pidfile" /etc/ssh/sshd_config /etc/ssh/sshd_config.edgessh-* /etc/ssh/sshd_config.d/00-edgessh-hardening.conf /t/fake-*
  printf '# sshd_config\nPort 22\n#PasswordAuthentication yes\nX11Forwarding yes\n' > /etc/ssh/sshd_config
  cp -p /etc/ssh/sshd_config /t/original.conf
}

echo "== A. 主配置含 Include（Debian / Ubuntu / RHEL 的默认形态）"
reset
printf 'Include /etc/ssh/sshd_config.d/*.conf\n' | cat - /t/original.conf > /etc/ssh/sshd_config
cp -p /etc/ssh/sshd_config /t/with-include.conf
out=$(apply)
check "apply 报告 APPLIED" "$out" "APPLIED
exit=0"
check "标记块插在主配置最前面" "$(head -n 6 /etc/ssh/sshd_config)" "$block_head
Include /etc/ssh/sshd_config.d/*.conf"
check "其余内容原样保留" "$(tail -n +6 /etc/ssh/sshd_config | cmp -s - /t/with-include.conf && echo same || echo differs)" "same"
check "没有另外写 drop-in 文件" "$(ls /etc/ssh/sshd_config.d 2>/dev/null | wc -l | tr -d ' ')" "0"
check "安排了自动还原" "$([ -f "$pidfile" ] && echo scheduled || echo missing)" "scheduled"
sleep 0.3
check "关闭 0.3 秒后仍然生效（没有立刻还原）" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "1"
out=$(runf /t/cancel.txt)
check "取消自动还原" "$out" "CANCELLED
exit=0"
check "取消后 pid 文件已删" "$([ -f "$pidfile" ] && echo present || echo gone)" "gone"
sleep 3
check "取消后过了原定的还原时间，配置保持不变" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "1"
out=$(runf /t/revert.txt)
check "显式还原" "$out" "REVERTED
exit=0"
check "还原后与改动前逐字节一致" "$(cmp -s /etc/ssh/sshd_config /t/with-include.conf && echo same || echo differs)" "same"
check "临时脚本文件已清理" "$(ls /tmp/edgessh-sshd.* 2>/dev/null | wc -l | tr -d ' ')" "0"

echo "== B. 没有 Include 的主配置：权限与属主不变，重复 apply 不写两遍"
reset
chmod 600 /etc/ssh/sshd_config; chown 0:0 /etc/ssh/sshd_config
out=$(apply)
check "apply 报告 APPLIED" "$out" "APPLIED
exit=0"
check "标记块插在最前面" "$(head -n 6 /etc/ssh/sshd_config)" "$block_head
# sshd_config"
check "权限保持 600" "$(stat -c %a /etc/ssh/sshd_config)" "600"
runf /t/cancel.txt >/dev/null
apply >/dev/null
runf /t/cancel.txt >/dev/null
check "重复 apply 不会写两遍" "$(grep -c '^# EdgeSSH: disable password login$' /etc/ssh/sshd_config)" "1"
runf /t/revert.txt >/dev/null
check "还原后与原文件逐字节一致" "$(cmp -s /etc/ssh/sshd_config /t/original.conf && echo same || echo differs)" "same"
check "还原后权限仍是 600" "$(stat -c %a /etc/ssh/sshd_config)" "600"

echo "== C. 没人来取消时，到点自动还原"
reset
apply >/dev/null
sleep 0.5
check "关闭期间标记块在" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "1"
sleep 3
check "到点后自动还原" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "0"
check "还原后与原文件一致" "$(cmp -s /etc/ssh/sshd_config /t/original.conf && echo same || echo differs)" "same"
check "还原后 pid 文件已清" "$([ -f "$pidfile" ] && echo present || echo gone)" "gone"
check "还原后临时脚本已清理" "$(ls /tmp/edgessh-sshd.* 2>/dev/null | wc -l | tr -d ' ')" "0"

echo "== D. 不是 root 且没有免密 sudo"
reset
out=$(setpriv --reuid 65534 --regid 65534 --clear-groups sh -c "$(cat /t/apply.txt)" 2>&1; echo "exit=$?")
check "报 NEED_ROOT" "$out" "NEED_ROOT
exit=77"
check "配置未被改动" "$(cmp -s /etc/ssh/sshd_config /t/original.conf && echo same || echo differs)" "same"
check "临时脚本已清理" "$(ls /tmp/edgessh-sshd.* 2>/dev/null | wc -l | tr -d ' ')" "0"

echo "== E. 找不到 sshd_config"
reset; rm -f /etc/ssh/sshd_config
out=$(apply)
check "报 NO_SSHD_CONFIG" "$out" "NO_SSHD_CONFIG
exit=78"

# 之后的检查用桩代替 sshd：-t 按开关成功或失败，-T 按文件内容给出有效配置。桩排在 PATH 最前面，盖过真实的 sshd。
mkdir -p /usr/local/sbin
stub() { printf '#!/bin/sh\ncase "$1" in -t) [ -f /t/fake-invalid ] && exit 255; exit 0;; -T) %s;; esac\n' "$1" > /usr/local/sbin/sshd; chmod +x /usr/local/sbin/sshd; }
effective_from_files='if grep -q "PasswordAuthentication no" /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null; then echo "port 22"; echo "passwordauthentication no"; echo "kbdinteractiveauthentication no"; else echo "port 22"; echo "passwordauthentication yes"; fi'

echo "== F. sshd -t 不通过"
reset; touch /t/fake-invalid; stub "$effective_from_files"
out=$(apply)
check "报 CONFIG_INVALID" "$out" "CONFIG_INVALID
exit=79"
check "改动已撤销" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "0"
check "没有留下定时任务" "$([ -f "$pidfile" ] && echo present || echo gone)" "gone"
check "临时脚本已清理" "$(ls /tmp/edgessh-sshd.* 2>/dev/null | wc -l | tr -d ' ')" "0"

echo "== G. 写进去了但有效配置仍然允许密码"
reset; rm -f /t/fake-invalid; stub 'echo "passwordauthentication yes"'
out=$(apply)
check "报 NOT_EFFECTIVE" "$out" "NOT_EFFECTIVE
exit=80"
check "改动已撤销" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "0"
check "没有留下定时任务" "$([ -f "$pidfile" ] && echo present || echo gone)" "gone"

echo "== G2. 密码认证关了，但键盘交互还开着"
reset; stub 'echo "passwordauthentication no"; echo "kbdinteractiveauthentication yes"'
out=$(apply)
check "报 NOT_EFFECTIVE" "$out" "NOT_EFFECTIVE
exit=80"
check "改动已撤销" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "0"
check "没有留下定时任务" "$([ -f "$pidfile" ] && echo present || echo gone)" "gone"

echo "== H. 检查与重载都通过"
reset; stub "$effective_from_files"
out=$(apply)
check "apply 成功" "$out" "APPLIED
exit=0"
out=$(runf /t/cancel.txt)
check "取消成功" "$out" "CANCELLED
exit=0"
out=$(runf /t/revert.txt)
check "还原成功" "$out" "REVERTED
exit=0"

if [ "$real" = 1 ]; then
  echo "== R. 真实 OpenSSH：密码登录真的被关掉，密钥登录不受影响，还原后恢复"
  reset; rm -f /usr/local/sbin/sshd
  useradd -m -s /bin/sh tester 2>/dev/null || true
  echo 'tester:EdgeSSH-test-123' | chpasswd -c SHA512
  ssh-keygen -A >/dev/null 2>&1
  # 最难的一种配置凑在一起：没有 Include、显式 PasswordAuthentication yes、文件末尾还有 Match 块。
  printf '# sshd_config\nPort 22\nPasswordAuthentication yes\nKbdInteractiveAuthentication yes\nUsePAM no\nPermitRootLogin no\nSubsystem sftp internal-sftp\nMatch Group sftp\n  ForceCommand internal-sftp\n' > /etc/ssh/sshd_config
  cp -p /etc/ssh/sshd_config /t/original.conf
  stop_sshd() { [ -f /run/sshd.pid ] && kill "$(cat /run/sshd.pid)" 2>/dev/null; sleep 0.3; rm -f /run/sshd.pid; }
  stop_sshd; /usr/sbin/sshd -E /t/sshd.log
  for i in 1 2 3 4 5 6 7 8 9 10; do [ -f /run/sshd.pid ] && break; sleep 0.2; done
  [ -f /run/sshd.pid ] || echo "  (sshd 没能启动：$(tail -n 3 /t/sshd.log 2>/dev/null | tr '\n' ' '))"
  sshopts="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5"
  printf '#!/bin/sh\necho EdgeSSH-test-123\n' > /t/askpass.sh; chmod +x /t/askpass.sh
  pw_login() { SSH_ASKPASS=/t/askpass.sh SSH_ASKPASS_REQUIRE=force DISPLAY=none setsid -w ssh $sshopts -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1 tester@127.0.0.1 true 2>&1; }
  key_login() { ssh $sshopts -i /root/.ssh/edgessh-test -o IdentitiesOnly=yes -o BatchMode=yes tester@127.0.0.1 true 2>&1; }
  # 只把「Permission denied」算作被拒绝；连不上多半是 sshd 正在重载，稍等重试。
  state() {
    attempt=0
    while :; do
      out=$("$1"); code=$?
      [ "$code" = 0 ] && { echo ok; return; }
      case "$out" in *"Permission denied"*) echo denied; return;; esac
      attempt=$((attempt + 1)); [ "$attempt" -lt 8 ] || { echo "error: $(printf %s "$out" | tr '\n' ' ' | cut -c1-120)"; return; }
      sleep 0.5
    done
  }
  effective() { /usr/sbin/sshd -T 2>/dev/null | grep -i "^$1"; }

  ssh-keygen -q -t ed25519 -N '' -f /root/.ssh/edgessh-test
  b64=$(base64 < /root/.ssh/edgessh-test.pub | tr -d '=\n')
  sed "s|printf %s [A-Za-z0-9+/][A-Za-z0-9+/]*|printf %s $b64|g" /t/deploy.txt > /t/deploy-real.txt
  check "改动前：密码登录可用" "$(state pw_login)" "ok"
  check "改动前：sshd -T 报告密码登录开着" "$(effective passwordauthentication)" "passwordauthentication yes"
  out=$(su - tester -c "$(cat /t/deploy-real.txt)" 2>&1)
  check "用真实的部署命令把公钥写到 tester 的 authorized_keys" "$out" "1"
  check "改动前：密钥登录可用" "$(state key_login)" "ok"
  out=$(apply)
  check "apply 成功" "$out" "APPLIED
exit=0"
  check "真实 sshd -T：passwordauthentication" "$(effective passwordauthentication)" "passwordauthentication no"
  check "真实 sshd -T：kbdinteractiveauthentication" "$(effective kbdinteractiveauthentication)" "kbdinteractiveauthentication no"
  check "Match 块仍在原处、未被破坏" "$(tail -n 2 /etc/ssh/sshd_config)" "Match Group sftp
  ForceCommand internal-sftp"
  check "改动后：密码登录被拒绝" "$(state pw_login)" "denied"
  check "改动后：密钥登录仍然可用" "$(state key_login)" "ok"
  out=$(runf /t/cancel.txt)
  check "取消自动还原" "$out" "CANCELLED
exit=0"
  out=$(runf /t/revert.txt)
  check "显式还原" "$out" "REVERTED
exit=0"
  check "还原后：密码登录恢复" "$(state pw_login)" "ok"
  check "还原后：配置与原文件逐字节一致" "$(cmp -s /etc/ssh/sshd_config /t/original.conf && echo same || echo differs)" "same"
  apply >/dev/null
  sleep 0.3
  check "关闭期间：密码登录被拒绝" "$(state pw_login)" "denied"
  sleep 3
  check "没人取消，到点自动还原后：密码登录恢复" "$(state pw_login)" "ok"
  stop_sshd
fi

echo "== K. 写进去了，但没有一种办法能让 sshd 重新加载"
# 上一节成功的 apply 会把脚本留给后台任务，等那个任务醒来（2 秒）它才会清理自己的文件。
sleep 2.2
reset; rm -f /usr/local/sbin/sshd
[ -x /usr/sbin/service ] && mv /usr/sbin/service /t/service.off
if [ "$real" = 1 ]; then [ -f /run/sshd.pid ] && kill "$(cat /run/sshd.pid)" 2>/dev/null; sleep 0.3; rm -f /run/sshd.pid; else fake_stop; fi
out=$(apply)
check "报 RELOAD_FAILED" "$out" "RELOAD_FAILED
exit=83"
check "改动已撤销" "$(grep -c 'PasswordAuthentication no' /etc/ssh/sshd_config)" "0"
check "没有留下定时任务" "$([ -f "$pidfile" ] && echo present || echo gone)" "gone"
check "临时脚本已清理" "$(ls /tmp/edgessh-sshd.* 2>/dev/null | wc -l | tr -d ' ')" "0"
[ -x /t/service.off ] && mv /t/service.off /usr/sbin/service

echo
echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
