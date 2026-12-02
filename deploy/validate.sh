#!/usr/bin/env bash
# 部署物静态契约检查——只读仓库文件，不构建镜像、不起容器、不连服务器。
# 每条验收标准对应一组断言；任一 FAIL 退出码为 1。改任何部署物后跑它回归（PowerShell 里：bash deploy/validate.sh）。
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

fail=0
ok() { printf 'PASS  %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
check() {
  local name="$1" file="$2" pattern="$3" invert="${4:-}"
  if [ ! -f "$file" ]; then
    bad "$name（缺文件 $file）"
    return
  fi
  if grep -Eq -- "$pattern" "$file" 2>/dev/null; then
    [ -n "$invert" ] && bad "$name" || ok "$name"
  else
    [ -n "$invert" ] && ok "$name" || bad "$name"
  fi
}
check_sh() {
  local name="$1" file="$2"
  if [ ! -f "$file" ]; then
    bad "$name（缺文件 $file）"
    return
  fi
  if bash -n "$file" 2>/dev/null; then
    ok "$name"
  else
    bad "$name（bash -n 语法错误）"
  fi
}
# Git Bash 的 grep 读文件时看不到 \r，换行符用 file 判
check_lf() {
  local name="$1" file="$2"
  if [ ! -f "$file" ]; then
    bad "$name（缺文件 $file）"
  elif file "$file" | grep -q 'CRLF'; then
    bad "$name（$file 含 CRLF）"
  else
    ok "$name"
  fi
}

APP='deploy/app.compose.yml'
API_DOCKERFILE='deploy/app.Dockerfile'
WEB_DOCKERFILE='deploy/web.Dockerfile'
WEB_CONF='deploy/web.nginx.conf'
CONF='deploy/nginx/spoken-ledger.conf'
ENVX='deploy/env.app.example'
ENVL='deploy/env.local.example'
BUNDLE_SH='deploy/build-bundle.sh'
REL='deploy/release.sh'
OPS='deploy/server.sh'
SMOKE='deploy/smoke-remote.sh'
RESTORE='deploy/restore-db.sh'
RESTORE_ATT='deploy/restore-attachments.sh'
LOCAL='deploy/local.sh'
LOCAL_COMPOSE='deploy/local.compose.yml'

echo '== A. 镜像与生产编排 =='
check 'api Dockerfile deps 阶段（按锁文件装依赖）' "$API_DOCKERFILE" '^FROM .* AS deps$'
check 'api Dockerfile builder 阶段（esbuild 打包）' "$API_DOCKERFILE" '^FROM .* AS builder$'
check 'api Dockerfile runner 阶段（只带 dist，无 node_modules）' "$API_DOCKERFILE" '^FROM .* AS runner$'
check 'api Dockerfile 固化 NODE_ENV=production' "$API_DOCKERFILE" '^ENV NODE_ENV=production$'
check 'api Dockerfile 以非 root 用户运行' "$API_DOCKERFILE" '^USER node$'
check 'api Dockerfile 启动命令是打包后的服务端' "$API_DOCKERFILE" '^CMD \["node", "--enable-source-maps", "dist/index\.mjs"\]$'
check 'web Dockerfile 构建 Vite 产物' "$WEB_DOCKERFILE" 'pnpm --filter @workspace/spoken-project-ledger run build'
check 'web Dockerfile runner 用 nginx 托管' "$WEB_DOCKERFILE" '^FROM nginx:'
check 'web Dockerfile 装入容器内 nginx 配置' "$WEB_DOCKERFILE" 'COPY deploy/web\.nginx\.conf /etc/nginx/conf\.d/default\.conf'
check 'compose 显式项目名（防同目录多 compose 撞默认项目名）' "$APP" '^name: spoken-ledger$'
check 'compose 显式镜像名 api' "$APP" '^[[:space:]]+image: spoken-ledger-api:'
check 'compose 显式镜像名 web' "$APP" '^[[:space:]]+image: spoken-ledger-web:'
check 'compose 容器名 spoken-ledger-api' "$APP" '^[[:space:]]+container_name: spoken-ledger-api$'
check 'compose 容器名 spoken-ledger-web（即站点配置里的上游名）' "$APP" '^[[:space:]]+container_name: spoken-ledger-web$'
check 'compose 容器名 spoken-ledger-minio' "$APP" '^[[:space:]]+container_name: spoken-ledger-minio$'
# webnet 是多个项目共用的网络，Compose 把服务名注册成全网别名：服务名必须带项目前缀，
# 否则会和别的项目的同名服务（api / minio / web）互相解析到对方的容器
check 'compose 服务名带项目前缀 spoken-ledger-api' "$APP" '^  spoken-ledger-api:$'
check 'compose 服务名带项目前缀 spoken-ledger-web' "$APP" '^  spoken-ledger-web:$'
check 'compose 服务名带项目前缀 spoken-ledger-minio' "$APP" '^  spoken-ledger-minio:$'
check 'compose 不用通用服务名 api / web / minio（同网络其他项目也有同名服务时，请求会在两边轮流分发）' "$APP" '^  (api|web|minio):$' invert=1
check 'compose 服务间依赖引用全名（api 等 MinIO 就绪）' "$APP" '^      spoken-ledger-minio:$'
check 'compose 服务间依赖引用全名（web 等 api 就绪）' "$APP" '^      spoken-ledger-api:$'
check 'compose 仅接入 external webnet' "$APP" '^[[:space:]]+external: true$'
check 'compose 不映射宿主端口（对外只经共享 nginx）' "$APP" '^[[:space:]]+ports:' invert=1
check 'compose 经 env_file 注入环境值（../.env.production，相对 compose 文件解析）' "$APP" '^[[:space:]]+- \.\./\.env\.production$'
n_health=$(grep -cE '^[[:space:]]+healthcheck:' "$APP" || true)
if [ "$n_health" -ge 3 ]; then ok "compose 三个服务都配健康检查（$n_health 处）"; else bad "compose 健康检查不足 3 处（实际 $n_health）"; fi
check '生产 MinIO 用 Docker Hub 上游 pgsty/minio（多架构；镜像站只有 amd64，服务器是 ARM64）' "$APP" '^[[:space:]]+image: pgsty/minio:'
minio_img_prod=$(grep -m1 -E '^[[:space:]]+image: .*minio' "$APP" | sed 's/.*image: //' | tr -d ' \r')
minio_img_local=$(grep -m1 -E '^[[:space:]]+image: .*minio' "$LOCAL_COMPOSE" | sed 's/.*image: //' | tr -d ' \r')
# 本地走 SWR 镜像站（国内网络），生产走上游——registry 前缀不同，仓库末段:标签必须一致
if [ -n "$minio_img_prod" ] && [ "${minio_img_prod##*/}" = "${minio_img_local##*/}" ]; then
  ok "生产与本地 MinIO 同仓库同版本（${minio_img_prod##*/}）"
else
  bad "生产与本地 MinIO 镜像不一致（生产 $minio_img_prod ／ 本地 $minio_img_local）"
fi

echo '== B. 构建输入与打包白名单一致 =='
check '.dockerignore 排除 node_modules（本机是 Windows 二进制，不能进 Linux 镜像）' .dockerignore '^\*\*/node_modules$'
check '.dockerignore 排除 dist（服务器侧重新构建）' .dockerignore '^\*\*/dist$'
check '.dockerignore 排除 .env（密钥不进镜像）' .dockerignore '^\.env$'
check '.dockerignore 排除 .env.*（密钥不进镜像）' .dockerignore '^\.env\.\*$'
check '.dockerignore 排除 *.dump（数据库备份不进镜像）' .dockerignore '^\*\.dump$'
check '.dockerignore 排除 temp.env（Replit 环境密钥）' .dockerignore '^temp\.env$'
check '.dockerignore 排除证书目录 deploy/certs' .dockerignore '^deploy/certs$'
check '.dockerignore 排除附件备份' .dockerignore '^scripts/attachments-export'
# Dockerfile 的 COPY 源必须在打包白名单（INCLUDE）里，否则服务器解包后构建缺文件
include_block=$(sed -n '/^INCLUDE=(/,/^)/p' "$BUNDLE_SH")
in_include() { # $1=路径；命中白名单项或位于白名单目录之下
  local p="$1" item
  while IFS= read -r item; do
    [ -n "$item" ] || continue
    if [ "$p" = "$item" ] || [ "${p#"$item"/}" != "$p" ]; then return 0; fi
  done <<EOF
$(printf '%s\n' "$include_block" | grep -oE '^  [a-zA-Z0-9._/-]+$' | tr -d ' ')
EOF
  return 1
}
n_copy=0; n_copy_ok=0
for df in "$API_DOCKERFILE" "$WEB_DOCKERFILE"; do
  for src in $(grep -E '^COPY ' "$df" | grep -v -- '--from=' | sed 's/^COPY //' | awk '{for(i=1;i<NF;i++) print $i}'); do
    case "$src" in .|./) continue ;; esac
    n_copy=$((n_copy + 1))
    if in_include "$src"; then n_copy_ok=$((n_copy_ok + 1)); else bad "$df 的 COPY 源 $src 不在打包白名单里（服务器解包后构建会缺文件）"; fi
  done
done
if [ "$n_copy" -eq 0 ]; then bad '读不出 Dockerfile 的 COPY 源'; fi
if [ "$n_copy_ok" -gt 0 ] && [ "$n_copy_ok" -eq "$n_copy" ]; then ok "两个 Dockerfile 的 $n_copy 项 COPY 源全部在打包白名单里"; fi
# pnpm workspace 每个包的 package.json 都要 COPY 进 deps 阶段（新增包忘了加，服务器构建必挂）
n_pkg=0; n_pkg_ok=0
for pj in artifacts/*/package.json lib/*/package.json scripts/package.json; do
  [ -f "$pj" ] || continue
  case "$pj" in artifacts/mockup-sandbox/*) continue ;; esac
  n_pkg=$((n_pkg + 1))
  if grep -qF "COPY $pj " "$API_DOCKERFILE" && grep -qF "COPY $pj " "$WEB_DOCKERFILE"; then
    n_pkg_ok=$((n_pkg_ok + 1))
  else
    bad "workspace 包 $pj 未 COPY 进两个 Dockerfile 的依赖安装阶段"
  fi
done
if [ "$n_pkg" -eq 0 ]; then bad '找不到任何 workspace 包的 package.json'; fi
if [ "$n_pkg_ok" -gt 0 ] && [ "$n_pkg_ok" -eq "$n_pkg" ]; then ok "workspace 全部 $n_pkg 个包都进了两个 Dockerfile 的依赖安装阶段"; fi

echo '== C. 共享 nginx 接入配置 =='
check '站点配置存在' "$CONF" '.'
check '不声明 default_server（归 infra 兜底）' "$CONF" 'listen.*default_server' invert=1
check '80 统一跳转 HTTPS（301，保留 URI 与查询串）' "$CONF" 'return 301 https://\$host\$request_uri;'
check '443 TLS 终止' "$CONF" 'listen 443 ssl;'
check '证书引用自己名下的门禁安装路径 certs/spoken-ledger/' "$CONF" '^[[:space:]]*ssl_certificate[[:space:]]+/etc/nginx/certs/spoken-ledger/[^;[:space:]]+;'
check '私钥引用自己名下的门禁安装路径 certs/spoken-ledger/' "$CONF" '^[[:space:]]*ssl_certificate_key[[:space:]]+/etc/nginx/certs/spoken-ledger/[^;[:space:]]+\.key;'
other_certs=$(grep -oE '/etc/nginx/certs/[^/]+' "$CONF" | grep -vx '/etc/nginx/certs/spoken-ledger' || true)
if [ -z "$other_certs" ]; then ok '证书路径只引用自己名下的 certs/spoken-ledger/（不碰别的服务）'; else bad "证书路径引用了别的服务的目录：$other_certs"; fi
check '代理传递 Host（S3 验签与同源校验依赖）' "$CONF" 'proxy_set_header Host \$host;'
check '代理传递客户端 IP' "$CONF" 'proxy_set_header X-Real-IP \$remote_addr;'
check '代理传递转发链' "$CONF" 'proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;'
check '代理传递协议头' "$CONF" 'proxy_set_header X-Forwarded-Proto \$scheme;'
check 'resolver 收在 server 块内（http 层已有别的服务的 resolver，同层重复会启动失败）' "$CONF" '^[[:space:]]+resolver 127\.0\.0\.11 '
check '上游用变量形式 proxy_pass（容器重建后重新解析）' "$CONF" 'proxy_pass http://\$upstream_web:80;'
check '上游名等于 web 容器名' "$CONF" 'set \$upstream_web spoken-ledger-web;'
check '预签名直传请求体不落盘缓冲' "$CONF" 'proxy_request_buffering off;'
check '请求体上限 64m（账户文件上传，与 web 容器一致）' "$CONF" 'client_max_body_size 64m;'
check_lf '站点配置恒 LF' "$CONF"
# server_name：恰好两处、单行、同一个名字（门禁按单行抽取做撞车检测；脚本从第一行读域名）
names=$(grep -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | sed -E 's/^[[:space:]]*server_name[[:space:]]+//; s/;.*$//' || true)
if [ "$(printf '%s\n' "$names" | sort -u | wc -l)" = 1 ] && [ "$(printf '%s\n' "$names" | grep -c .)" = 2 ]; then
  ok "server_name 两处一致、单行书写：$(printf '%s\n' "$names" | head -1)"
else
  bad "server_name 须恰好两行且相同（实际：$(printf '%s\n' "$names" | tr '\n' ' ')）"
fi

echo '== C2. web 容器内 nginx（静态＋/api＋预签名直传分派） =='
check '容器内监听 80（TLS 在共享 nginx 终止）' "$WEB_CONF" 'listen 80;'
check 'resolver 用 Docker 内嵌 DNS（变量 proxy_pass 重解析靠它）' "$WEB_CONF" 'resolver 127\.0\.0\.11 '
check '/api/ 反代 api 容器 5000' "$WEB_CONF" 'set \$upstream_api http://spoken-ledger-api:5000;'
check '存储桶路径反代 minio 容器 9000' "$WEB_CONF" 'set \$upstream_minio http://spoken-ledger-minio:9000;'
check 'web.nginx.conf 的上游不写服务短名（短名会解析到同网络其他项目的容器）' "$WEB_CONF" 'http://(api|minio|web):' invert=1
# 两个上游与 STORAGE_ENDPOINT 的主机名都必须是编排里的容器全名
for h in $(printf '%s\n' "$(sed -n 's#^[[:space:]]*set \$upstream_[a-z]* http://\([^:/]*\).*#\1#p' "$WEB_CONF")" \
                        "$(grep -m1 '^STORAGE_ENDPOINT=' "$ENVX" | sed 's#^STORAGE_ENDPOINT=http://\([^:/]*\).*#\1/' | tr -d '\r')" \
         | grep . | sort -u); do
  check "内部地址 $h 是编排里的容器全名" "$APP" "^[[:space:]]+container_name: $h\$"
done
check 'MinIO 转发不带 URI 部分（重写路径会让 SigV4 验签失败）' "$WEB_CONF" 'proxy_pass \$upstream_minio;$'
check 'MinIO 转发请求体不落盘缓冲' "$WEB_CONF" 'proxy_request_buffering off;'
n_host=$(grep -c 'proxy_set_header Host \$host;' "$WEB_CONF" || true)
if [ "$n_host" -ge 2 ]; then ok "两个反代 location 都保留 Host（$n_host 处）"; else bad "保留 Host 的 location 不足 2 处（实际 $n_host）——S3 验签与同源校验会挂"; fi
check 'SPA 路由回退 index.html' "$WEB_CONF" 'try_files \$uri \$uri/ /index\.html;'
check_lf '容器内 nginx 配置恒 LF' "$WEB_CONF"
# 桶名三处一致：web.nginx.conf 的 location 前缀 == 两个环境模板里 PRIVATE_OBJECT_DIR 的桶名段
bucket_conf=$(grep -oE 'location /[^/]+/' "$WEB_CONF" | sed 's#location /##; s#/##' | grep -vx api | head -1)
bucket_env=$(grep -m1 -E '^PRIVATE_OBJECT_DIR=' "$ENVX" | cut -d= -f2 | cut -d/ -f1 | tr -d '\r')
bucket_envl=$(grep -m1 -E '^PRIVATE_OBJECT_DIR=' "$ENVL" | cut -d= -f2 | cut -d/ -f1 | tr -d '\r')
if [ -n "$bucket_conf" ] && [ "$bucket_conf" = "$bucket_env" ] && [ "$bucket_conf" = "$bucket_envl" ]; then
  ok "桶名 $bucket_conf 在 web.nginx.conf 与两份环境模板里一致"
else
  bad "桶名不一致：web.nginx.conf=$bucket_conf，env.app.example=$bucket_env，env.local.example=$bucket_envl"
fi

echo '== D. Replit 依赖已解除 =='
check '根 package.json 不再依赖 @replit/connectors-sdk' package.json '@replit/connectors-sdk' invert=1
replit_pkgs=$(grep -l '"@replit/' package.json artifacts/*/package.json lib/*/package.json scripts/package.json 2>/dev/null | grep -v 'artifacts/mockup-sandbox/' || true)
if [ -z "$replit_pkgs" ]; then ok '各包 package.json 均无 @replit/* 依赖（mockup-sandbox 已移出 workspace，除外）'; else bad "仍依赖 @replit/* 的包：$replit_pkgs"; fi
check 'pnpm-workspace.yaml 不再含 @replit catalog 条目' pnpm-workspace.yaml '@replit' invert=1
check 'pnpm-lock.yaml 不再含 Replit 内网包代理地址' pnpm-lock.yaml 'package-firewall\.replit' invert=1
check 'vite.config.ts 不再引用 @replit 插件' artifacts/spoken-project-ledger/vite.config.ts '@replit' invert=1
check '对象存储不再用 @google-cloud/storage（已换 MinIO SDK）' artifacts/api-server/src/lib/objectStorage.ts '@google-cloud/storage' invert=1
check 'api-server package.json 不再依赖 @google-cloud/storage' artifacts/api-server/package.json '@google-cloud/storage' invert=1
check 'api-server 依赖 minio SDK' artifacts/api-server/package.json '"minio":'
# 运行时必填环境值都写进了服务器环境变量模板
for v in PORT DATABASE_URL APP_LOGIN_USERNAME APP_LOGIN_PASSWORD STORAGE_ENDPOINT \
         STORAGE_PUBLIC_ENDPOINT STORAGE_ACCESS_KEY STORAGE_SECRET_KEY \
         PRIVATE_OBJECT_DIR PUBLIC_OBJECT_SEARCH_PATHS MINIO_ROOT_USER MINIO_ROOT_PASSWORD; do
  check "环境变量 $v 已写进服务器环境变量模板" "$ENVX" "^$v="
done
if [ -f temp.env ] && command -v node >/dev/null 2>&1; then
  leaked=0
  while IFS= read -r secret; do
    [ -n "$secret" ] || continue
    if grep -rqF -- "$secret" deploy .dockerignore 2>/dev/null; then leaked=1; fi
  done < <(node -e 'const t = JSON.parse(require("fs").readFileSync("temp.env", "utf8")); for (const v of Object.values(t)) if (typeof v === "string" && v.length >= 8) console.log(v)')
  if [ "$leaked" = 0 ]; then ok 'temp.env 里的密钥值没有出现在部署物中'; else bad '部署物里出现了 temp.env 的密钥值'; fi
else
  ok 'temp.env 不存在，跳过密钥值排查'
fi

echo '== E. 服务器环境变量模板 =='
check '模板的 DATABASE_URL 指向共享库的 spoken_ledger' "$ENVX" '^DATABASE_URL=postgres://spoken_ledger:CHANGE_ME@semgravio-pg:5432/spoken_ledger$'
domain=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';' | tr -d '\r')
check "模板的 STORAGE_PUBLIC_ENDPOINT 与站点域名一致（https://$domain）" "$ENVX" "^STORAGE_PUBLIC_ENDPOINT=https://$domain$"
check '模板的 STORAGE_ENDPOINT 指向 MinIO 容器全名（不是服务短名 minio）' "$ENVX" '^STORAGE_ENDPOINT=http://spoken-ledger-minio:9000$'
check '模板不含任何真实密钥（只放占位值）' "$ENVX" '不放任何真实秘密值'
check 'PRIVATE_OBJECT_DIR 不带前导斜杠（Git Bash 会把 / 开头转成 C:/Program Files/Git/...）' "$ENVX" '^PRIVATE_OBJECT_DIR=[^/]'
check '本地环境变量模板存在' "$ENVL" '^POSTGRES_USER='

echo '== F. 全部 shell 脚本语法 =='
for f in deploy/*.sh; do check_sh "$f 语法（bash -n）" "$f"; done

echo '== G. 一键发布链路 =='
check '打包拒绝脏工作区' "$BUNDLE_SH" '工作区有未提交改动'
check '带脏打包逃生开关 ALLOW_DIRTY＋醒目警告' "$BUNDLE_SH" 'ALLOW_DIRTY'
check '部署包记录 HEAD revision（REVISION 文件）' "$BUNDLE_SH" 'rev-parse HEAD > .*REVISION'
check '打包走 git archive（已提交源码，恒 LF）' "$BUNDLE_SH" 'git .*archive HEAD'
check '打包按白名单导出（不含 prod.dump / temp.env / 附件备份）' "$BUNDLE_SH" 'INCLUDE=\('
check '打包排除断言：证书/私钥' "$BUNDLE_SH" "-name '\\*\\.pem' -o -name '\\*\\.key'"
check '打包排除断言：temp.env（Replit 环境密钥）' "$BUNDLE_SH" "-name 'temp\\.env'"
check '打包排除断言：数据库备份' "$BUNDLE_SH" "-name '\\*\\.dump'"
check '打包排除断言：附件备份' "$BUNDLE_SH" 'attachments-export'
check 'bundle 命名 spoken-ledger-deploy-*' "$BUNDLE_SH" 'spoken-ledger-deploy-'
check '默认目标 ubuntu@3.70.172.160（沿用 aiplatform / SiounexPP）' "$REL" 'SERVER_HOST="\$\{SERVER_HOST:-3\.70\.172\.160\}"'
check '默认密钥沿用 aiplatform（semgravio-eu-1.pem）' "$REL" 'semgravio-eu-1\.pem'
check '远端应用目录 spoken-ledger（可覆盖）' "$REL" 'REMOTE_DIR="\$\{REMOTE_DIR:-spoken-ledger\}"'
check 'infra 目录 semgravio-infra（可覆盖）' "$REL" 'INFRA_DIR="\$\{INFRA_DIR:-semgravio-infra\}"'
check '域名与证书文件名取自站点配置（换域名不用改脚本）' "$REL" 'server_name.*"\$CONF"'
check '本机环境值仍含占位时拒绝上传（防覆盖服务器上可用的值）' "$REL" 'CHANGE_ME'
check '前置检查含共享 nginx 健康' "$REL" 'semgravio-nginx'
check '前置检查含 webnet' "$REL" 'docker network inspect webnet'
check '前置检查含共享数据库健康' "$REL" 'semgravio-pg'
check '前置检查含数据库账号可连接' "$REL" 'psql -h semgravio-pg -U spoken_ledger'
check '前置检查含必填环境值已填' "$REL" 'check_required APP_LOGIN_PASSWORD'
check '前置检查含 STORAGE_PUBLIC_ENDPOINT 与域名一致' "$REL" 'STORAGE_PUBLIC_ENDPOINT'
check '前置检查含 STORAGE_ENDPOINT 指向 MinIO 容器全名（容器名取自编排）' "$REL" 'STORAGE_ENDPOINT'
check '发布前移除本项目内已不在编排里的旧服务容器（服务改名后同名容器会创建冲突）' "$REL" 'com\.docker\.compose\.service'
check '前置检查含证书文件在场（文件名取自站点配置）' "$REL" 'CERT_NAMES'
check '前置检查含门禁脚本在场' "$REL" 'install-nginx-conf\.sh'
check '解包不覆盖现网 env 与证书（git archive 产物＋解包后现网输入复核）' "$REL" '解包后 .* 丢失'
check 'conf 与证书只经门禁安装' "$REL" 'install-nginx-conf\.sh" spoken-ledger '
check '发布含上传步骤（scp）' "$REL" '\$SCP_CMD" -q -i'
check '发布使用统一的 SSH 客户端选择（Windows 下自动改用原生 OpenSSH）' "$REL" 'ssh-lib\.sh'
check 'SKIP_BUILD=1 复用现有包开关' "$REL" 'SKIP_BUILD'
check '发布冒烟走共用脚本 deploy/smoke-remote.sh' "$REL" 'bash deploy/smoke-remote\.sh'
check '就绪等待探测 HTTPS 首页' "$REL" 'https://\$DOMAIN/'
check '运维冒烟与发布冒烟共用同一脚本（运维入口侧）' "$OPS" 'smoke-remote\.sh'
check '运维冒烟的域名同样取自站点配置' "$OPS" 'server_name.*deploy/nginx'
check '运维入口 status 子命令' "$OPS" 'status\)'
check '运维入口 logs 子命令' "$OPS" 'logs\)'
check '运维入口 restart 子命令（不重建镜像）' "$OPS" 'restart\)'
check '运维入口 dump 子命令（pg_dump 备份）' "$OPS" 'dump\)'
check '未知子命令用法＋非零退出' "$OPS" 'exit 64'
check '冒烟走真实 SNI（--resolve，不依赖隐式 443 兜底）' "$SMOKE" 'resolve'
check '冒烟断言 HTTP→HTTPS 301' "$SMOKE" ' 301 "\$code"'
check '冒烟断言证书链可信（系统信任库校验，不带 -k）' "$SMOKE" "curl -s -o /dev/null -w '%\{http_code\}' --resolve \"\\\$DOMAIN:443:127\.0\.0\.1\" \"https://\\\$DOMAIN/\""
check '冒烟断言未登录 healthz 401（API 存活信号）' "$SMOKE" '/api/healthz'
check '冒烟断言错误凭据登录 401' "$SMOKE" '/api/auth/login'
check '冒烟断言未签名访问存储桶 403（桶私有）' "$SMOKE" '/spoken-ledger/'
check '冒烟断言内部地址只解析到同名容器（防与同网络其他项目撞名）' "$SMOKE" 'resolve4'
check '冒烟按预签名直传同一条链路做签名写入与读回' "$SMOKE" 'signed PUT /dev/null --data-binary'
check '冒烟断言读回内容与写入一致' "$SMOKE" 'signed GET "\$out"'
check '冒烟断言签名删除与删除后 404' "$SMOKE" 'signed DELETE /dev/null'
check '冒烟的存储凭据只经 stdin 交给 curl（不进命令行、不输出）' "$SMOKE" '-K - --aws-sigv4'
check '冒烟的临时对象放在应用前缀之外' "$SMOKE" '/__smoke/'
check '冒烟退出时清理临时文件与临时对象' "$SMOKE" 'trap cleanup EXIT'
check '冒烟的域名由调用方传入（脚本内不重复写域名）' "$SMOKE" 'semgravio\.com' invert=1
check '数据恢复经 infra 的 ensure-db-user.sh 建库建号' "$RESTORE" 'ensure-db-user\.sh spoken_ledger'
check '数据恢复先同步服务器环境值（本机有 .env.production 才上传，同样拒绝占位值）' "$RESTORE" 'CHANGE_ME'
check '数据恢复用 pg_restore，只恢复 public 模式' "$RESTORE" 'pg_restore .*--schema=public|--schema=public'
check '数据恢复可重跑覆盖（--clean --if-exists）' "$RESTORE" '--clean --if-exists'
check '数据恢复不依赖 Replit 侧角色（--no-owner --no-privileges）' "$RESTORE" '--no-owner --no-privileges'
check '数据恢复过滤 Replit 私有列参数 pg_attver（社区版 PG 不认识，不滤则整表建不起来）' "$RESTORE" "sed '/pg_attver/d'"
check '数据恢复上传后校验 sha256' "$RESTORE" 'sha256sum'
check '数据恢复的账号密码不回显（ensure-db-user 的 stdout 丢弃）' "$RESTORE" 'ensure-db-user\.sh spoken_ledger >/dev/null'
check '附件导入在 api 容器内跑打包好的导入器' "$RESTORE_ATT" 'node dist/import-attachments\.mjs'
check '附件导入先把备份拷进容器（docker cp）' "$RESTORE_ATT" 'docker cp'
check '附件导入上传后校验 sha256' "$RESTORE_ATT" 'sha256sum'
check '附件导入校验备份里有 manifest.json' "$RESTORE_ATT" 'manifest\.json'
# 域名只写在站点配置里：脚本不得写死域名（换域名只改 conf），手册跟随 conf
for f in "$REL" "$OPS" "$RESTORE" "$RESTORE_ATT" "$BUNDLE_SH" "$SMOKE" "$LOCAL"; do
  check "$f 不写死域名（域名取自站点配置）" "$f" '(semgravio|siounexzhao)\.com' invert=1
done
check '运维入口的证书文件名取自站点配置（证书目录只增不删，不能按通配取第一张）' "$OPS" 'ssl_certificate.*deploy/nginx/spoken-ledger\.conf'

echo '== H. 秘密值与大文件不入仓、不进镜像 =='
check '.gitignore 忽略 .env' .gitignore '^\.env$'
check '.gitignore 忽略 .env.*（含 .env.production）' .gitignore '^\.env\.\*$'
check '.gitignore 放行模板 *.example' .gitignore '^!\*\.example$'
check '.gitignore 忽略证书目录 deploy/certs/' .gitignore '^deploy/certs/$'
check '.gitignore 忽略部署包输出 dist/' .gitignore '^dist/$'
check '.gitattributes 钉 *.sh 为 LF' .gitattributes '^\*\.sh text eol=lf$'
check '.gitattributes 钉 deploy/ 下部署物为 LF' .gitattributes '^deploy/\*\* text eol=lf$'
if command -v git >/dev/null 2>&1; then
  tracked=$(git ls-files -- deploy/certs .env .env.production 2>/dev/null || true)
  if [ -z "$tracked" ]; then ok '证书、私钥、环境值文件均未被 git 跟踪'; else bad "以下秘密值文件被 git 跟踪：$(printf '%s\n' "$tracked" | tr '\n' ' ')"; fi
fi

echo '== I. 本地运行 =='
check '本地编排存在' "$LOCAL_COMPOSE" '^name: spoken-ledger-local$'
check '本地 PG 用 16（与共享库同大版本，prod.dump 同为 PG16 导出）' "$LOCAL_COMPOSE" 'image: postgres:16'
check '本地 PG 只绑回环地址' "$LOCAL_COMPOSE" '"127\.0\.0\.1:\$\{POSTGRES_PORT'
check '本地 MinIO 只绑回环地址' "$LOCAL_COMPOSE" '"127\.0\.0\.1:\$\{MINIO_API_PORT'
check 'local.sh 的 init / up / restore-db / import-attachments 子命令' "$LOCAL" 'init\)|up\)|restore-db\)|import-attachments\)'
check 'local.sh 的 api / web 子命令' "$LOCAL" 'api\)|web\)'
check '本地恢复同样只灌 public 模式' "$LOCAL" '--schema=public'
check '本地恢复同样过滤 pg_attver' "$LOCAL" "sed '/pg_attver/d'"
check '前端 dev 代理 /api 到本地 API' artifacts/spoken-project-ledger/vite.config.ts "'/api'"
check 'dev 代理保留 Host（后端同源校验比对 Origin 与 Host）' artifacts/spoken-project-ledger/vite.config.ts 'changeOrigin: false'

echo '== J. 换行符（部署物恒 LF） =='
for f in deploy/*.sh deploy/*.yml deploy/*.Dockerfile deploy/*.example deploy/nginx/*.conf .dockerignore .gitattributes; do
  check_lf "$f 恒 LF" "$f"
done

echo '== K. 运维入口与手册 =='
DOC='deploy/部署文档.md'
if [ -f "$DOC" ]; then ok '手册存在（deploy/部署文档.md）'; else bad '缺手册 deploy/部署文档.md'; fi
for c in 'deploy/release\.sh' 'deploy/restore-db\.sh' 'deploy/restore-attachments\.sh' 'deploy/server\.sh smoke' 'deploy/local\.sh init' 'deploy/local\.sh api' 'deploy/validate\.sh'; do
  check "手册列明：$c" "$DOC" "$c"
done
check '手册含证书续期方法（同名覆盖）' "$DOC" '续期'
check '手册的入口域名与站点配置一致' "$DOC" "https://$domain"
check '手册明确部署包不得提交 Git' "$DOC" '不得提交 Git'
check '手册明确基础设施不由本仓部署' "$DOC" '不由本仓'
check '手册说明容器之间按容器全名寻址（共用网络上的服务名须带项目前缀）' "$DOC" '容器全名'

echo
if [ "$fail" -eq 0 ]; then
  echo '全部静态契约检查通过（未构建、未起容器、未连服务器）。'
else
  echo '存在未通过的静态契约检查。'
fi
exit "$fail"
