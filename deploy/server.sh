#!/usr/bin/env bash
# Spoken Project Ledger 服务器日常运维小工具（thin ssh 封装）。
# 仓库根执行：deploy/server.sh <子命令>
#   status            容器概览（spoken-ledger-* ＋ semgravio-nginx/pg）＋证书剩余有效期
#   logs [api|web|minio]  跟应用容器日志（缺省 api，最近 200 行起）
#   restart           重启 api＋web 容器——只重启、不重建镜像（秒级）；换版本/改环境值不走这里
#   smoke             重跑冒烟断言（与发布同一脚本 deploy/smoke-remote.sh）
#   dump              pg_dump 备份 spoken_ledger 库到服务器 ~/backup-spoken_ledger-<时间>.dump
#   sh                登服务器交互 shell
#   help              打印用法（无参数同）
# 连接参数与 deploy/release.sh 同套默认、同法覆盖（SERVER_HOST / SERVER_USER / SSH_KEY / REMOTE_DIR / INFRA_DIR）。
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_HOST="${SERVER_HOST:-3.70.172.160}"
SERVER_USER="${SERVER_USER:-ubuntu}"
SSH_KEY="${SSH_KEY:-$HOME/ssh/semgravio-eu-1.pem}"
# shellcheck source=deploy/ssh-lib.sh
. "$(dirname "$0")/ssh-lib.sh"
REMOTE_DIR="${REMOTE_DIR:-spoken-ledger}"
INFRA_DIR="${INFRA_DIR:-semgravio-infra}"
REMOTE="${SERVER_USER}@${SERVER_HOST}"

usage() { sed -n '2,14p' "$0"; }

ssh_cmd() { "$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "$@"; }

case "${1:-help}" in
  status)
    ssh_cmd "docker ps -a --format 'table {{.Names}}\t{{.Status}}' | grep -E 'spoken-ledger|semgravio-nginx|semgravio-pg' || echo '（没有相关容器）'"
    # 证书剩余有效期：看站点配置引用的那一张（门禁复制证书只增不删，换域名后旧证书还留在目录里，
    # 不能按通配取第一张）
    cert_name=$(grep -m1 -E '^[[:space:]]*ssl_certificate[[:space:]]' deploy/nginx/spoken-ledger.conf | awk '{print $2}' | tr -d ';' | sed 's#.*/##')
    ssh_cmd "INFRA_DIR=$INFRA_DIR CERT_NAME='$cert_name' bash -s" <<'REMOTE'
set -euo pipefail
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi
cert="$INFRA_PATH/nginx/certs/spoken-ledger/$CERT_NAME"
if [ -f "$cert" ]; then
  end=$(date -d "$(openssl x509 -enddate -noout -in "$cert" | cut -d= -f2)" +%s)
  subject=$(openssl x509 -subject -noout -in "$cert" | sed -E 's/^subject=CN *= *//')
  echo "证书 $CERT_NAME（域名 $subject）"
  echo "  到期：$(date -u -d "@$end" '+%Y-%m-%d %H:%M UTC')，剩余 $(( (end - $(date +%s)) / 86400 )) 天"
else
  echo "（共享 nginx 侧还没有 spoken-ledger 证书——尚未经门禁安装）"
fi
REMOTE
    ;;
  logs)
    svc="${2:-api}"
    case "$svc" in api|web|minio) ;; *) echo "未知服务：$svc（api|web|minio）" >&2; exit 64 ;; esac
    "$SSH_CMD" -i "$SSH_KEY_ARG" "$REMOTE" "docker logs -f --tail=200 spoken-ledger-$svc"
    ;;
  restart)
    ssh_cmd "docker restart spoken-ledger-web spoken-ledger-api"
    ;;
  smoke)
    DOMAIN=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' deploy/nginx/spoken-ledger.conf | awk '{print $2}' | tr -d ';')
    ssh_cmd "REMOTE_DIR=$REMOTE_DIR DOMAIN=$DOMAIN bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then cd "$REMOTE_DIR"; else cd "$HOME/$REMOTE_DIR"; fi
DOMAIN="$DOMAIN" bash deploy/smoke-remote.sh
REMOTE
    ;;
  dump)
    ts=$(date +%Y%m%d-%H%M%S)
    out="backup-spoken_ledger-${ts}.dump"
    ssh_cmd "docker exec semgravio-pg pg_dump -U spoken_ledger -d spoken_ledger -Fc > \"\$HOME/$out\" && ls -lh \"\$HOME/$out\""
    ;;
  sh)
    "$SSH_CMD" -i "$SSH_KEY_ARG" -t "$REMOTE"
    ;;
  help)
    usage
    ;;
  *)
    usage >&2
    exit 64
    ;;
esac
