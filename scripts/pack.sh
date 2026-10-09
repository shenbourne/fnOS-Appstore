#!/bin/bash
# PostgreSQL fnOS 应用打包脚本
# 用法:
#   scripts/pack.sh                    # 按 manifest 当前版本打包
#   scripts/pack.sh 1.2.1              # 先更新 manifest 版本再打包
#   FNPACK_BIN=/path/to/fnpack scripts/pack.sh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$ROOT_DIR/postgres"
OUT_DIR="$ROOT_DIR/dist"

# 打包工具：优先 FNPACK_BIN，其次仓库根目录
FNPACK="${FNPACK_BIN:-$ROOT_DIR/fnpack.exe}"
if [ ! -f "$FNPACK" ]; then
    FNPACK="$(command -v fnpack || true)"
fi
if [ -z "$FNPACK" ] || [ ! -f "$FNPACK" ]; then
    echo "错误：找不到 fnpack。请将其放到仓库根目录，或设置 FNPACK_BIN。" >&2
    echo "下载地址：https://developer.fnnas.com/docs/cli/fnpack" >&2
    exit 1
fi

# 可选：更新版本号
if [ $# -ge 1 ]; then
    NEW_VERSION="$1"
    if ! [[ "$NEW_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        echo "错误：版本号必须为 X.Y.Z 格式，例如 1.2.1" >&2
        exit 1
    fi
    sed -i "s/^version *=.*/version=$NEW_VERSION/" "$APP_DIR/manifest"
    echo "已更新 manifest 版本为 $NEW_VERSION"
fi

VERSION="$(grep '^version' "$APP_DIR/manifest" | cut -d= -f2 | tr -d ' ')"
echo "打包版本：$VERSION"

# 构建
cd "$APP_DIR"
if [[ "$FNPACK" == *.exe ]]; then
    "$FNPACK" build
else
    "$FNPACK" build
fi

# 收集产物
mkdir -p "$OUT_DIR"
mv -f "$APP_DIR/postgres.fpk" "$OUT_DIR/postgres-$VERSION.fpk"

echo ""
echo "打包完成：$OUT_DIR/postgres-$VERSION.fpk"
echo "安装方式：飞牛 应用中心 → 手动安装 → 上传该 .fpk 文件"
