# Spoken Project Ledger API - 生产镜像
# 多阶段：deps 按锁文件装 workspace 依赖 → builder 用 esbuild 打出自包含 bundle
# （dist/index.mjs ＋ dist/import-attachments.mjs，运行时不需要 node_modules）
# → runner 只带 dist，以 node 官方镜像运行。
# 镜像在服务器侧构建（服务器是 ARM64，开发机构建的 x86_64 镜像不能直接用）。
# 构建上下文＝仓库根，排除清单见仓库根 .dockerignore。

# ---- deps：安装 workspace 依赖（锁文件不变则层缓存命中）----
FROM node:24-bookworm-slim AS deps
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

# ---- builder：esbuild 打包（bundle 自包含，含 minio/pino/express 等全部依赖）----
FROM deps AS builder
COPY . .
RUN pnpm --filter @workspace/api-server run build

# ---- runner：只有 dist，无 node_modules ----
FROM node:24-bookworm-slim AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /app/artifacts/api-server/dist ./dist
USER node
EXPOSE 5000
CMD ["node", "--enable-source-maps", "dist/index.mjs"]
