#!/bin/bash
# Shared by lifecycle hooks; fnOS persists wizard values and injects them into Compose.
toolnest_error() {
    printf '%s\n' "$1" >&2
    if [ -n "${TRIM_TEMP_LOGFILE:-}" ]; then
        printf '%s\n' "$1" > "$TRIM_TEMP_LOGFILE"
    fi
    exit 1
}

toolnest_validate_port() {
    local port="${wizard_toolnest_port:-8080}"
    if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
        toolnest_error "ToolNest 端口无效：请输入 1–65535 的整数，不要添加空格或前导零。"
    fi
    export wizard_toolnest_port="$port"
}

toolnest_refresh_container() {
    local running
    running=$(docker inspect --format '{{.State.Running}}' fnos-toolnest 2>/dev/null) || return 0
    # The Docker resource manager starts newly installed/stopped applications.
    [ "$running" = "true" ] || return 0
    [ -n "${TRIM_APPDEST:-}" ] && [ -f "$TRIM_APPDEST/docker/docker-compose.yaml" ] ||
        toolnest_error "ToolNest 配置文件不存在，请重新安装应用包。"
    if ! docker compose -p toolnest -f "$TRIM_APPDEST/docker/docker-compose.yaml" up -d --no-deps toolnest; then
        toolnest_error "ToolNest 端口配置未能应用。请检查所选端口是否被占用，以及 Docker 服务是否正常，然后重新保存设置。"
    fi
}
