#!/usr/bin/env bash
# 选择 SSH / SCP 客户端与密钥路径形式。被 deploy/release.sh、server.sh、
# restore-db.sh、restore-attachments.sh source；不单独执行。
#
# 为什么需要这一段：Windows Git Bash 自带的 ssh 用 passwd 里的家目录定位
# known_hosts（不是 $HOME），家目录含非 ASCII 字符时（例如 C:\Users\赵元章）
# 路径会被转成 GBK 字节去 fopen，结果是：
#   debug1: load_hostkeys: fopen /c/Users/\325\324.../.ssh/known_hosts: No such file
#   Host key verification failed.
# 而且 `export HOME=/c/ProgramData/...` 也改不了它（ssh 不读 $HOME）。
#
# 处理方式：Windows 上如果装了原生 OpenSSH，就改用它。原生客户端按 UTF-16
# 解析路径，known_hosts 走 %USERPROFILE%\.ssh\known_hosts，密钥用 cygpath 转成
# Windows 形式传入。其它平台保持系统自带的 ssh/scp 不变。
#
# 显式覆盖（会跳过上面的自动选择）：
#   SSH_CMD=/path/to/ssh SCP_CMD=/path/to/scp deploy/release.sh
SSH_CMD="${SSH_CMD:-}"
SCP_CMD="${SCP_CMD:-}"
SSH_KEY="${SSH_KEY:-}"
SSH_KEY_ARG="${SSH_KEY_ARG:-$SSH_KEY}"

if [ -z "$SSH_CMD" ]; then
  SSH_CMD=ssh
  SCP_CMD="${SCP_CMD:-scp}"
  if [ -x /c/Windows/System32/OpenSSH/ssh.exe ] \
     && [ -x /c/Windows/System32/OpenSSH/scp.exe ] \
     && command -v cygpath >/dev/null 2>&1; then
    SSH_CMD=/c/Windows/System32/OpenSSH/ssh.exe
    SCP_CMD=/c/Windows/System32/OpenSSH/scp.exe
    if [ -n "$SSH_KEY" ] && [ -f "$SSH_KEY" ]; then
      SSH_KEY_ARG=$(cygpath -w "$SSH_KEY")
    fi
  fi
else
  SCP_CMD="${SCP_CMD:-scp}"
fi

export SSH_CMD SCP_CMD SSH_KEY_ARG
