# Spoken Project Ledger 前端 - 生产镜像
# 多阶段：pnpm workspace 构建 Vite 静态产物 → nginx 托管静态文件并反代 /api 与 /<bucket>/
# （预签名直传 MinIO 的浏览器流量也经这里，见 deploy/web.nginx.conf 头注释）。
# 镜像在服务器侧构建（ARM64）；构建上下文＝仓库根。

FROM node:24-bookworm-slim AS builder
WORKDIR /app
RUN npm install -g pnpm@12.14.0 --no-audit --no-fund
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY artifacts/api-server/package.json artifacts/api-server/
COPY artifacts/spoken-project-ledger/package.json artifacts/spoken-project-ledger/
COPY lib/api-client-react/package.json lib/api-client-react/
COPY lib/api-spec/package.json lib/api-spec/
COPY lib/api-zod/package.json lib/api-zod/
COPY lib/db/package.json lib/db/
COPY scripts/package.json scripts/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @workspace/spoken-project-ledger run build

FROM nginx:1.28-alpine
COPY deploy/web.nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/artifacts/spoken-project-ledger/dist/public /usr/share/nginx/html
EXPOSE 80
