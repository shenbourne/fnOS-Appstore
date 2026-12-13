#!/bin/bash

piclist_port_error() {
    printf '%s\n' "$1" >&2
    if [ -n "${TRIM_TEMP_LOGFILE:-}" ]; then
        printf '%s\n' "$1" > "$TRIM_TEMP_LOGFILE" || true
    fi
    exit 1
}

piclist_validate_port() {
    local port="${wizard_piclist_port-36677}"
    if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
        piclist_port_error "PicList 访问端口无效，请输入 1–65535 的整数，不要添加空格或前导零。"
    fi
    export wizard_piclist_port="$port"
}

piclist_refresh_mapping() {
    local state running old_port
    state=$(docker inspect --format '{{.State.Running}} {{with index .HostConfig.PortBindings "36677/tcp"}}{{(index . 0).HostPort}}{{end}}' fnos-piclist 2>/dev/null) || return 0
    read -r running old_port <<< "$state"
    [ "$old_port" != "$wizard_piclist_port" ] || return 0
    [ -n "${TRIM_APPDEST:-}" ] && [ -f "$TRIM_APPDEST/docker/docker-compose.yaml" ] ||
        piclist_port_error "找不到 PicList 的 Docker 配置，请重新安装应用包。"
    local -a compose=(docker compose -p piclist -f "$TRIM_APPDEST/docker/docker-compose.yaml")
    local start_option=--no-start
    if [ "$running" = true ]; then start_option=-d; fi
    if ! "${compose[@]}" up "$start_option" --no-deps piclist; then
        if [ -n "$old_port" ]; then
            if wizard_piclist_port="$old_port" "${compose[@]}" up "$start_option" --no-deps piclist; then
                piclist_port_error "PicList 未能应用新端口，已恢复原映射。请选择其他空闲端口后重试。"
            fi
        fi
        piclist_port_error "PicList 未能应用新端口，请检查端口占用和 Docker 状态后重试。"
    fi
}

piclist_write_access_file() {
    local share_dir="${TRIM_DATA_SHARE_PATHS:-}"
    share_dir="${share_dir%%:*}"
    share_dir="${share_dir:-$TRIM_PKGVAR}"
    umask 077
    STAGE="创建密钥说明文件所在目录"
    mkdir -p "$share_dir"
    STAGE="写入初始密钥说明文件"
    {
        printf 'PicList 初始访问密钥\n\nAPI Key: %s\n\n' "$KEY"
        printf '网页登录：http://<飞牛IP>:%s\n' "$wizard_piclist_port"
        printf '上传接口：http://<飞牛IP>:%s/upload?key=<API Key>\n' "$wizard_piclist_port"
        printf '此密钥用于网页登录和上传鉴权。请妥善保管，升级后继续有效。\n'
    } > "$share_dir/初始密钥.txt"
    STAGE="设置初始密钥文件权限"
    chmod 600 "$share_dir/初始密钥.txt"
}
