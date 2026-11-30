#!/usr/bin/env bash
#
# pkgs.ts/ui/workbench-shell — 工作台 UI 壳骨架（##531）
#
# 定义函数即为子命令：`foo() { ... }` → `./sha.sh foo`
# sha.sh → source ../../../sha.common.sh → sha "$@"
#

# shellcheck disable=SC2329,SC2317,SC2034
set -o errtrace -o errexit -o functrace -o pipefail
shopt -s globstar extglob

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
source "../../../sha.common.sh"

clean() { run rm -rf ./dist ./build ./node_modules/.cache/tsbuildinfo; }
check() { typecheck; lint; }
fix() { fmt-fix; lint-fix; }
sync() { :; }

build() { run npx tsc -p tsconfig.build.json; }
typecheck() { run npx tsc -p tsconfig.json; }
lint() { run npx oxlint src/; }
lint-fix() { run npx oxlint --fix src/; }
fmt() { run npx oxfmt --check src/; }
fmt-fix() { run npx oxfmt --write src/; }

sha "$@"
