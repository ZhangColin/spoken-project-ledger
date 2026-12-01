#!/usr/bin/env bash
# 冒烟断言（release.sh 与 server.sh smoke 共用；在服务器上执行，经共享 nginx、真实 SNI 与域名）。
# 环境：DOMAIN 必填。实际状态码如实输出；任一断言失败以非零退出。
# 读应用根的 .env.production：存储凭据只经 stdin 交给 curl 做签名请求，不进命令行、不输出。
set -euo pipefail
: "${DOMAIN:?用法：DOMAIN=<站点域名> bash deploy/smoke-remote.sh（域名取自 deploy/nginx/spoken-ledger.conf）}"

HERE=$(cd "$(dirname "$0")" && pwd)
ENV_FILE="$HERE/../.env.production"

fail=0
check() { # $1=描述 $2=期望 $3=实际
  if [ "$2" = "$3" ]; then echo "   ✓ $1（$3）"; else echo "   ✗ $1（期望 $2，实际 $3）"; fail=1; fi
}

code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $DOMAIN" http://127.0.0.1/)
check "HTTP 80 → 301 跳转 HTTPS" 301 "$code"

# 不加 -k：用系统信任库校验证书链；--resolve 指到本机共享 nginx
code=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/")
check "HTTPS 首页（证书链经系统信任库校验）" 200 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/api/healthz")
check "未登录 /api/healthz → 401（唯一无认证端点是 login，401 即 API 存活）" 401 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" \
  -H 'Content-Type: application/json' -H "Origin: https://$DOMAIN" \
  -d '{"username":"smoke","password":"smoke"}' "https://$DOMAIN/api/auth/login")
check "错误凭据登录 → 401（登录接口正常处理）" 401 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/spoken-ledger/")
check "未签名访问存储桶 → 403（MinIO 自身鉴权，桶私有）" 403 "$code"

# 内部寻址：webnet 是多个项目共用的网络，Compose 把服务名注册成全网别名——本项目若有服务用了
# api / minio 这类通用名，就会和别的项目互相解析到对方的容器。逐个确认本项目用到的内部地址
# （web 容器的两个上游、api 访问 MinIO 的地址）只解析到同名的那个容器。
internal_hosts() {
  sed -n 's#^[[:space:]]*set \$upstream_[a-z]* http://\([^:/]*\).*#\1#p' "$HERE/web.nginx.conf"
  grep -E '^STORAGE_ENDPOINT=http://' "$ENV_FILE" 2>/dev/null | tail -1 | sed 's#^STORAGE_ENDPOINT=http://\([^:/]*\).*#\1#' || true
}
for host in $(internal_hosts | sort -u); do
  if docker inspect "$host" >/dev/null 2>&1; then
    want=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$host")
  else
    want="无此容器"
  fi
  got=$(docker exec spoken-ledger-api node -e 'require("dns").promises.resolve4(process.argv[1]).then(a => console.log(a.join(",")), () => console.log("解析失败"))' "$host" 2>/dev/null || true)
  check "内部地址 $host 只解析到容器 $host（不与同网络其他项目撞名）" "$want" "$got"
done

# 预签名直传链路（浏览器 → 共享 nginx → web → MinIO）。上面那条未签名 403 无论请求落到哪台
# MinIO 都成立，证明不了链路通；这里用服务器上的存储凭据走同一条链路做一次 写 → 读 → 删。
# 临时对象放在桶根下的 __smoke/ 前缀，不在应用的 private / public 前缀里。
if [ ! -f "$ENV_FILE" ]; then
  echo "   ✗ 缺 $ENV_FILE——无法做存储读写断言"; fail=1
  exit "$fail"
fi
env_value() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true; }
bucket=$(env_value PRIVATE_OBJECT_DIR | cut -d/ -f1)
if [ -z "$bucket" ]; then
  echo "   ✗ $ENV_FILE 缺 PRIVATE_OBJECT_DIR（形如 <桶名>/private），无法做存储读写断言"; fail=1
  exit "$fail"
fi
region=$(env_value STORAGE_REGION); region=${region:-us-east-1}
ts=$(date +%s)
URL="https://$DOMAIN/$bucket/__smoke/$ts.txt"
body=$(mktemp); out=$(mktemp)
signed() { # $1=HTTP 方法，$2=响应体存到哪个文件，其余为 curl 参数；输出实际状态码
  local method="$1" ofile="$2" code; shift 2
  code=$(printf 'user = "%s:%s"\n' "$(env_value STORAGE_ACCESS_KEY)" "$(env_value STORAGE_SECRET_KEY)" \
    | curl -s -m 20 -o "$ofile" -w '%{http_code}' -K - --aws-sigv4 "aws:amz:$region:s3" \
        --resolve "$DOMAIN:443:127.0.0.1" -X "$method" "$@") || code=000
  printf '%s' "$code"
}
cleanup() { # 退出时删掉临时文件与临时对象（删不存在的对象也返回 204）
  rm -f "$body" "$out"
  signed DELETE /dev/null "$URL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# 写入不带换行：读回比较经 tr -d '\n'，带换行会被转成尾部空格导致恒不相等
printf 'smoke %s' "$ts" > "$body"
check "签名 PUT 写入临时对象（与预签名直传同一条链路）" 200 "$(signed PUT /dev/null --data-binary "@$body" "$URL")"
check "签名 GET 读回同一对象" 200 "$(signed GET "$out" "$URL")"
check "读回内容与写入一致" "smoke $ts" "$(head -c 200 "$out" 2>/dev/null | tr -d '\n')"
check "签名 DELETE 删除临时对象" 204 "$(signed DELETE /dev/null "$URL")"
check "删除后再读 → 404" 404 "$(signed GET /dev/null "$URL")"

exit "$fail"
