#!/usr/bin/env bash
# 组装部署包：dist/spoken-ledger-deploy-<时间戳>.tar.gz（Windows Git Bash / macOS 通用）
# 在开发机仓库根执行：deploy/build-bundle.sh；末行打印包路径（deploy/release.sh 依赖该约定）。
# 产物结构（scp 到服务器 ~/spoken-ledger 解包，deploy/release.sh 一键链路自动完成）：
#   <源码与部署物>  git archive HEAD 导出，只含白名单路径（见 INCLUDE）；镜像在服务器侧
#                  多阶段构建（pnpm install ＋ build），开发机零构建依赖
#   REVISION        打包时的 git HEAD revision
#
# 为什么是白名单、而不是整仓 git archive HEAD：
#   本仓提交了与运行无关的文件——prod.dump（数据库恢复单独走 deploy/restore-db.sh）、
#   temp.env（带密钥的 Replit 环境配置）、scripts/attachments-export*（附件备份，恢复走
#   deploy/restore-attachments.sh）、.migration-backup（更早一次迁移的存档）。
#   白名单保证这类文件以后再提交也不会悄悄进包。白名单与仓库根 .dockerignore 的排除
#   互为两道（deploy/validate.sh 校验关键项），服务器构建用的是同一份内容。
#
# 仍然用 git archive 导出：① Windows Git Bash 无 rsync；② Windows checkout 是 CRLF，
# git archive 出仓库正本、恒 LF；③ 打包内容＝已提交内容（HEAD），与 REVISION 严格一致。
# 工作区脏则拒绝打包；确认带脏打包（源码树仍按 HEAD）：ALLOW_DIRTY=1。
set -euo pipefail
cd "$(dirname "$0")/.."

# 进包的路径。scripts 只带 package.json（pnpm workspace 安装需要 importer 在场，
# 其源码是 Replit 侧导出工具与附件备份，不进包）。
INCLUDE=(
  deploy
  artifacts/api-server
  artifacts/spoken-project-ledger
  lib
  scripts/package.json
  package.json
  pnpm-lock.yaml
  pnpm-workspace.yaml
  .npmrc
  .dockerignore
  tsconfig.base.json
  tsconfig.json
)

if [ -n "$(git status --porcelain)" ]; then
  if [ "${ALLOW_DIRTY:-0}" = "1" ]; then
    echo "⚠ 警告：工作区有未提交改动——源码树仍按 HEAD 打包，包内容与工作区不一致，请确认是有意的" >&2
  else
    echo "错误：工作区有未提交改动（如下）。先提交再打包；确认带脏打包用：ALLOW_DIRTY=1 deploy/build-bundle.sh" >&2
    git status --porcelain >&2
    exit 1
  fi
fi

STAMP=$(date +%Y%m%d-%H%M)
TOP="spoken-ledger-deploy-${STAMP}"
OUT="dist/${TOP}"

echo "== 1/3 导出源码树（git archive HEAD，恒 LF，白名单路径） =="
rm -rf "${OUT}"    # 同分钟内重跑兜底
mkdir -p "${OUT}"
git -c core.autocrlf=false -c core.eol=lf archive HEAD "${INCLUDE[@]}" | tar -x -C "${OUT}"

echo "== 2/3 秘密值与大文件排除断言（不得进入部署包） =="
leak=$(find "${OUT}" \( -name '*.pem' -o -name '*.key' -o -name '*.crt' -o -name '*.csr' \
  -o -name '*.dump' -o -name 'temp.env' -o -name 'attachments-export*' -o -path '*/certs/*' \
  -o \( -name '.env*' ! -name '*.example' \) \) -print)
[ -z "$leak" ] || { echo "错误：部署包内发现秘密值或备份文件，打包中止：" >&2; echo "$leak" >&2; exit 1; }
echo "   ✓ 无证书/私钥/.env*/temp.env/*.dump/attachments-export"

echo "== 3/3 记录 revision 并打包 =="
git rev-parse HEAD > "${OUT}/REVISION"
tar -C dist -czf "${OUT}.tar.gz" "${TOP}"
rm -rf "${OUT}"
du -sh "${OUT}.tar.gz"
echo "完成，包路径："
echo "${OUT}.tar.gz"
