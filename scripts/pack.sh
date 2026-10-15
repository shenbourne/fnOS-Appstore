#!/bin/bash
# PostgreSQL fnOS 应用打包脚本
# 用法:
#   scripts/pack.sh                    # 按 manifest 当前版本打包
#   scripts/pack.sh 1.2.2              # 先更新 manifest 版本再打包
#   FNPACK_BIN=/path/to/fnpack scripts/pack.sh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$ROOT_DIR/postgres"
OUT_DIR="$ROOT_DIR/dist"
DOCKER_DIR="$APP_DIR/app/docker"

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
        echo "错误：版本号必须为 X.Y.Z 格式，例如 1.2.2" >&2
        exit 1
    fi
    sed -i "s/^version *=.*/version=$NEW_VERSION/" "$APP_DIR/manifest"
    echo "已更新 manifest 版本为 $NEW_VERSION"
fi

VERSION="$(grep '^version' "$APP_DIR/manifest" | cut -d= -f2 | tr -d ' ')"
echo "打包版本：$VERSION"

# ---- 生成随机构建期凭证 ----
# compose 的 env_file 要求文件在容器首次启动时已存在，而生命周期脚本
# 的执行时机不受控，因此 database.env 必须随包发布（每次构建重新生成）。
rand() { head -c 64 /dev/urandom | tr -dc 'a-zA-Z0-9' | head -c 16; }

DB_PASSWORD="postgres_$(rand)"
PGADMIN_PASSWORD="postgres_$(rand)"
PGADMIN_EMAIL="admin@fnos.local"

cat > "$DOCKER_DIR/database.env" <<EOF
POSTGRES_USER=postgres
POSTGRES_PASSWORD=$DB_PASSWORD
POSTGRES_DB=postgres
PGADMIN_DEFAULT_EMAIL=$PGADMIN_EMAIL
PGADMIN_DEFAULT_PASSWORD=$PGADMIN_PASSWORD
EOF
chmod 600 "$DOCKER_DIR/database.env"

# 应用目录内的密码说明文件（脚本未执行时的兜底查阅途径）
cat > "$DOCKER_DIR/初始密码.txt" <<EOF
PostgreSQL 应用初始账号信息
请妥善保管本文件，确认无误后可自行删除。

数据库连接地址: <飞牛IP>:5432
数据库超级用户: postgres
数据库密码: $DB_PASSWORD
(密码为安装包自动生成的随机密码)

pgAdmin 面板: http://<飞牛IP>:5050
pgAdmin 邮箱: $PGADMIN_EMAIL
pgAdmin 密码: $PGADMIN_PASSWORD
EOF
chmod 600 "$DOCKER_DIR/初始密码.txt"

echo "已生成随机构建期凭证（database.env / 初始密码.txt）"

# ---- 构建 ----
cd "$APP_DIR"
"$FNPACK" build

# ---- 修复脚本执行权限（fnpack 在 Windows 上不打 +x） ----
python "$ROOT_DIR/scripts/fix-perms.py" "$APP_DIR/postgres.fpk"

# ---- 收集产物 ----
mkdir -p "$OUT_DIR"
mv -f "$APP_DIR/postgres.fpk" "$OUT_DIR/postgres-$VERSION.fpk"

echo ""
echo "打包完成：$OUT_DIR/postgres-$VERSION.fpk"
echo "安装方式：飞牛 应用中心 → 手动安装 → 上传该 .fpk 文件"
