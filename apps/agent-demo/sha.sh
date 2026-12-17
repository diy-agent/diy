#!/usr/bin/env bash
# apps/agent-demo 的入口：build（vite 构建 dist）/ lab（起 demo server；缺 dist 先构建）。
# 由根 `./sha.sh lab --app agent-demo` 路由过来（`apps/<name>/sha.sh lab`）。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
# 空实现：根 sha.sh 的 _ws_run_sync 认这个格式直接跳过（demo 没有包级 sync）。
sync() { :; }

cmd="${1:-lab}"
[[ $# -gt 0 ]] && shift
case "$cmd" in
    sync)
        exit 0
        ;;
    clean)
        rm -rf dist
        exit 0
        ;;
    build)
        exec npx vite build "$@"
        ;;
    lab | dev | start)
        if [[ ! -f dist/index.html ]]; then
            npx vite build
        fi
        exec npx tsx server.ts "$@"
        ;;
    *)
        echo "用法：./sha.sh [lab|build]" >&2
        exit 2
        ;;
esac
