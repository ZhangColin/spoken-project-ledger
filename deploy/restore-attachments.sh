#!/usr/bin/env bash
# 一次性：把 Replit 导出的附件备份（scripts/attachments-export.tar.gz，含 manifest.json 与
# files/）导入服务器上 spoken-ledger-minio 容器的私有桶。
# 前提：deploy/release.sh 已至少成功发布一次（api 容器在跑，导入器与 STORAGE_* 配置都在容器里）。
# 仓库根执行（Windows 用 Git Bash）：deploy/restore-attachments.sh [tar.gz 路径]
# 做的事：
#   ① 上传 tar.gz 到服务器（已有内容一致的副本则跳过，上传后校验 sha256）；
#   ② 服务器上解开，docker cp 进 api 容器；
#   ③ 在 api 容器内执行 node dist/import-attachments.mjs（幂等：重复执行覆盖同名对象；
#      桶不存在自动创建；逐对象校验字节数；旧 GCS 的 "custom:aclPolicy" 元数据映射为
#      S3 的 "acl-policy" 键——运行时鉴权读的就是它）；
#   ④ 清理服务器与容器内的临时文件。
# 只写对象存储，不动数据库。会改动服务器状态，只在显式执行时生效。
# 连接参数与 deploy/release.sh 同套默认、同法覆盖（SERVER_HOST / SERVER_USER / SSH_KEY / REMOTE_DIR）。
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_HOST="${SERVER_HOST:-3.70.172.160}"
SERVER_USER="${SERVER_USER:-ubuntu}"
SSH_KEY="${SSH_KEY:-$HOME/ssh/semgravio-eu-1.pem}"
# shellcheck source=deploy/ssh-lib.sh
. "$(dirname "$0")/ssh-lib.sh"
REMOTE_DIR="${REMOTE_DIR:-spoken-ledger}"
REMOTE="${SERVER_USER}@${SERVER_HOST}"
ARCHIVE="${1:-scripts/attachments-export.tar.gz}"
REMOTE_NAME=spoken-ledger-attachments.tar.gz

echo "== 1/4 本地前置：密钥与附件备份 =="
[ -f "$SSH_KEY" ] || { echo "错误：找不到密钥 $SSH_KEY（可用 SSH_KEY=... 覆盖）"; exit 1; }
[ -f "$ARCHIVE" ] || { echo "错误：找不到 $ARCHIVE（用法：deploy/restore-attachments.sh [tar.gz 路径]）"; exit 1; }
LOCAL_SHA=$(sha256sum "$ARCHIVE" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$ARCHIVE" | cut -d' ' -f1)
echo "   $ARCHIVE：$(du -h "$ARCHIVE" | cut -f1)，sha256 ${LOCAL_SHA:0:16}…"

echo "== 2/4 SSH 连通＋api 容器前置检查 =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes -o ConnectTimeout=15 "$REMOTE" true
running=$("$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" \
  "docker inspect -f '{{.State.Running}}' spoken-ledger-api 2>/dev/null || echo missing")
[ "$running" = "true" ] || { echo "错误：spoken-ledger-api 容器未运行（$running）——先跑 deploy/release.sh"; exit 1; }
echo "   ✓ spoken-ledger-api 运行中"

echo "== 3/4 上传附件备份（服务器上已有内容一致的副本则跳过） =="
REMOTE_SHA=$("$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "sha256sum \"\$HOME/$REMOTE_NAME\" 2>/dev/null | cut -d' ' -f1 || true")
if [ "$REMOTE_SHA" = "$LOCAL_SHA" ]; then
  echo "   服务器上已有同一份备份，跳过上传"
else
  "$SCP_CMD" -q -i "$SSH_KEY_ARG" -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$ARCHIVE" "$REMOTE:$REMOTE_NAME"
  REMOTE_SHA=$("$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "sha256sum \"\$HOME/$REMOTE_NAME\" | cut -d' ' -f1")
  [ "$REMOTE_SHA" = "$LOCAL_SHA" ] || { echo "错误：上传后校验不一致，重跑本脚本"; exit 1; }
  echo "   ✓ 上传完成，sha256 一致"
fi

echo "== 4/4 服务器：解开 → 拷入 api 容器 → 导入 → 清理 =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "REMOTE_DIR=$REMOTE_DIR REMOTE_NAME=$REMOTE_NAME bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
WORK="$APP_PATH/attachments-restore-tmp"
rm -rf "$WORK"
mkdir -p "$WORK"
tar -xzf "$HOME/$REMOTE_NAME" -C "$WORK"
[ -f "$WORK/manifest.json" ] || { echo "✗ 备份里没有 manifest.json"; rm -rf "$WORK"; exit 1; }

docker cp "$WORK" spoken-ledger-api:/tmp/attachments-export
docker exec spoken-ledger-api node dist/import-attachments.mjs /tmp/attachments-export
docker exec spoken-ledger-api rm -rf /tmp/attachments-export

rm -rf "$WORK" "$HOME/$REMOTE_NAME"
REMOTE

DOMAIN=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' deploy/nginx/spoken-ledger.conf | awk '{print $2}' | tr -d ';')
echo "== 完成：附件已导入服务器 MinIO。浏览器打开 https://$DOMAIN 验证历史附件可打开 =="
