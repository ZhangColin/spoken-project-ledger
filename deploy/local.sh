#!/usr/bin/env bash
# Spoken Project Ledger 本地开发（Windows Git Bash / macOS 通用）
#
# 子命令：
#   init                首次准备：生成仓库根 .env（随机密码）→ 起依赖 → 建桶
#   up                  启动本地依赖（PostgreSQL + MinIO）
#   down                停止并删除本地容器（数据卷保留；加 -v 才删卷，别加）
#   status              本地容器概览
#   logs [db|minio]     跟依赖日志
#   restore-db [dump]   把 prod.dump 恢复到本地库（覆盖本地现有数据；缺省仓库根 prod.dump）
#   import-attachments  把 scripts/attachments-export 的附件导入本地 MinIO（幂等）
#   api                 前台启动 API（http://localhost:5000，终端保持运行）
#   web                 前台启动前端（http://localhost:5173，/api 代理到 5000）
#
# 日常开发：两个终端分别跑 deploy/local.sh api 与 deploy/local.sh web。
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="docker compose -f deploy/local.compose.yml --env-file .env"

need_env() {
  [ -f .env ] || { echo "错误：缺仓库根 .env——先跑 deploy/local.sh init 或 cp deploy/env.local.example .env 后填值" >&2; exit 1; }
  if grep -v '^[[:space:]]*#' .env | grep -q 'CHANGE_ME'; then
    echo "错误：.env 还含占位值 CHANGE_ME，先填好" >&2
    exit 1
  fi
}

load_env() {
  need_env
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
}

wait_healthy() { # $1=服务名 $2=超时秒
  local i=0
  until [ "$(docker inspect -f '{{.State.Health.Status}}' "spoken-ledger-local-$1-1" 2>/dev/null || echo missing)" = "healthy" ]; do
    i=$((i+1)); [ "$i" -ge "$2" ] && { echo "错误：$1 未就绪，看日志：deploy/local.sh logs $1" >&2; exit 1; }
    sleep 1
  done
}

cmd_init() {
  if [ ! -f .env ]; then
    echo "== 生成 .env（随机本地密码；登录值取自 temp.env） =="
    DB_PASS=$(openssl rand -hex 16)
    MINIO_USER=localadmin
    MINIO_PASS=$(openssl rand -hex 16)
    APP_USER=$(node -p "JSON.parse(require('fs').readFileSync('temp.env','utf8')).APP_LOGIN_USERNAME")
    APP_PASS=$(node -p "JSON.parse(require('fs').readFileSync('temp.env','utf8')).APP_LOGIN_PASSWORD")
    sed -e "s/^POSTGRES_PASSWORD=CHANGE_ME/POSTGRES_PASSWORD=$DB_PASS/" \
        -e "s/^MINIO_ROOT_USER=CHANGE_ME/MINIO_ROOT_USER=$MINIO_USER/" \
        -e "s/^MINIO_ROOT_PASSWORD=CHANGE_ME/MINIO_ROOT_PASSWORD=$MINIO_PASS/" \
        -e "s|^DATABASE_URL=postgres://spoken_ledger:CHANGE_ME@|DATABASE_URL=postgres://spoken_ledger:$DB_PASS@|" \
        -e "s/^STORAGE_ACCESS_KEY=CHANGE_ME/STORAGE_ACCESS_KEY=$MINIO_USER/" \
        -e "s/^STORAGE_SECRET_KEY=CHANGE_ME/STORAGE_SECRET_KEY=$MINIO_PASS/" \
        -e "s/^APP_LOGIN_USERNAME=CHANGE_ME/APP_LOGIN_USERNAME=$APP_USER/" \
        -e "s|^APP_LOGIN_PASSWORD=CHANGE_ME|APP_LOGIN_PASSWORD=$APP_PASS|" \
        deploy/env.local.example > .env
    if grep -v '^[[:space:]]*#' .env | grep -q 'CHANGE_ME'; then
      echo "错误：.env 生成后仍含 CHANGE_ME，请人工检查 .env" >&2
      exit 1
    fi
    echo "   ✓ .env 已生成"
  fi
  cmd_up
  echo ""
  echo "下一步：deploy/local.sh restore-db && deploy/local.sh import-attachments"
  echo "然后两个终端分别：deploy/local.sh api ｜ deploy/local.sh web"
}

cmd_up() {
  need_env
  $COMPOSE up -d
  wait_healthy db 60
  wait_healthy minio 60
  $COMPOSE ps
}

cmd_restore_db() {
  load_env
  local dump="${1:-prod.dump}"
  [ -f "$dump" ] || { echo "错误：找不到 $dump" >&2; exit 1; }
  echo "== 恢复 $dump → 本地库 $POSTGRES_DB（覆盖现有数据；滤掉 Replit 私有参数 pg_attver） =="
  docker exec -i "spoken-ledger-local-db-1" \
    pg_restore --clean --if-exists --no-owner --no-privileges --schema=public -f - < "$dump" \
    | sed '/pg_attver/d' \
    | docker exec -i "spoken-ledger-local-db-1" \
      psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -q
  echo "-- 各表行数："
  docker exec -i "spoken-ledger-local-db-1" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atq <<'SQL'
SELECT table_name || ': ' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I', table_name), false, true, '')))[1]::text
FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;
SQL
  echo "== 恢复完成 =="
}

cmd_import_attachments() {
  load_env
  (cd artifacts/api-server && npx tsx scripts/import-attachments.ts ../../scripts/attachments-export)
}

cmd_api() {
  load_env
  exec pnpm --filter @workspace/api-server run dev
}

cmd_web() {
  load_env
  # 不传 BASE_PATH（缺省 /）：Git Bash 会把 BASE_PATH=/ 转成 C:/Program Files/Git/
  local api_port="${PORT:-5100}"
  PORT=5173 API_PROXY_TARGET="http://localhost:$api_port" \
    exec pnpm --filter @workspace/spoken-project-ledger run dev
}

cmd_status() {
  $COMPOSE ps 2>/dev/null || echo "（本地容器未创建）"
}

cmd_logs() {
  $COMPOSE logs -f --tail=100 "${1:-}"
}

cmd_down() {
  $COMPOSE down
}

case "${1:-}" in
  init) cmd_init ;;
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
  logs) shift; cmd_logs "$@" ;;
  restore-db) shift; cmd_restore_db "$@" ;;
  import-attachments) cmd_import_attachments ;;
  api) cmd_api ;;
  web) cmd_web ;;
  *)
    sed -n '2,17p' "$0"
    exit 64
    ;;
esac
