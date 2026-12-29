#!/usr/bin/env bash
# 把生产数据根（设备根：`~/.diy`，老机器回退 `~/.diy2`）的真配置**填充**进测试实例的数据根
# （`run/<app>/<label>`）。
#
# 清单：**模型配置（`model/` 或旧布局三文件）是必需的**（见下方「内容」）。
#
# 为什么是拷贝而不是运行时直读（2026-11-23 定）：测试实例必须**完整依赖自己的数据根**。
# 运行时若回落 `~/.diy/model/...`，lab 里改模型 / 存凭据就会写生产文件 —— 隔离是假的
# （diy 里 `<provider>/<account>` 的 key 读的就是它）。所以真配置只在**准备**阶段复制，
# 之后实例只认 `$DIY_HOME/model/`。
#
# 内容（2026-12-29 起模型配置在 `<数据根>/model/`；**模型配置是必需的**）：
#   model/config.yaml（provider + key + sources，缺了模型全部不可用）
#   model/sources/custom.json（自定义 provider 的模型规格：**没有它，自定义 provider 一个模型都没有**）
#   model/sources/models.dev.json（目录快照：**标准 provider 的模型规格全在这里**；缺了它 = 配了账号也发不出去）
#   personas.yaml（可选：缺 personas 走内置人物）
#   源仍是旧布局（没有 model/ 目录）时退回拷旧三件套（model.yaml / providers.custom.yaml /
#   data/models.dev.json）—— 目标实例启动时自动迁移到 model/。
#   input-limit / auto-compact / cache-hint / context / tools-surface —— 都有默认值且是
#   **运行时写入式**，不种子（`~/.diy` 里本来也没有 input-limit.yaml）
#
# 另有一条**生成**（不是拷贝）：`DIY_TEST_LLM_*` 三件套给了就写一份 `diy-test` 自定义 provider
# 进 `model.yaml` + `providers.custom.yaml`（见下方 `seed_test_llm`）。用来让 lab 实例能直接
# 发真请求（验「模型真正收到的请求」这类事），而不必拿生产账号、也不必手改 yaml。
#
# 语义：
#   · 无参数 → 扫 `run/<app>/<label>` 里**已存在的数据根**（有 diy.db / electron_user_data /
#     rooms / local 之一）；含 key 的副本只落在 .gitignore 内的 run/
#   · `--defaults` → 另外**建出**每个 app 的默认开发数据根 `run/<app>/lab`（新 worktree 里
#     跑一次 `./sha.sh sync` 就能直接 `./sha.sh lab`，不用先起一次空实例）
#   · 目标缺文件 → 拷；已存在 → 只在源更新（`-nt`）时覆盖；`--force` 无条件覆盖
#   · 源缺某份 → 跳过 + 提示，不整体失败（换机 / 首装时正常）
#   · `DIY_SYNC_HOME_SRC` 换源；`DIY_SYNC_HOME=0` 关掉（sync 里用）
#
# 用法：
#   ./scripts/seed-run-home.sh              # 扫 run/*/* 填充
#   ./scripts/seed-run-home.sh --defaults   # 扫 + 建出 run/<app>/lab（sync 用）
#   ./scripts/seed-run-home.sh --force      # 强制覆盖
#   ./scripts/seed-run-home.sh run/diy/lab # 只填指定数据根
set -euo pipefail

ROOT_DIR="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "$ROOT_DIR" ]]; then
  ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi
cd "$ROOT_DIR"

# 设备根：2026-12-23 改名 diy 后生产根 = `~/.diy`（旧的 `~/.diy2` 留作历史回退）。
if [[ -n "${DIY_SYNC_HOME_SRC:-}" ]]; then
  SRC="$DIY_SYNC_HOME_SRC"
elif [[ -d "$HOME/.diy" ]]; then
  SRC="$HOME/.diy"
else
  SRC="$HOME/.diy2"
fi
# 清单见头注。新布局（源有 model/）优先；旧布局退回旧三件套（实例启动时自动迁移）。
# 带子目录，所以下面 cp 前统一 mkdir -p。
if [[ -d "$SRC/model" ]]; then
  FILES=(model/config.yaml model/sources/custom.json model/sources/models.dev.json model/sources/models.dev.etag personas.yaml)
else
  FILES=(model.yaml personas.yaml providers.custom.yaml data/models.dev.json)
fi
FORCE=0
DEFAULTS=0
HOMES=()
for arg in "$@"; do
  case "$arg" in
    --force | -f) FORCE=1 ;;
    --defaults | -D) DEFAULTS=1 ;;
    -h | --help)
      sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*) echo "✗ 未知参数：${arg}（可用：--force / --defaults / --help）" >&2; exit 2 ;;
    *) HOMES+=("$arg") ;;
  esac
done

if [[ ! -d "$SRC" ]]; then
  echo "源数据根不存在（${SRC}）→ 跳过" >&2
  exit 0
fi

# 无参：扫 run/<app>/<label> 里像数据根的目录（不递归更深，避免吃到 run/config 之类）
if ((${#HOMES[@]} == 0)); then
  shopt -s nullglob
  for d in run/*/*; do
    [[ -d "$d" ]] || continue
    if [[ -e "$d/diy.db" || -d "$d/electron_user_data" || -d "$d/rooms" || -d "$d/local" ]]; then
      HOMES+=("$d")
    fi
  done
  shopt -u nullglob
fi

# --defaults：**建出**每个 app 的默认开发数据根 `run/<app>/lab`（幂等：已存在就只补缺文件）。
# app 列表按 apps/*/ 探（只认带 sha.sh 的），不硬编码包名。
if ((DEFAULTS == 1)); then
  shopt -s nullglob
  for app_dir in apps/*/; do
    [[ -f "${app_dir}sha.sh" ]] || continue
    HOMES+=("run/$(basename "$app_dir")/lab")
  done
  shopt -u nullglob
fi

if ((${#HOMES[@]} > 0)); then
  # 去重：扫描与 --defaults 可能指向同一个数据根。
  # 用换行拼接的字符串判重而不是 `declare -A` —— macOS 自带的是 **bash 3.2**，没有关联数组
  # （实测：`declare -A` 被当成普通数组，`_seen[$h]` 走算术求值报 `home…: unbound variable`）。
  _uniq=()
  _uniq_lines=""
  for h in "${HOMES[@]}"; do
    case $'\n'"${_uniq_lines}" in
      *$'\n'"$h"$'\n'*) continue ;;
    esac
    _uniq_lines="${_uniq_lines}${h}"$'\n'
    _uniq+=("$h")
  done
  HOMES=("${_uniq[@]}")
fi

if ((${#HOMES[@]} == 0)); then
  echo "没有要填充的数据根（run/<app>/<label> 下先起一次实例，或直接给目录）"
  exit 0
fi

copied=0
missing=()
for home in "${HOMES[@]}"; do
  if [[ ! -d "$home" ]]; then
    mkdir -p "$home"
    [[ -z "${DIY_SYNC_QUIET:-}" ]] && echo "+ ${home}（新建数据根）"
  fi
  for f in "${FILES[@]}"; do
    if [[ ! -f "${SRC}/${f}" ]]; then
      missing+=("$f")
      continue
    fi
    dst="$home/$f"
    if ((FORCE == 0)) && [[ -f "$dst" ]] && [[ ! "${SRC}/${f}" -nt "$dst" ]]; then
      continue
    fi
    mkdir -p "$(dirname "$dst")"
    cp -p "${SRC}/${f}" "$dst"
    echo "+ $dst"
    copied=$((copied + 1))
  done
done

if ((${#missing[@]} > 0)); then
  # shellcheck disable=SC2207
  printf '%s\n' "warn: 源缺 $(printf '%s\n' "${missing[@]}" | sort -u | tr '\n' ' ')（${SRC}）→ 已跳过" >&2
fi
if ((copied == 0)); then
  echo "已是最新（${#HOMES[@]} 个数据根；--force 可覆盖）"
else
  echo "⚠️  真配置（含 API key）已填充到 run/ —— gitignore 内，勿提交、勿外传；已跑的实例要重启才生效"
fi

###############################################################################
# 测试用真模型（`DIY_TEST_LLM_*`）→ 写一份 `diy-test` 自定义 provider
#
# 为什么要它：lab 实例验「模型真正收到的请求」时需要能真发出去，但两个现实障碍：
#   · 生产账号不该拿来跑 lab（写了自己的账、也怕配额）；
#   · 手写 model.yaml + providers.custom.yaml 才能建自定义 provider，而 providers.custom.yaml
#     不齐时**自定义 provider 一个模型都没有**（不是配置错，是目录空）——人很容易漏一半。
#
# 所以这里接 `pkgs.ts/test/llm` 那套入口（同一组变量名，同一套语义）：
#   DIY_TEST_LLM_BASE_URL=https://opencode.ai/inference/go/openai/v1
#   DIY_TEST_LLM_KEY=$OPENCODE_API_KEY     ← 允许 `$VAR` 形式（与 test/llm 一致）
#   DIY_TEST_LLM_MODEL=deepseek-v4.1-flash
# 三者缺一 ⇒ 整段跳过（不影响原 seed 行为）。
#
# 落点（2026-12-29 起在 `<数据根>/model/`）：
#   model/sources/custom.json  写 provider 规格（api 地址 + 模型名 + 上下文窗口），这是目录里
#                              「有哪些模型」的唯一来源
#   model/config.yaml          写账号（名字 `diy-test` + 解析好的 key）
#   两个文件都是**空/无本块时新建，已有同名键时整块替换**（重跑幂等）；不碰其它 provider。
seed_test_llm() {
  local home="$1"
  local base="${DIY_TEST_LLM_BASE_URL:-}"
  local raw_key="${DIY_TEST_LLM_KEY:-}"
  local model="${DIY_TEST_LLM_MODEL:-}"
  if [[ -z "$base" || -z "$raw_key" || -z "$model" ]]; then
    return 0
  fi
  # `$VAR` 形式：与 pkgs.ts/test/llm/src/env.ts 同一规则（那里在装配时才展开）
  local key="$raw_key"
  if [[ "$raw_key" == \$* ]]; then
    local var_name="${raw_key#\$}"
    key="${!var_name:-}"
    if [[ -z "$key" ]]; then
      echo "warn: DIY_TEST_LLM_KEY 指向 \$${var_name}，但它没值 → 跳过测试模型" >&2
      return 0
    fi
  fi

  mkdir -p "$home"
  node "$ROOT_DIR/scripts/seed-test-llm.mjs" --home "$home" --base-url "$base" --api-key "$key" --model "$model"
}

for home in "${HOMES[@]}"; do
  seed_test_llm "$home"
done
