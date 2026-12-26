#!/usr/bin/env bash
#
# pkgs.ts/app/app-shell — Electron 薄壳装配层（@diy-agent/app-shell）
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

clean() { run rm -rf ./dist ./node_modules/.cache/tsbuildinfo ./tsconfig.tsbuildinfo; }
sync() { :; }

check() { typecheck; lint; }
fix() { fmt-fix; lint-fix; }

build() { run npx tsc -p tsconfig.build.json; }
typecheck() { run npx tsc -p tsconfig.json; }
lint() { run npx oxlint src/ tests/; }
lint-fix() { run npx oxlint --fix src/ tests/; }
fmt() { run npx oxfmt --check src/ tests/; }
fmt-fix() { run npx oxfmt --write src/ tests/; }

test() { run npx vitest run "$@"; }
test-unit() { run npx vitest run "$@"; }

sha "$@"
