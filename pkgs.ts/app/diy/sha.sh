#!/usr/bin/env bash
#
# 本包的 mono 入口（`./sha.sh exec` / `clean` / 各包 `check` 靠它发现这个包）。
# 先看 `sha.sh --help`；壳自己的动作：start（开发形态起窗口）/ bundle（主进程单文件）/ dist（electron-builder）。
#

# shellcheck disable=SC2329,SC2317,SC2034
set -o errtrace -o errexit -o functrace -o pipefail
shopt -s globstar extglob

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
source "../../../sha.common.sh"

clean() {
  run rm -rf ./build ./dist ./release ./node_modules/.cache/tsbuildinfo ./tsconfig.tsbuildinfo
}

sync() { :; }

check() {
  typecheck
  lint
}
fix() {
  fmt-fix
  lint-fix
}

test() { run npx vitest run "$@"; }
test-unit() { run npx vitest run "$@"; }
test-watch() { run npx vitest "$@"; }

typecheck() { run npx tsc --noEmit; }
lint() { run npx oxlint src/ tests/ bin/; }
lint-fix() { run npx oxlint --fix src/ tests/ bin/; }
fmt() { run npx oxfmt --check src/ tests/ bin/; }
fmt-fix() { run npx oxfmt --write src/ tests/ bin/; }

# electron 二进制就绪（全机共享 store + 本 worktree 软链，见根 scripts/ensure-electron.mjs）
_ensure_electron() { run node ../../../scripts/ensure-electron.mjs --quiet; }

# 开发形态起窗口（= `diy app`）：依赖 apps/diy2 的 build/prod（缺则先建），壳走 vite bundle
# （build/prod/main/index.mjs；与打包形态同一份入口 —— tsc 的 dist 是 extensionless ESM，Node 直加载不了）。
# 参数原样透传给壳（--home / --port / --name …）；验数据根隔离用 `./sha.sh start --home /tmp/diy-lab`。
start() {
  local target="$SCRIPT_DIR/../../../apps/diy2/build/prod/server/index.mjs"
  if [[ ! -f "$target" ]]; then
    echo "${info}缺 diy 产物 → 先建 apps/diy2${reset}"
    run bash ../../../apps/diy2/sha.sh build
  fi
  bundle
  _ensure_electron
  run node bin/diy.mjs app "$@"
}

# 主进程单文件（打包与 npm 发布用）：build/prod/main/index.mjs + electron-bootstrap.mjs
# （bootstrap 与仓内 scripts/ensure-electron.mjs 共用一份实现，发布时从 scripts/ 拷进产物，别重写）
bundle() {
  run npx vite build --config vite.main.config.ts
  run npx vite build --config vite.preload.config.ts
  run cp ../../../scripts/electron-bootstrap.mjs build/prod/electron-bootstrap.mjs
}

# 发布打包（electron-builder）：壳 bundle + 挂 diy 产物 → release/<platform>。
# 用法：./sha.sh dist [--mac --dir]（-- 之后原样透传给 electron-builder）
dist() {
  local target="$SCRIPT_DIR/../../../apps/diy2/build/prod/server/index.mjs"
  if [[ ! -f "$target" ]]; then
    echo "${info}缺 diy2 产物 → 先建 apps/diy2${reset}"
    run bash ../../../apps/diy2/sha.sh build
  fi
  bundle
  run npx electron-builder "$@"
}

sha "$@"
