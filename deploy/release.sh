#!/usr/bin/env bash
# 一键发布 Spoken Project Ledger 到 semgravio-eu-1：
#   同步服务器输入 → 远端前置检查 → 打包（记录 HEAD revision）→ 上传 → 服务器解包
#   （不覆盖现网 env 与证书）→ 镜像构建启动（api＋web＋minio）→ 共享 nginx 配置/证书
#   经门禁安装 → 就绪等待 → HTTPS 冒烟。
# 仓库根执行：deploy/release.sh（PowerShell 里：bash deploy/release.sh）
# 平台是 infra 的普通接入方（与 aiplatform / SiounexPP 相同）：发布前检查共享基础设施
# （semgravio-nginx 健康、webnet 在、semgravio-pg 健康且库账号可连），自己的 conf 经门禁
# （infra 的 install-nginx-conf.sh：撞车即拒、nginx -t 通过才 reload、失败自动回滚）安装。
# 任一阶段失败即非零退出；本脚本会改动服务器状态，只在显式执行时生效。
#
# 可覆盖变量（默认＝法兰克福现网，沿用 aiplatform / SiounexPP 的连接参数）：
#   SERVER_HOST=3.70.172.160   SERVER_USER=ubuntu   SSH_KEY=$HOME/ssh/semgravio-eu-1.pem
#   REMOTE_DIR=spoken-ledger（相对服务器 $HOME；绝对路径以 / 开头也可）
#   INFRA_DIR=semgravio-infra（相对服务器 $HOME；共享 infra 单元目录，门禁脚本所在）
# 常用开关：SKIP_BUILD=1 复用 dist/ 里最新的包只发布；ALLOW_DIRTY=1 带脏打包。
# 服务器侧日常运维（看状态/日志/重启/冒烟/备份）用 deploy/server.sh。
#
# 服务器一次性输入（都不入 Git、不进部署包）——本机有就自动上传，没有则沿用服务器上现有的：
#   .env.production   服务器环境值（模板 deploy/env.app.example）
#   deploy/certs/     证书与私钥，沿用证书商原文件名；用哪两个文件以 deploy/nginx/spoken-ledger.conf 为准
# 续证书＝用同名新文件覆盖本机 deploy/certs/ 下的旧文件，重跑本脚本（镜像层有缓存，很快）。
# 数据库恢复不归本脚本：首次上线前先跑 deploy/restore-db.sh；附件导入用 deploy/restore-attachments.sh。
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
CONF=deploy/nginx/spoken-ledger.conf

echo "== 0/7 本地前置：密钥与站点配置 =="
[ -f "$SSH_KEY" ] || { echo "错误：找不到密钥 $SSH_KEY（可用 SSH_KEY=... 覆盖）"; exit 1; }
# 域名与证书文件名都以站点配置为准：换域名、换证书文件名只改那一个文件
DOMAIN=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
CERT_NAMES=$(grep -oE '/etc/nginx/certs/spoken-ledger/[^;[:space:]]+' "$CONF" | sed 's#.*/##' | sort -u | tr '\n' ' ')
[ -n "$DOMAIN" ] && [ -n "$CERT_NAMES" ] || { echo "错误：从 $CONF 读不出 server_name 或证书路径"; exit 1; }
# MinIO 容器名以编排为准：STORAGE_ENDPOINT 必须写容器全名——短名（minio）是共用网络上的别名，
# 会解析到别的项目的同名容器
MINIO_CN=$(sed -n 's/^[[:space:]]*container_name:[[:space:]]*\(spoken-ledger-[a-z0-9-]*minio\)[[:space:]]*$/\1/p' deploy/app.compose.yml)
[ -n "$MINIO_CN" ] || { echo "错误：从 deploy/app.compose.yml 读不出 MinIO 容器名"; exit 1; }

echo "== 1/7 SSH 连通 =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes -o ConnectTimeout=15 "$REMOTE" true

echo "== 2/7 同步服务器一次性输入（本机有才上传；没有则沿用服务器上现有的） =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
mkdir -p "$APP_PATH/deploy/certs"
REMOTE
if [ -f .env.production ]; then
  if grep -v '^[[:space:]]*#' .env.production | grep -q 'CHANGE_ME'; then
    echo "错误：本机 .env.production 还含占位值 CHANGE_ME——先填好，免得把服务器上可用的环境值覆盖成模板" >&2
    exit 1
  fi
  "$SCP_CMD" -q -i "$SSH_KEY_ARG" .env.production "$REMOTE:$REMOTE_DIR/.env.production"
  echo "   ✓ 已上传 .env.production"
else
  echo "   本机没有 .env.production，沿用服务器上现有的"
fi
if ls deploy/certs/* >/dev/null 2>&1; then
  "$SCP_CMD" -q -i "$SSH_KEY_ARG" deploy/certs/* "$REMOTE:$REMOTE_DIR/deploy/certs/"
  echo "   ✓ 已上传 deploy/certs/：$(ls deploy/certs | tr '\n' ' ')"
else
  echo "   本机 deploy/certs/ 为空，沿用服务器上现有的"
fi
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
if [ -f "$APP_PATH/.env.production" ]; then chmod 600 "$APP_PATH/.env.production"; fi
if ls "$APP_PATH"/deploy/certs/* >/dev/null 2>&1; then
  chmod 644 "$APP_PATH"/deploy/certs/*
  find "$APP_PATH/deploy/certs" -name '*.key' -exec chmod 600 {} +
fi
REMOTE

echo "== 3/7 远端前置检查（上传与构建之前；缺项即中止，不改任何服务器状态） =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" \
  "REMOTE_DIR=$REMOTE_DIR INFRA_DIR=$INFRA_DIR DOMAIN=$DOMAIN CERT_NAMES='$CERT_NAMES' MINIO_CN='$MINIO_CN' bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi

bad=0
st=$(docker inspect -f '{{.State.Health.Status}}' semgravio-nginx 2>/dev/null || echo missing)
if [ "$st" != "healthy" ]; then
  echo "   ✗ 共享 nginx semgravio-nginx：$st"; bad=1
else
  echo "   ✓ semgravio-nginx healthy"
fi
if ! docker network inspect webnet >/dev/null 2>&1; then
  echo "   ✗ 网络 webnet 缺失"; bad=1
else
  echo "   ✓ webnet 存在"
fi
st=$(docker inspect -f '{{.State.Health.Status}}' semgravio-pg 2>/dev/null || echo missing)
if [ "$st" != "healthy" ]; then
  echo "   ✗ 共享数据库 semgravio-pg：$st"; bad=1
else
  echo "   ✓ semgravio-pg healthy"
fi

ENV_FILE="$APP_PATH/.env.production"
if [ ! -f "$ENV_FILE" ]; then
  echo "   ✗ 缺 $ENV_FILE（模板 deploy/env.app.example；本机仓库根放一份 .env.production 会自动上传）"
  bad=1
else
  env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true; }
  check_required() {
    local v; v=$(env_value "$1")
    case "$v" in
      ""|*CHANGE_ME*) echo "   ✗ $ENV_FILE 缺 $1 或仍为占位值"; bad=1 ;;
      *) echo "   ✓ $1 已配置" ;;
    esac
  }
  check_required APP_LOGIN_USERNAME
  check_required APP_LOGIN_PASSWORD
  check_required MINIO_ROOT_USER
  check_required MINIO_ROOT_PASSWORD
  check_required STORAGE_ACCESS_KEY
  check_required STORAGE_SECRET_KEY

  pub_endpoint=$(env_value STORAGE_PUBLIC_ENDPOINT)
  if [ "$pub_endpoint" = "https://$DOMAIN" ]; then
    echo "   ✓ STORAGE_PUBLIC_ENDPOINT 与域名一致"
  else
    echo "   ✗ STORAGE_PUBLIC_ENDPOINT（$pub_endpoint）须为 https://$DOMAIN——预签名直传依赖它"
    bad=1
  fi

  storage_ep=$(env_value STORAGE_ENDPOINT)
  if [ "$storage_ep" = "http://$MINIO_CN:9000" ]; then
    echo "   ✓ STORAGE_ENDPOINT 指向 MinIO 容器 $MINIO_CN"
  else
    echo "   ✗ STORAGE_ENDPOINT（$storage_ep）须为 http://$MINIO_CN:9000——服务短名会解析到同网络其他项目的容器"
    bad=1
  fi

  db_url=$(env_value DATABASE_URL)
  if [[ "$db_url" =~ ^postgres(ql)?://spoken_ledger:([^@[:space:]]+)@semgravio-pg:5432/spoken_ledger([?][^[:space:]]*)?$ ]]; then
    echo "   ✓ DATABASE_URL 指向 semgravio-pg:5432/spoken_ledger"
    # 经容器网络地址连接才会校验密码（回环地址在 PG 容器内是 trust）
    if docker exec -e PGPASSWORD="${BASH_REMATCH[2]}" semgravio-pg \
         psql -h semgravio-pg -U spoken_ledger -d spoken_ledger -Atqc 'select 1' >/dev/null 2>&1; then
      echo "   ✓ 数据库 spoken_ledger 可连接（账号密码有效）"
    else
      echo "   ✗ 连不上 spoken_ledger 库——库/账号未建或密码不对，先跑 deploy/restore-db.sh"
      bad=1
    fi
  else
    echo "   ✗ DATABASE_URL 须形如 postgres://spoken_ledger:<密码>@semgravio-pg:5432/spoken_ledger（见 deploy/env.app.example）"
    bad=1
  fi
fi

for f in $CERT_NAMES; do
  if [ -f "$APP_PATH/deploy/certs/$f" ]; then
    echo "   ✓ certs/$f"
  else
    echo "   ✗ 缺证书文件 $APP_PATH/deploy/certs/$f（本机 deploy/certs/ 放好后会自动上传）"
    bad=1
  fi
done

if [ -x "$INFRA_PATH/install-nginx-conf.sh" ]; then
  echo "   ✓ 门禁 $INFRA_PATH/install-nginx-conf.sh"
else
  echo "   ✗ 缺门禁脚本 $INFRA_PATH/install-nginx-conf.sh（infra 未起栈或路径不对）"
  bad=1
fi
[ "$bad" = 0 ] || { echo "远端前置检查未过：按上面 ✗ 补齐后重跑"; exit 1; }
REMOTE

echo "== 4/7 打包（已提交源码，记录 HEAD revision） =="
if [ "${SKIP_BUILD:-0}" = "1" ]; then
  BUNDLE=$(ls -t dist/spoken-ledger-deploy-*.tar.gz 2>/dev/null | head -1 || true)
  [ -n "$BUNDLE" ] || { echo "错误：dist/ 没有现成包；去掉 SKIP_BUILD 全新打包，或先跑 deploy/build-bundle.sh"; exit 1; }
  echo "复用现有包：$BUNDLE"
else
  # 不经过 tee /dev/stderr：Git Bash 的 MSYS 环境里 /dev/stderr 可能打不开
  # （tee: /dev/stderr: No such file or directory），那样整条发布链路会在打包阶段断掉。
  # 这里先把输出收下来，再把进度回显到 stderr、只把末行（包路径）留给 stdout。
  bundle_output=$(deploy/build-bundle.sh)
  printf '%s\n' "$bundle_output" >&2
  BUNDLE=$(printf '%s\n' "$bundle_output" | tail -n 1)
  [ -n "$BUNDLE" ] || { echo "错误：打包脚本没有输出包路径"; exit 1; }
fi
BASENAME=$(basename "$BUNDLE")

echo "== 5/7 上传（$(du -h "$BUNDLE" | cut -f1) → $REMOTE） =="
"$SCP_CMD" -q -i "$SSH_KEY_ARG" "$BUNDLE" "$REMOTE:"

echo "== 6/7 服务器：解包 → 构建启动 → 门禁安装 → 就绪等待 → 冒烟 =="
"$SSH_CMD" -i "$SSH_KEY_ARG" -o BatchMode=yes "$REMOTE" \
  "BUNDLE_FN=$BASENAME REMOTE_DIR=$REMOTE_DIR INFRA_DIR=$INFRA_DIR DOMAIN=$DOMAIN bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then cd "$REMOTE_DIR"; else cd "$HOME/$REMOTE_DIR"; fi
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi

echo "-- 解包 $BUNDLE_FN（git archive 产物＋REVISION，不含 .env.production/certs——现网 env 与证书不被覆盖）"
tar -xzf "$HOME/$BUNDLE_FN" --strip-components=1
rm "$HOME/$BUNDLE_FN"
echo "   REVISION: $(cat REVISION)"
for f in .env.production deploy/certs; do
  [ -e "$f" ] || { echo "   ✗ 解包后 $f 丢失——立即人工排查"; exit 1; }
done

echo "-- 构建镜像（api＋web＋minio；compose 显式 name/image/container_name，重复执行不误伤其他服务容器）"
# 先把镜像构建好再动现网容器：构建失败时现网不受影响
docker compose -f deploy/app.compose.yml build

# 服务改名后，旧服务名下的容器仍带本项目标签、但已不在当前编排里；container_name 固定不变，
# 不先移除的话新容器会因同名创建失败（compose 的 --remove-orphans 与创建是并发的，同样会撞）。
# 只动同时带本项目标签与服务标签、且服务名不在当前编排里的容器；平时没有这样的容器，是空操作。
proj=$(docker compose -f deploy/app.compose.yml config | sed -n 's/^name: //p')
defined=$(docker compose -f deploy/app.compose.yml config --services)
for cid in $(docker ps -aq --filter "label=com.docker.compose.project=$proj" --filter label=com.docker.compose.service); do
  svc=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$cid")
  if ! printf '%s\n' "$defined" | grep -qx -- "$svc"; then
    echo "   移除已不在编排里的旧服务容器（服务名 $svc）"
    # 先正常停止（留 10s 收尾）再移除；停止超时也照样移除
    docker stop -t 10 "$cid" >/dev/null 2>&1 || true
    docker rm -f "$cid" >/dev/null
  fi
done

echo "-- 启动 api＋web＋minio"
docker compose -f deploy/app.compose.yml up -d --no-build

echo "-- 共享 nginx 配置与证书经门禁安装（撞车即拒/语法门禁/失败回滚；conf.d 挂载热更）"
"$INFRA_PATH/install-nginx-conf.sh" spoken-ledger "$PWD/deploy/nginx/spoken-ledger.conf" "$PWD/deploy/certs"

echo "-- 等应用就绪（先等门禁 reload 生效——80 对本域名回 301 是本 conf 已加载的确定信号，"
echo "   只探 443 可能被别的 443 server 块以 -k 假阳性通过；再探 HTTPS 首页。最长 120s）"
i=0
until [ "$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $DOMAIN" http://127.0.0.1/)" = "301" ] \
   && [ "$(curl -sk -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/")" = "200" ]; do
  i=$((i+1))
  [ "$i" -ge 60 ] && { echo "应用 120s 未就绪；查日志：deploy/server.sh logs api"; exit 1; }
  sleep 2
done

echo "-- 冒烟（与 deploy/server.sh smoke 同一脚本 deploy/smoke-remote.sh；实际状态码如实输出）"
DOMAIN="$DOMAIN" bash deploy/smoke-remote.sh
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E 'spoken-ledger|semgravio-nginx' || true
REMOTE

echo "== 完成：$BASENAME 已上线，https://$DOMAIN =="
