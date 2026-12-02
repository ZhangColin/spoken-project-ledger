#!/usr/bin/env bash
# 一次性：把 Replit 的 PostgreSQL 备份（prod.dump）恢复到服务器共享库里的 spoken_ledger 库。
# 上线前跑一次。仓库根执行（Windows 用 Git Bash）：deploy/restore-db.sh [dump 文件]   缺省 prod.dump
# 库账号的密码取自 .env.production 里的 DATABASE_URL：本机仓库根有这个文件就自动上传到服务器
# （与 deploy/release.sh 同一规则），没有则用服务器上现有的。所以先跑本脚本、后跑 release.sh 也成立。
# 做的事：
#   ① 上传 dump 到服务器 ~/spoken-ledger-restore.dump（服务器上已有内容一致的副本则跳过）；
#   ② 经 infra 的 ensure-db-user.sh 建库建号——幂等：建 spoken_ledger 库＋同名低权限账号；
#   ③ 应用容器在跑则先停（恢复期间不对外服务），在 semgravio-pg 容器内恢复：
#        pg_restore 转纯 SQL → 过滤 pg_attver → psql 灌入
#        pg_attver 是 Replit 定制 PG 的私有列参数，社区版不认识；不滤掉的话
#        pg_restore 会把 CREATE TABLE 连同它一起整批拒绝，表建不起来
#        --clean --if-exists         库里有旧数据就先删再灌——切换当天拿新 dump 重跑本脚本即可覆盖
#        --no-owner --no-privileges  对象归 spoken_ledger 所有，不依赖 Replit 侧的角色
#        --schema=public             只恢复应用自己的表，跳过 Replit 内部的 _system 模式
#   ④ 更新统计信息、打印各表行数；第 ③ 步停过应用就重新启动；删除服务器上的 dump 副本。
# 只动 spoken_ledger 这一个库；共享库实例里其它服务的数据不受影响。会改动服务器状态，只在显式执行时生效。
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
DUMP="${1:-prod.dump}"
DUMP_NAME=spoken-ledger-restore.dump

echo "== 1/5 本地前置：密钥与 dump 文件 =="
[ -f "$SSH_KEY" ] || { echo "错误：找不到密钥 $SSH_KEY（可用 SSH_KEY=... 覆盖）"; exit 1; }
[ -f "$DUMP" ] || { echo "错误：找不到 dump 文件 $DUMP（用法：deploy/restore-db.sh [dump 文件]）"; exit 1; }
LOCAL_SIZE=$(wc -c < "$DUMP")
[ "$LOCAL_SIZE" -gt 100000 ] || { echo "错误：$DUMP 只有 $LOCAL_SIZE 字节——不像 pg_dump 备份本体"; exit 1; }
LOCAL_SHA=$(sha256sum "$DUMP" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$DUMP" | cut -d' ' -f1)
echo "   $DUMP：$(( LOCAL_SIZE / 1048576 )) MB，sha256 ${LOCAL_SHA:0:16}…"

echo "== 2/5 SSH 连通＋同步服务器环境值（本机有 .env.production 才上传，没有则用服务器上现有的） =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes -o ConnectTimeout=15 "$REMOTE" true
if [ -f .env.production ]; then
  if grep -v '^[[:space:]]*#' .env.production | grep -q 'CHANGE_ME'; then
    echo "错误：本机 .env.production 还含占位值 CHANGE_ME——先填好再跑" >&2
    exit 1
  fi
  "$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
mkdir -p "$APP_PATH"
REMOTE
  "$SCP_CMD" -q -i "$SSH_KEY_ARG" .env.production "$REMOTE:$REMOTE_DIR/.env.production"
  "$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
chmod 600 "$APP_PATH/.env.production"
REMOTE
  echo "   ✓ 已上传 .env.production"
else
  echo "   本机没有 .env.production，使用服务器上现有的"
fi

echo "-- 远端前置检查"
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" \
  "REMOTE_DIR=$REMOTE_DIR INFRA_DIR=$INFRA_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi

bad=0
st=$(docker inspect -f '{{.State.Health.Status}}' semgravio-pg 2>/dev/null || echo missing)
if [ "$st" = "healthy" ]; then echo "   ✓ semgravio-pg healthy"; else echo "   ✗ 共享数据库 semgravio-pg：$st"; bad=1; fi
if [ -x "$INFRA_PATH/ensure-db-user.sh" ]; then echo "   ✓ 建库建号脚本 $INFRA_PATH/ensure-db-user.sh"; else
  echo "   ✗ 缺 $INFRA_PATH/ensure-db-user.sh（infra 未起栈或路径不对）"; bad=1; fi
if [ -f "$APP_PATH/.env.production" ]; then
  db_url=$(grep -E '^DATABASE_URL=' "$APP_PATH/.env.production" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true)
  if [[ "$db_url" =~ ^postgres(ql)?://spoken_ledger:([^@[:space:]]+)@semgravio-pg:5432/spoken_ledger ]]; then
    echo "   ✓ DATABASE_URL 指向 semgravio-pg:5432/spoken_ledger（密码取自这里）"
  else
    echo "   ✗ DATABASE_URL 须形如 postgres://spoken_ledger:<密码>@semgravio-pg:5432/spoken_ledger（见 deploy/env.app.example）"; bad=1
  fi
else
  echo "   ✗ 缺 $APP_PATH/.env.production（模板 deploy/env.app.example；本机仓库根放一份会自动上传）"; bad=1
fi
[ "$bad" = 0 ] || { echo "远端前置检查未过：按上面 ✗ 补齐后重跑"; exit 1; }
REMOTE

echo "== 3/5 上传 dump（服务器上已有内容一致的副本则跳过） =="
REMOTE_SHA=$("$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "sha256sum \"\$HOME/$DUMP_NAME\" 2>/dev/null | cut -d' ' -f1 || true")
if [ "$REMOTE_SHA" = "$LOCAL_SHA" ]; then
  echo "   服务器上已有同一份 dump，跳过上传"
else
  echo "   上传中（约 $(( LOCAL_SIZE / 1048576 )) MB）…"
  "$SCP_CMD" -q -i "$SSH_KEY_ARG" -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$DUMP" "$REMOTE:$DUMP_NAME"
  REMOTE_SHA=$("$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "sha256sum \"\$HOME/$DUMP_NAME\" | cut -d' ' -f1")
  [ "$REMOTE_SHA" = "$LOCAL_SHA" ] || { echo "错误：上传后校验不一致（服务器 ${REMOTE_SHA:0:16}… ≠ 本地 ${LOCAL_SHA:0:16}…），重跑本脚本"; exit 1; }
  echo "   ✓ 上传完成，sha256 一致"
fi

echo "== 4/5 服务器：建库建号 → 恢复 =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" \
  "REMOTE_DIR=$REMOTE_DIR INFRA_DIR=$INFRA_DIR DUMP_NAME=$DUMP_NAME bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi
db_url=$(grep -E '^DATABASE_URL=' "$APP_PATH/.env.production" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true)
[[ "$db_url" =~ ^postgres(ql)?://spoken_ledger:([^@[:space:]]+)@semgravio-pg:5432/spoken_ledger ]] || { echo "✗ DATABASE_URL 格式不对"; exit 1; }
db_pass="${BASH_REMATCH[2]}"

echo "-- 建库建号（infra 的 ensure-db-user.sh，幂等；它的 stdout 是账号密码分片，不回显）"
( cd "$INFRA_PATH" && DB_PASSWORD="$db_pass" ./ensure-db-user.sh spoken_ledger >/dev/null )
echo "   ✓ 库与账号 spoken_ledger 就绪"

stopped=""
for c in spoken-ledger-web spoken-ledger-api; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null || true)" = true ]; then
    docker stop "$c" >/dev/null
    stopped="$stopped $c"
  fi
done
[ -z "$stopped" ] || echo "-- 应用容器已暂停（$stopped），恢复完成后启动"

echo "-- 恢复 $DUMP_NAME → spoken_ledger（纯 SQL 管道，滤掉 Replit 私有参数 pg_attver）"
restore_failed=0
docker exec -i semgravio-pg pg_restore --clean --if-exists --no-owner --no-privileges --schema=public -f - \
  < "$HOME/$DUMP_NAME" \
  | sed '/pg_attver/d' \
  | docker exec -i semgravio-pg psql -U spoken_ledger -d spoken_ledger -v ON_ERROR_STOP=1 -q \
  || restore_failed=1

for c in $stopped; do
  docker start "$c" >/dev/null
done
[ -z "$stopped" ] || echo "-- 应用容器已重新启动"
[ "$restore_failed" = 0 ] || { echo "✗ pg_restore 报错（上方为 PostgreSQL 输出）；库可能不完整，排除原因后重跑本脚本即可"; exit 1; }

echo "-- 更新统计信息并核对各表行数："
docker exec -i semgravio-pg psql -U spoken_ledger -d spoken_ledger -v ON_ERROR_STOP=1 -Atq <<'SQL'
SELECT format('ANALYZE %I.%I', table_schema, table_name) FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name
\gexec
SELECT '     ' || table_name || ': ' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I', table_name), false, true, '')))[1]::text
FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;
SQL
rm -f "$HOME/$DUMP_NAME"
REMOTE

echo "== 5/5 完成：数据库已恢复到服务器 spoken_ledger 库，接着 deploy/release.sh 发布 =="
