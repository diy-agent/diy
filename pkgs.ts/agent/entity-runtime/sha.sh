#!/usr/bin/env bash
#
# 本包的 mono 入口（`./sha.sh exec` / `clean` / 各包 `check` 靠它发现这个包）。
#

# shellcheck disable=SC2329,SC2317,SC2034
set -o errtrace -o errexit -o functrace -o pipefail
shopt -s globstar extglob

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
source "../../../sha.common.sh"

clean() {
  run rm -rf ./build ./dist ./lib ./node_modules/.cache/tsbuildinfo ./tsconfig.tsbuildinfo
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

# A2UI 提示词 / 模式的单测（不调 LLM；`test()` 本来也会跑到，这个只管这两个文件）
test-a2ui() { run npx vitest run tests/a2ui-hint.test.ts tests/a2ui-mode.test.ts "$@"; }
# 真模型 A2UI 冒烟（手动、花钱、需 DIY_TEST_LLM_*；不进默认 test）
eval-a2ui() { run node --experimental-strip-types scripts/eval-a2ui.mts "$@"; }

typecheck() { run npx tsc --noEmit; }
lint() { run npx oxlint src/ tests/; }
lint-fix() { run npx oxlint --fix src/ tests/; }
fmt() { run npx oxfmt --check src/ tests/; }
fmt-fix() { run npx oxfmt --write src/ tests/; }

sha "$@"
