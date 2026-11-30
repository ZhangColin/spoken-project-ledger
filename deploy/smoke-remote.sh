#!/usr/bin/env bash
# 冒烟断言（release.sh 与 server.sh smoke 共用；在服务器上执行，经共享 nginx、真实 SNI 与域名）。
# 环境：DOMAIN 必填。实际状态码如实输出；任一断言失败以非零退出。
set -euo pipefail
: "${DOMAIN:?用法：DOMAIN=<站点域名> bash deploy/smoke-remote.sh（域名取自 deploy/nginx/spoken-ledger.conf）}"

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

exit "$fail"
