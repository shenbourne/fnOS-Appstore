#!/bin/bash

### 确保 database.env 与 pgadmin-servers.json 存在（幂等）。
### 供 install_callback 与 cmd/main start 调用；
### 正常安装时 install_init 已生成，这里仅作兜底。

set -u

ENV_FILE="${TRIM_PKGETC}/database.env"

if [ -f "$ENV_FILE" ]; then
    exit 0
fi

DB_USER="${wizard_db_user:-postgres}"
DB_NAME="${wizard_db_name:-postgres}"
DB_PASSWORD="${wizard_db_password:-}"
PASSWORD_GENERATED=0
if [ -z "$DB_PASSWORD" ]; then
    DB_PASSWORD="postgres_$(head -c 64 /dev/urandom | tr -dc 'a-zA-Z0-9' | head -c 16)"
    PASSWORD_GENERATED=1
fi

PGADMIN_EMAIL="${wizard_pgadmin_email:-admin@fnos.local}"
PGADMIN_PASSWORD="${wizard_pgadmin_password:-}"
if [ -z "$PGADMIN_PASSWORD" ]; then
    PGADMIN_PASSWORD="postgres_$(head -c 64 /dev/urandom | tr -dc 'a-zA-Z0-9' | head -c 16)"
fi

mkdir -p "$TRIM_PKGETC"

{
    printf 'POSTGRES_USER=%s\n' "$DB_USER"
    printf 'POSTGRES_PASSWORD=%s\n' "$DB_PASSWORD"
    printf 'POSTGRES_DB=%s\n' "$DB_NAME"
    printf 'PGADMIN_DEFAULT_EMAIL=%s\n' "$PGADMIN_EMAIL"
    printf 'PGADMIN_DEFAULT_PASSWORD=%s\n' "$PGADMIN_PASSWORD"
} > "$ENV_FILE"

chmod 600 "$ENV_FILE"

cat > "${TRIM_PKGETC}/pgadmin-servers.json" <<EOF
{
  "Servers": {
    "1": {
      "Name": "PostgreSQL (fnOS)",
      "Group": "Servers",
      "Host": "postgres",
      "Port": 5432,
      "MaintenanceDB": "${DB_NAME}",
      "Username": "${DB_USER}",
      "SSLMode": "prefer"
    }
  }
}
EOF

chmod 644 "${TRIM_PKGETC}/pgadmin-servers.json"

SHARE_DIR="$(echo "${TRIM_DATA_SHARE_PATHS:-}" | cut -d: -f1)"
if [ -z "$SHARE_DIR" ]; then
    SHARE_DIR="$TRIM_PKGVAR"
fi
mkdir -p "$SHARE_DIR"

{
    echo "PostgreSQL 应用初始账号信息"
    echo "请妥善保管本文件，确认无误后可自行删除。"
    echo ""
    echo "数据库连接地址: <飞牛IP>:5432"
    echo "数据库超级用户: $DB_USER"
    echo "数据库密码: $DB_PASSWORD"
    if [ "$PASSWORD_GENERATED" = "1" ]; then
        echo "(密码为自动生成的随机密码)"
    fi
    echo ""
    echo "pgAdmin 面板: http://<飞牛IP>:5050"
    echo "pgAdmin 邮箱: $PGADMIN_EMAIL"
    echo "pgAdmin 密码: $PGADMIN_PASSWORD"
} > "$SHARE_DIR/初始密码.txt"

chmod 600 "$SHARE_DIR/初始密码.txt"

exit 0
